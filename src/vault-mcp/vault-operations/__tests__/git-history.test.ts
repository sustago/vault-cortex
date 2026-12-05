import { describe, it, expect, onTestFinished } from "vitest"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { promisify } from "node:util"
import { createGitHistory } from "../git-history.js"
import type { GitHistoryOptions } from "../git-history.js"
import { logger } from "../../../logger.js"

const execFileAsync = promisify(execFile)

type TestRepo = { vault: string; gitDir: string }

/** A temp vault and a sibling git dir path (not yet created), removed when the test finishes. */
const createTestRepo = async (): Promise<TestRepo> => {
  const root = await mkdtemp(join(tmpdir(), "git-history-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const vault = join(root, "vault")
  await mkdir(vault)
  return { vault, gitDir: join(root, "data", "vault-history.git") }
}

const writeVaultFile = async (vault: string, path: string, content: string): Promise<void> => {
  await mkdir(dirname(join(vault, path)), { recursive: true })
  await writeFile(join(vault, path), content)
}

/** Runs git against the history repo the way a person inspecting it would. */
const gitOutput = async (repo: TestRepo, args: ReadonlyArray<string>): Promise<string> => {
  const { stdout } = await execFileAsync("git", ["--git-dir", repo.gitDir, ...args], {
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  })
  return stdout
}

const gitLines = async (repo: TestRepo, args: ReadonlyArray<string>): Promise<string[]> => {
  const output = await gitOutput(repo, args)
  return output.split("\n").filter((line) => line !== "")
}

const historyFor = (
  repo: TestRepo,
  options: Partial<GitHistoryOptions> = {},
): ReturnType<typeof createGitHistory> => {
  return createGitHistory({
    gitDir: repo.gitDir,
    workTree: repo.vault,
    excludePatterns: [],
    required: false,
    ...options,
  })
}

describe("gitHistory.init", () => {
  it("creates the git dir outside the vault and leaves no .git in the vault", async () => {
    const repo = await createTestRepo()
    await writeVaultFile(repo.vault, "a.md", "a")

    await historyFor(repo).init(logger)

    expect(existsSync(join(repo.vault, ".git"))).toBe(false)
    expect((await gitOutput(repo, ["rev-parse", "--is-bare-repository"])).trim()).toBe("false")
    expect(existsSync(join(repo.gitDir, "HEAD"))).toBe(true)
  })

  it('commits existing vault content as "sync: initial snapshot" authored by Obsidian Sync', async () => {
    const repo = await createTestRepo()
    await writeVaultFile(repo.vault, "Notes/a.md", "a")

    await historyFor(repo).init(logger)

    expect(await gitLines(repo, ["log", "--format=%an <%ae>|%cn|%s"])).toEqual([
      "Obsidian Sync <obsidian-sync@vault-cortex.invalid>|vault-cortex|sync: initial snapshot",
    ])
    expect(await gitLines(repo, ["ls-files"])).toEqual(["Notes/a.md"])
  })

  it('commits changes made since the last commit as "sync: external changes"', async () => {
    const repo = await createTestRepo()
    await writeVaultFile(repo.vault, "a.md", "a")
    await historyFor(repo).init(logger)
    await writeVaultFile(repo.vault, "b.md", "b")

    await historyFor(repo).init(logger)

    expect(await gitLines(repo, ["log", "--format=%an|%s"])).toEqual([
      "Obsidian Sync|sync: external changes",
      "Obsidian Sync|sync: initial snapshot",
    ])
  })

  it("makes no commit when the vault has not changed", async () => {
    const repo = await createTestRepo()
    await writeVaultFile(repo.vault, "a.md", "a")
    await historyFor(repo).init(logger)

    await historyFor(repo).init(logger)

    expect(await gitLines(repo, ["log", "--format=%s"])).toEqual(["sync: initial snapshot"])
  })

  it("writes the managed exclude block and keeps the lines outside it", async () => {
    const repo = await createTestRepo()
    await historyFor(repo, { excludePatterns: ["*.png"] }).init(logger)
    const excludePath = join(repo.gitDir, "info", "exclude")
    await writeFile(excludePath, "custom-pattern\n" + (await readFile(excludePath, "utf8")))

    await historyFor(repo, { excludePatterns: ["*.pdf"] }).init(logger)

    expect(await readFile(excludePath, "utf8")).toBe(
      [
        "custom-pattern",
        "# >>> vault-cortex managed (rewritten on every start)",
        ".trash/",
        ".*.tmp",
        ".obsidian/.sync.lock",
        ".obsidian/workspace*.json",
        ".obsidian/cache",
        "*.pdf",
        "# <<< vault-cortex managed",
        "",
      ].join("\n"),
    )
  })

  it("never commits excluded files", async () => {
    const repo = await createTestRepo()
    await writeVaultFile(repo.vault, "a.md", "a")
    await writeVaultFile(repo.vault, ".trash/old.md", "old")
    await writeVaultFile(repo.vault, ".obsidian/workspace.json", "{}")
    await writeVaultFile(repo.vault, "img.png", "png")

    await historyFor(repo, { excludePatterns: ["*.png"] }).init(logger)

    expect(await gitLines(repo, ["ls-files"])).toEqual(["a.md"])
  })

  it("removes an index.lock a killed process left behind", async () => {
    const repo = await createTestRepo()
    await writeVaultFile(repo.vault, "a.md", "a")
    await historyFor(repo).init(logger)
    await writeFile(join(repo.gitDir, "index.lock"), "")
    await writeVaultFile(repo.vault, "b.md", "b")

    const history = historyFor(repo)
    await history.init(logger)

    expect(history.status()).toBe("ok")
    expect(await gitLines(repo, ["log", "--format=%s"])).toEqual([
      "sync: external changes",
      "sync: initial snapshot",
    ])
  })

  it("marks the history degraded instead of throwing when git is missing", async () => {
    const repo = await createTestRepo()
    const history = historyFor(repo, { gitBinary: "/nonexistent/git" })

    await history.init(logger)

    expect(history.status()).toBe("degraded")
  })

  it("reports ok after a successful init", async () => {
    const repo = await createTestRepo()
    const history = historyFor(repo)

    await history.init(logger)

    expect(history.status()).toBe("ok")
  })
})
