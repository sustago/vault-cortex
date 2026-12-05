import { describe, it, expect, onTestFinished, vi } from "vitest"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import { tmpdir } from "node:os"
import { promisify } from "node:util"
import { createGitHistory, HistoryUnavailableError, sshCommandFor } from "../git-history.js"
import type {
  CommitDescription,
  GitHistory,
  GitHistoryOptions,
  GitIdentity,
} from "../git-history.js"
import { DateTime } from "luxon"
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
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "core.quotepath=false", "--git-dir", repo.gitDir, ...args],
    {
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    },
  )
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

const CLAUDE: GitIdentity = { name: "Claude", email: "claude@mcp-client.invalid" }

/** A describe callback for a vault_write_note call by Claude on the given paths. */
const describeClaudeWrite = (paths: ReadonlyArray<string> | "all"): (() => CommitDescription) => {
  const named = paths === "all" ? "(all)" : paths.join(", ")
  return () => ({
    author: CLAUDE,
    subject: `Claude: vault_write_note ${named}`,
    trailers: [["Tool", "vault_write_note"]],
    paths,
  })
}

/** A history over a vault holding one committed note. */
const createInitializedHistory = async (
  options: Partial<GitHistoryOptions> = {},
): Promise<{ repo: TestRepo; history: GitHistory }> => {
  const repo = await createTestRepo()
  await writeVaultFile(repo.vault, "base.md", "base")
  const history = historyFor(repo, options)
  await history.init(logger)
  return { repo, history }
}

const namesInCommit = async (repo: TestRepo, revision: string): Promise<string[]> => {
  return gitLines(repo, ["show", "--name-only", "--format=", revision])
}

describe("gitHistory.recordWrite", () => {
  it("commits the external changes first, then the write", async () => {
    const { repo, history } = await createInitializedHistory()
    await writeVaultFile(repo.vault, "sync.md", "from another device")

    const recorded = await history.recordWrite(
      { describe: describeClaudeWrite(["ai.md"]) },
      async () => {
        await writeVaultFile(repo.vault, "ai.md", "written by Claude")
        return "done"
      },
      logger,
    )

    expect(recorded).toEqual({ result: "done", outcome: "recorded" })
    expect(await gitLines(repo, ["log", "--format=%an <%ae>|%s"])).toEqual([
      "Claude <claude@mcp-client.invalid>|Claude: vault_write_note ai.md",
      "Obsidian Sync <obsidian-sync@vault-cortex.invalid>|sync: external changes",
      "Obsidian Sync <obsidian-sync@vault-cortex.invalid>|sync: initial snapshot",
    ])
    expect(await namesInCommit(repo, "HEAD")).toEqual(["ai.md"])
    expect(await namesInCommit(repo, "HEAD~1")).toEqual(["sync.md"])
  })

  it("keeps a Sync change made during the write out of the write's commit", async () => {
    const { repo, history } = await createInitializedHistory()

    await history.recordWrite(
      { describe: describeClaudeWrite(["ai.md"]) },
      async () => {
        await writeVaultFile(repo.vault, "ai.md", "written by Claude")
        await writeVaultFile(repo.vault, "other.md", "synced meanwhile")
        return "done"
      },
      logger,
    )

    expect(await namesInCommit(repo, "HEAD")).toEqual(["ai.md"])
    expect(await gitLines(repo, ["status", "--porcelain"])).toEqual(["?? other.md"])
  })

  it('stages every change when the paths are "all"', async () => {
    const { repo, history } = await createInitializedHistory()

    await history.recordWrite(
      { describe: describeClaudeWrite("all") },
      async () => {
        await writeVaultFile(repo.vault, "one.md", "1")
        await writeVaultFile(repo.vault, "two.md", "2")
        return "done"
      },
      logger,
    )

    expect(await namesInCommit(repo, "HEAD")).toEqual(["one.md", "two.md"])
  })

  it("records a deleted file", async () => {
    const { repo, history } = await createInitializedHistory()

    await history.recordWrite(
      { describe: describeClaudeWrite(["base.md"]) },
      async () => {
        await rm(join(repo.vault, "base.md"))
        return "done"
      },
      logger,
    )

    expect(await gitLines(repo, ["show", "--name-status", "--format=", "HEAD"])).toEqual([
      "D\tbase.md",
    ])
  })

  it("makes no commit for a write that changed nothing", async () => {
    const { repo, history } = await createInitializedHistory()

    const recorded = await history.recordWrite(
      { describe: describeClaudeWrite(["base.md"]) },
      async () => {
        await writeVaultFile(repo.vault, "base.md", "base")
        return "unchanged"
      },
      logger,
    )

    expect(recorded).toEqual({ result: "unchanged", outcome: "unchanged" })
    expect(await gitLines(repo, ["log", "--format=%s"])).toEqual(["sync: initial snapshot"])
  })

  it("writes the trailers as git trailers", async () => {
    const { repo, history } = await createInitializedHistory()

    await history.recordWrite(
      {
        describe: () => ({
          author: CLAUDE,
          subject: "Claude: vault_write_note ai.md",
          trailers: [
            ["Tool", "vault_write_note"],
            ["MCP-Client-Id", "client-1"],
          ],
          paths: ["ai.md"],
        }),
      },
      async () => {
        await writeVaultFile(repo.vault, "ai.md", "a")
        return "done"
      },
      logger,
    )

    expect(await gitOutput(repo, ["log", "-1", "--format=%B"])).toBe(
      "Claude: vault_write_note ai.md\n\nTool: vault_write_note\nMCP-Client-Id: client-1\n\n",
    )
  })

  it("runs parallel writes one after another, each in its own commit", async () => {
    const { repo, history } = await createInitializedHistory()

    await Promise.all([
      history.recordWrite(
        { describe: describeClaudeWrite(["one.md"]) },
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 30))
          await writeVaultFile(repo.vault, "one.md", "1")
          return "one"
        },
        logger,
      ),
      history.recordWrite(
        { describe: describeClaudeWrite(["two.md"]) },
        async () => {
          await writeVaultFile(repo.vault, "two.md", "2")
          return "two"
        },
        logger,
      ),
    ])

    expect(await gitLines(repo, ["log", "--format=%s"])).toEqual([
      "Claude: vault_write_note two.md",
      "Claude: vault_write_note one.md",
      "sync: initial snapshot",
    ])
    expect(await namesInCommit(repo, "HEAD")).toEqual(["two.md"])
    expect(await namesInCommit(repo, "HEAD~1")).toEqual(["one.md"])
  })

  it("stages a file name with brackets and umlauts literally, not as a pattern", async () => {
    const { repo, history } = await createInitializedHistory()

    await history.recordWrite(
      { describe: describeClaudeWrite(["Ideen/Über [Entwurf].md"]) },
      async () => {
        await writeVaultFile(repo.vault, "Ideen/Über [Entwurf].md", "a")
        // Matches "Ideen/Über [Entwurf].md" read as a glob character class.
        await writeVaultFile(repo.vault, "Ideen/Über E.md", "decoy")
        return "done"
      },
      logger,
    )

    expect(await namesInCommit(repo, "HEAD")).toEqual(["Ideen/Über [Entwurf].md"])
  })

  it("records nothing and stays ok for a call on a path that does not exist", async () => {
    const { repo, history } = await createInitializedHistory()

    const recorded = await history.recordWrite(
      { describe: describeClaudeWrite(["Missing.md"]) },
      async () => "failed",
      logger,
    )

    expect(recorded).toEqual({ result: "failed", outcome: "unchanged" })
    expect(history.status()).toBe("ok")
    expect(await gitLines(repo, ["log", "--format=%s"])).toEqual(["sync: initial snapshot"])
  })

  it("skips an excluded path and commits the rest of the write", async () => {
    const { repo, history } = await createInitializedHistory({ excludePatterns: ["*.png"] })

    const recorded = await history.recordWrite(
      { describe: describeClaudeWrite(["pic.png", "a.md"]) },
      async () => {
        await writeVaultFile(repo.vault, "pic.png", "png")
        await writeVaultFile(repo.vault, "a.md", "a")
        return "done"
      },
      logger,
    )

    expect(recorded.outcome).toBe("recorded")
    expect(history.status()).toBe("ok")
    expect(await namesInCommit(repo, "HEAD")).toEqual(["a.md"])
  })

  it("stages the file a path names in another letter case", async () => {
    const { repo, history } = await createInitializedHistory()

    await history.recordWrite(
      { describe: describeClaudeWrite(["projects/plan.md"]) },
      async () => {
        await writeVaultFile(repo.vault, "Projects/Plan.md", "p")
        return "done"
      },
      logger,
    )

    expect(await namesInCommit(repo, "HEAD")).toEqual(["Projects/Plan.md"])
  })

  it("stages the file a path names in another Unicode normalization", async () => {
    const { repo, history } = await createInitializedHistory()
    const composedName = "\u00dcber.md"
    const decomposedName = "U\u0308ber.md"

    await history.recordWrite(
      { describe: describeClaudeWrite([decomposedName]) },
      async () => {
        await writeVaultFile(repo.vault, composedName, "u")
        return "done"
      },
      logger,
    )

    expect((await namesInCommit(repo, "HEAD")).map((name) => name.normalize("NFC"))).toEqual([
      composedName,
    ])
  })

  it("still runs the write when git fails and the history is optional", async () => {
    const repo = await createTestRepo()
    const history = historyFor(repo, { gitBinary: "/nonexistent/git" })
    await history.init(logger)

    const recorded = await history.recordWrite(
      { describe: describeClaudeWrite(["ai.md"]) },
      async () => {
        await writeVaultFile(repo.vault, "ai.md", "a")
        return "done"
      },
      logger,
    )

    expect(recorded).toEqual({ result: "done", outcome: "after-commit-failed" })
    expect(existsSync(join(repo.vault, "ai.md"))).toBe(true)
    expect(history.status()).toBe("degraded")
  })

  it("refuses the write when the history is required and the commit before it fails", async () => {
    const repo = await createTestRepo()
    const history = historyFor(repo, { gitBinary: "/nonexistent/git", required: true })
    await history.init(logger)
    const run = vi.fn(async () => "done")

    await expect(
      history.recordWrite({ describe: describeClaudeWrite(["ai.md"]) }, run, logger),
    ).rejects.toThrow(new HistoryUnavailableError())
    expect(run).not.toHaveBeenCalled()
  })

  it("reports a failed commit after the write and names the unrecorded write in the next commit", async () => {
    const { repo, history } = await createInitializedHistory()

    const failed = await history.recordWrite(
      {
        describe: () => {
          throw new Error("describe failed")
        },
      },
      async () => {
        await writeVaultFile(repo.vault, "lost.md", "a")
        return "done"
      },
      logger,
    )
    await history.recordWrite(
      { describe: describeClaudeWrite(["ai.md"]) },
      async () => {
        await writeVaultFile(repo.vault, "ai.md", "a")
        return "done"
      },
      logger,
    )

    expect(failed).toEqual({ result: "done", outcome: "after-commit-failed" })
    expect(await gitLines(repo, ["log", "--format=%s"])).toEqual([
      "Claude: vault_write_note ai.md",
      "sync: external changes (includes an unrecorded MCP write)",
      "sync: initial snapshot",
    ])
    expect(history.status()).toBe("ok")
  })
})

/** An empty bare repository standing in for the push remote. */
const createBareRemote = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "git-history-remote-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const remote = join(root, "history.git")
  await execFileAsync("git", ["init", "--quiet", "--bare", remote])
  return remote
}

const remoteHead = async (remote: string): Promise<string> => {
  const { stdout } = await execFileAsync("git", ["--git-dir", remote, "rev-parse", "main"])
  return stdout.trim()
}

describe("gitHistory.pushIfChanged", () => {
  it("pushes the current commit to main on the remote", async () => {
    const remote = await createBareRemote()
    const { repo, history } = await createInitializedHistory({ push: { remote } })

    const outcome = await history.pushIfChanged(logger)

    expect(outcome).toBe("pushed")
    expect(await remoteHead(remote)).toBe((await gitOutput(repo, ["rev-parse", "HEAD"])).trim())
  })

  it("does nothing when no commit was made since the last push", async () => {
    const remote = await createBareRemote()
    const { history } = await createInitializedHistory({ push: { remote } })
    await history.pushIfChanged(logger)

    expect(await history.pushIfChanged(logger)).toBe("unchanged")
  })

  it("pushes again after a new commit", async () => {
    const remote = await createBareRemote()
    const { repo, history } = await createInitializedHistory({ push: { remote } })
    await history.pushIfChanged(logger)
    await history.recordWrite(
      { describe: describeClaudeWrite(["ai.md"]) },
      async () => {
        await writeVaultFile(repo.vault, "ai.md", "a")
        return "done"
      },
      logger,
    )

    expect(await history.pushIfChanged(logger)).toBe("pushed")
    expect(await remoteHead(remote)).toBe((await gitOutput(repo, ["rev-parse", "HEAD"])).trim())
  })

  it("marks the history degraded when the push fails, without throwing", async () => {
    const { history } = await createInitializedHistory({
      push: { remote: "/nonexistent/history.git" },
    })

    expect(await history.pushIfChanged(logger)).toBe("failed")
    expect(history.status()).toBe("degraded")
  })

  it("reports ok again once a failed push succeeds", async () => {
    const remote = await createBareRemote()
    const { history } = await createInitializedHistory({ push: { remote } })
    await rm(remote, { recursive: true, force: true })
    await history.pushIfChanged(logger)
    await execFileAsync("git", ["init", "--quiet", "--bare", remote])

    expect(await history.pushIfChanged(logger)).toBe("pushed")
    expect(history.status()).toBe("ok")
  })
})

describe("sshCommandFor", () => {
  it("pins the deploy key and keeps the host keys beside the history", () => {
    expect(
      sshCommandFor({ keyFile: "/secrets/deploy key", knownHostsFile: "/data/h.git/known_hosts" }),
    ).toBe(
      "ssh -i '/secrets/deploy key' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile='/data/h.git/known_hosts'",
    )
  })

  it("quotes a single quote in a path", () => {
    expect(sshCommandFor({ keyFile: "/k'ey", knownHostsFile: "/kh" })).toBe(
      "ssh -i '/k'\\''ey' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile='/kh'",
    )
  })
})

describe("createGitHistory", () => {
  it("resolves a relative git dir against the working directory, not the vault", async () => {
    const repo = await createTestRepo()
    await writeVaultFile(repo.vault, "a.md", "a")

    await historyFor(repo, { gitDir: relative(process.cwd(), repo.gitDir) }).init(logger)

    expect(existsSync(join(repo.gitDir, "HEAD"))).toBe(true)
    expect(await gitLines(repo, ["ls-files"])).toEqual(["a.md"])
  })

  it.each([
    { label: "inside the vault", gitDirIn: (vault: string) => join(vault, ".history") },
    { label: "the vault itself", gitDirIn: (vault: string) => vault },
  ])("refuses a git dir $label", async ({ gitDirIn }) => {
    const repo = await createTestRepo()

    expect(() => historyFor(repo, { gitDir: gitDirIn(repo.vault) })).toThrow(
      new Error("the vault history's git dir must be outside the vault"),
    )
  })
})

/** Records a write by Claude that leaves `content` in each of `paths`. */
const recordClaudeWrite = async (params: {
  repo: TestRepo
  history: GitHistory
  paths: ReadonlyArray<string>
  content: string
}): Promise<void> => {
  await params.history.recordWrite(
    { describe: describeClaudeWrite(params.paths) },
    async () => {
      for (const path of params.paths) await writeVaultFile(params.repo.vault, path, params.content)
      return "done"
    },
    logger,
  )
}

describe("gitHistory.noteHistory", () => {
  it("lists the commits that changed a note, newest first", async () => {
    const { repo, history } = await createInitializedHistory()
    await recordClaudeWrite({ repo, history, paths: ["A.md"], content: "first" })
    await recordClaudeWrite({ repo, history, paths: ["B.md"], content: "other" })
    await recordClaudeWrite({ repo, history, paths: ["A.md"], content: "second" })
    const hashes = await gitLines(repo, ["log", "--format=%h", "--", "A.md"])

    const entries = await history.noteHistory({ path: "A.md", limit: 10 }, logger)

    expect(entries.map((entry) => [entry.hash, entry.author, entry.subject])).toEqual([
      [hashes[0], "Claude", "Claude: vault_write_note A.md"],
      [hashes[1], "Claude", "Claude: vault_write_note A.md"],
    ])
    expect(entries.every((entry) => DateTime.fromISO(entry.date).isValid)).toBe(true)
  })

  it("follows a note across a rename", async () => {
    const { repo, history } = await createInitializedHistory()
    await recordClaudeWrite({ repo, history, paths: ["Old.md"], content: "same text\n".repeat(5) })
    await history.recordWrite(
      { describe: describeClaudeWrite(["Old.md", "New.md"]) },
      async () => {
        await rm(join(repo.vault, "Old.md"))
        await writeVaultFile(repo.vault, "New.md", "same text\n".repeat(5))
        return "done"
      },
      logger,
    )

    const entries = await history.noteHistory({ path: "New.md", limit: 10 }, logger)

    expect(entries.map((entry) => entry.subject)).toEqual([
      "Claude: vault_write_note Old.md, New.md",
      "Claude: vault_write_note Old.md",
    ])
  })

  it("returns at most limit commits", async () => {
    const { repo, history } = await createInitializedHistory()
    await recordClaudeWrite({ repo, history, paths: ["A.md"], content: "1" })
    await recordClaudeWrite({ repo, history, paths: ["A.md"], content: "2" })
    await recordClaudeWrite({ repo, history, paths: ["A.md"], content: "3" })

    const entries = await history.noteHistory({ path: "A.md", limit: 2 }, logger)

    expect(entries).toHaveLength(2)
  })

  it("returns no commits for a note the history never saw", async () => {
    const { history } = await createInitializedHistory()

    expect(await history.noteHistory({ path: "Missing.md", limit: 10 }, logger)).toEqual([])
  })

  it("returns no commits before the history exists", async () => {
    const repo = await createTestRepo()

    expect(await historyFor(repo).noteHistory({ path: "A.md", limit: 10 }, logger)).toEqual([])
  })

  it("lists the deletion and the earlier changes of a deleted note", async () => {
    const { repo, history } = await createInitializedHistory()
    await recordClaudeWrite({ repo, history, paths: ["Gone.md"], content: "text" })
    await history.recordWrite(
      { describe: describeClaudeWrite(["Gone.md"]) },
      async () => {
        await rm(join(repo.vault, "Gone.md"))
        return "done"
      },
      logger,
    )

    const entries = await history.noteHistory({ path: "Gone.md", limit: 10 }, logger)

    expect(entries.map((entry) => entry.subject)).toEqual([
      "Claude: vault_write_note Gone.md",
      "Claude: vault_write_note Gone.md",
    ])
  })

  it("reads a path the way the tools open it", async () => {
    const { repo, history } = await createInitializedHistory()
    await recordClaudeWrite({ repo, history, paths: ["Projects/Plan.md"], content: "p" })

    const entries = await history.noteHistory({ path: "./Projects\\Plan.md", limit: 10 }, logger)

    expect(entries.map((entry) => entry.subject)).toEqual([
      "Claude: vault_write_note Projects/Plan.md",
    ])
  })

  it("refuses a path outside the vault", async () => {
    const { history } = await createInitializedHistory()

    await expect(history.noteHistory({ path: "../outside.md", limit: 10 }, logger)).rejects.toThrow(
      new Error('path traversal blocked: "../outside.md" escapes vault root'),
    )
  })

  it("refuses a path that is not a note", async () => {
    const { history } = await createInitializedHistory()

    await expect(history.noteHistory({ path: "image.png", limit: 10 }, logger)).rejects.toThrow(
      new Error('path must end in ".md" (received "image.png")'),
    )
  })

  it("reports the history unavailable when git fails", async () => {
    const { repo } = await createInitializedHistory()
    const brokenHistory = historyFor(repo, { gitBinary: "/nonexistent/git" })

    await expect(brokenHistory.noteHistory({ path: "A.md", limit: 10 }, logger)).rejects.toThrow(
      new HistoryUnavailableError(),
    )
  })
})
