/** Vault history — a git repository kept outside the vault (`GIT_DIR` beside
 *  the other server data, `GIT_WORK_TREE` the vault), so nothing of it lands in
 *  the vault or travels through Obsidian Sync. Every operation runs under one
 *  in-process lock keyed by the git dir, and a git failure degrades the history
 *  instead of throwing. */

import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { env } from "node:process"
import { promisify } from "node:util"
import { withFileLock } from "../../utils/file-write-lock.js"
import { assertPathHasExtension } from "../../utils/assert-path-has-extension.js"
import { resolveSafePath } from "./vault-filesystem.js"
import { describeError } from "../../utils/describe-error.js"
import { caseFoldPath } from "../../utils/case-fold-path.js"
import type { Logger } from "../../logger.js"

const execFileAsync = promisify(execFile)

export type GitIdentity = { name: string; email: string }

/** What to commit after a write, built from the write's own result.
 *  `paths` names the vault-relative files the write touched; `"all"` stages
 *  every change when the write cannot say which files it touched. */
export type CommitDescription = {
  author: GitIdentity
  subject: string
  trailers: ReadonlyArray<readonly [key: string, value: string]>
  paths: ReadonlyArray<string> | "all"
}

/** What became of the commit after a write:
 *  - `recorded`: the write's changes are in a commit of their own;
 *  - `unchanged`: the write changed none of its files;
 *  - `after-commit-failed`: the write ran but its changes are not recorded. */
export type RecordedWrite<T> = {
  result: T
  outcome: "recorded" | "unchanged" | "after-commit-failed"
}

/** Thrown, without running the write, when the history is required and the
 *  commit before the write failed. */
export class HistoryUnavailableError extends Error {
  constructor() {
    super("the vault history is unavailable")
    this.name = "HistoryUnavailableError"
  }
}

export type GitHistoryOptions = {
  gitDir: string
  workTree: string
  /** gitignore patterns added to the managed exclude block. */
  excludePatterns: ReadonlyArray<string>
  /** When true, a write is refused while the history cannot record it. */
  required: boolean
  /** The git executable; defaults to `git` on PATH. */
  gitBinary?: string
  /** Where to push the history; unset means the history stays local. */
  push?: { remote: string; sshKeyFile?: string | undefined } | undefined
}

type HistoryStatus = "ok" | "degraded"

/** One commit that changed a note. `date` is the author date in ISO 8601. */
export type NoteHistoryEntry = { hash: string; date: string; author: string; subject: string }

export type GitHistory = {
  /** Creates the repository on first use, rewrites the managed exclude block
   *  and commits whatever changed in the vault since the last commit. */
  init: (logger: Logger) => Promise<void>
  /** Commits pending external changes, runs the write, then commits the files
   *  `describe` names. All three run under the history lock, so concurrent
   *  writes never share a commit. */
  recordWrite: <T>(
    params: { describe: (result: T) => CommitDescription },
    run: () => Promise<T>,
    logger: Logger,
  ) => Promise<RecordedWrite<T>>
  /** Pushes the current commit to the remote's main branch when it moved
   *  since the last successful push. Never throws. */
  pushIfChanged: (logger: Logger) => Promise<"pushed" | "unchanged" | "failed">
  /** Calls pushIfChanged every `intervalSeconds`, off the request path. */
  startPushSchedule: (params: { intervalSeconds: number }, logger: Logger) => void
  stop: () => void
  /** The commits that changed the note at `path` (vault-relative), newest
   *  first, following the note across renames; empty before the first commit. */
  noteHistory: (
    params: { path: string; limit: number },
    logger: Logger,
  ) => Promise<ReadonlyArray<NoteHistoryEntry>>
  status: () => HistoryStatus
}

/** The author of commits holding changes that reached the vault outside the
 *  server, which on a Sync deployment are the owner's own edits. */
const SYNC_AUTHOR: GitIdentity = {
  name: "Obsidian Sync",
  email: "obsidian-sync@vault-cortex.invalid",
}

const HISTORY_COMMITTER: GitIdentity = {
  name: "vault-cortex",
  email: "vault-cortex@vault-cortex.invalid",
}

const INITIAL_SNAPSHOT_SUBJECT = "sync: initial snapshot"
const EXTERNAL_CHANGES_SUBJECT = "sync: external changes"
// Changes a write left behind when its own commit failed, so the reader of
// the history knows the Sync author is not the whole story.
const EXTERNAL_CHANGES_WITH_UNRECORDED_WRITE_SUBJECT =
  "sync: external changes (includes an unrecorded MCP write)"

const EXCLUDE_BLOCK_START = "# >>> vault-cortex managed (rewritten on every start)"
const EXCLUDE_BLOCK_END = "# <<< vault-cortex managed"

/** Files that change without anyone editing a note:
 *  - `.trash/` holds deleted notes, which the history already keeps;
 *  - `.*.tmp` are the server's atomic-write staging files;
 *  - `.obsidian/.sync.lock` is the Sync client's lock;
 *  - workspace and cache files record window layout and caches. */
const DEFAULT_EXCLUDE_PATTERNS: ReadonlyArray<string> = [
  ".trash/",
  ".*.tmp",
  ".obsidian/.sync.lock",
  ".obsidian/workspace*.json",
  ".obsidian/cache",
]

// The first snapshot of a vault of several GB, or the first push of its
// history, takes minutes; a hung git must still not hold the lock forever.
const GIT_TIMEOUT_MS = 5 * 60_000
// `git status` and `git diff --name-only` over a vault-wide change list every path.
const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024

/** Matches the user:password part of a URL, so a remote with credentials
 *  never reaches a log line. */
const URL_CREDENTIALS = /(?<scheme>[a-z][a-z0-9+.-]*:\/\/)[^@/\s]+@/gi

const redactUrlCredentials = (text: string): string => {
  return text.replace(URL_CREDENTIALS, "$<scheme>***@")
}

type GitFailure = { exitCode: unknown; stderr: string }

const readGitFailure = (error: unknown): GitFailure => {
  if (typeof error !== "object" || error === null) return { exitCode: undefined, stderr: "" }

  const exitCode = "code" in error ? error.code : undefined
  const stderr = "stderr" in error && typeof error.stderr === "string" ? error.stderr : ""
  return { exitCode, stderr }
}

/** A git command that failed. The message names the subcommand, exit code and
 *  first stderr line only: the full command line can quote note paths, and
 *  the rethrow carries no `cause` so the original never reaches a log. */
class GitCommandError extends Error {
  constructor(params: { subcommand: string; error: unknown }) {
    const { exitCode, stderr } = readGitFailure(params.error)
    const firstStderrLine = redactUrlCredentials(stderr.split("\n")[0] ?? "").trim()
    const detail = firstStderrLine ? `: ${firstStderrLine}` : ""
    super(`git ${params.subcommand} failed (${String(exitCode)})${detail}`)
    this.name = "GitCommandError"
  }
}

const withoutManagedBlock = (lines: ReadonlyArray<string>): string[] => {
  const start = lines.indexOf(EXCLUDE_BLOCK_START)
  const end = lines.indexOf(EXCLUDE_BLOCK_END)

  if (start === -1 || end < start) return [...lines]
  return [...lines.slice(0, start), ...lines.slice(end + 1)]
}

const renderExcludeFile = (params: {
  existing: string
  excludePatterns: ReadonlyArray<string>
}): string => {
  const outsideLines = withoutManagedBlock(params.existing.split("\n"))
  const keptLines = outsideLines.filter((line) => line.trim() !== "")
  const block = [
    EXCLUDE_BLOCK_START,
    ...DEFAULT_EXCLUDE_PATTERNS,
    ...params.excludePatterns,
    EXCLUDE_BLOCK_END,
  ]
  return [...keptLines, ...block, ""].join("\n")
}

/** Single-quotes a value for the shell git runs GIT_SSH_COMMAND through. */
const shellQuote = (value: string): string => {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/** The ssh command for a push with a deploy key. Host keys are accepted on
 *  first contact and pinned in a file beside the history, which lives on the
 *  persistent volume. */
export const sshCommandFor = (params: { keyFile: string; knownHostsFile: string }): string => {
  return [
    "ssh",
    `-i ${shellQuote(params.keyFile)}`,
    "-o IdentitiesOnly=yes",
    "-o StrictHostKeyChecking=accept-new",
    `-o UserKnownHostsFile=${shellQuote(params.knownHostsFile)}`,
  ].join(" ")
}

/** True when `path` is `directory` or lies anywhere below it. */
const isSameOrInside = (params: { path: string; directory: string }): boolean => {
  const fromDirectory = relative(resolve(params.directory), resolve(params.path))
  const leavesDirectory =
    fromDirectory === ".." || fromDirectory.startsWith("../") || isAbsolute(fromDirectory)
  return !leavesDirectory
}

export const createGitHistory = (options: GitHistoryOptions): GitHistory => {
  const { excludePatterns } = options
  // git runs inside the vault, so a relative GIT_DIR would land there; both
  // paths are fixed against the server's own working directory instead.
  const gitDir = resolve(options.gitDir)
  const workTree = resolve(options.workTree)

  // Inside the vault, the repository would be synced to every device and
  // would record itself.
  if (isSameOrInside({ path: gitDir, directory: workTree })) {
    throw new Error("the vault history's git dir must be outside the vault")
  }
  const gitBinary = options.gitBinary ?? "git"
  // The last operation's outcome; read by status() and set by every operation.
  let commitStatus: HistoryStatus = "ok"
  // The last push's outcome, kept apart so a working push never hides a
  // failing commit.
  let pushStatus: HistoryStatus = "ok"
  // The commit the remote's main branch holds since the last successful push.
  let lastPushedCommit: string | undefined
  let pushTimer: NodeJS.Timeout | undefined
  // Set when a write's own commit failed, so the next commit of external
  // changes says it also holds that write.
  let unrecordedWritePending = false

  const gitEnv = (author: GitIdentity): Record<string, string> => {
    return {
      PATH: env.PATH ?? "/usr/bin:/bin",
      HOME: env.HOME ?? "/",
      GIT_DIR: gitDir,
      GIT_WORK_TREE: workTree,
      // Paths are file names, never patterns: a note named `Plan [draft].md`
      // must stage that file, not files matching a character class.
      GIT_LITERAL_PATHSPECS: "1",
      // The host's git configuration must not change what gets recorded.
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: author.name,
      GIT_AUTHOR_EMAIL: author.email,
      GIT_COMMITTER_NAME: HISTORY_COMMITTER.name,
      GIT_COMMITTER_EMAIL: HISTORY_COMMITTER.email,
    }
  }

  const runGit = async (
    args: ReadonlyArray<string>,
    author: GitIdentity = HISTORY_COMMITTER,
    extraEnv: Readonly<Record<string, string>> = {},
  ): Promise<string> => {
    const subcommand = args[0] ?? ""

    try {
      const { stdout } = await execFileAsync(
        gitBinary,
        [
          "-c",
          "core.quotepath=false",
          "-c",
          "core.autocrlf=false",
          "-c",
          "commit.gpgsign=false",
          "-c",
          "core.hooksPath=/dev/null",
          ...args,
        ],
        {
          env: { ...gitEnv(author), ...extraEnv },
          cwd: workTree,
          timeout: GIT_TIMEOUT_MS,
          maxBuffer: GIT_MAX_BUFFER_BYTES,
        },
      )
      return stdout
    } catch (error) {
      throw new GitCommandError({ subcommand, error })
    }
  }

  // rev-list prints nothing on an unborn branch, where rev-parse HEAD would fail.
  const hasCommits = async (): Promise<boolean> => {
    const output = await runGit(["rev-list", "--max-count=1", "--all"])
    return output.trim() !== ""
  }

  const stagedPaths = async (): Promise<string[]> => {
    const output = await runGit(["diff", "--cached", "--name-only", "-z"])
    return output.split("\0").filter((path) => path !== "")
  }

  const commitStaged = async (params: {
    author: GitIdentity
    subject: string
    trailers?: CommitDescription["trailers"]
  }): Promise<boolean> => {
    const staged = await stagedPaths()

    if (staged.length === 0) return false

    const trailerArgs = (params.trailers ?? []).flatMap(([key, value]) => [
      "--trailer",
      `${key}: ${value}`,
    ])
    await runGit(
      ["commit", "--quiet", "--no-verify", "-m", params.subject, ...trailerArgs],
      params.author,
    )
    return true
  }

  const ensureRepository = async (): Promise<void> => {
    if (!existsSync(join(gitDir, "HEAD"))) {
      await mkdir(dirname(gitDir), { recursive: true })
      // An empty template: no sample hooks, no default exclude file.
      await runGit(["init", "--quiet", "--template=", "--initial-branch=main"])
    }

    const excludePath = join(gitDir, "info", "exclude")
    const existing = existsSync(excludePath) ? await readFile(excludePath, "utf8") : ""
    await mkdir(dirname(excludePath), { recursive: true })
    await writeFile(excludePath, renderExcludeFile({ existing, excludePatterns }))

    // Only this process writes the repository, and it holds the history lock,
    // so a lock file now can only be left over from a killed process.
    await rm(join(gitDir, "index.lock"), { force: true })
  }

  const externalChangesSubject = async (): Promise<string> => {
    if (!(await hasCommits())) return INITIAL_SNAPSHOT_SUBJECT
    if (unrecordedWritePending) return EXTERNAL_CHANGES_WITH_UNRECORDED_WRITE_SUBJECT
    return EXTERNAL_CHANGES_SUBJECT
  }

  const commitExternalChanges = async (): Promise<void> => {
    const subject = await externalChangesSubject()
    await runGit(["add", "--all"])
    await commitStaged({ author: SYNC_AUTHOR, subject })
    unrecordedWritePending = false
  }

  /** Every changed, unignored file in the work tree, as git names it. */
  const changedPaths = async (): Promise<string[]> => {
    const output = await runGit([
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--no-renames",
    ])
    // Each entry is "XY <path>": two status letters and a space, then the name.
    return output
      .split("\0")
      .filter((entry) => entry !== "")
      .map((entry) => entry.slice(3))
  }

  /** Stages the changed files the write named. Names are matched case- and
   *  normalization-folded, because a tool opens `projects/plan.md` as the
   *  stored `Projects/Plan.md` on a case-insensitive mount; a name that
   *  matches nothing (a failed call, an excluded file) stages nothing. */
  const stageDescribedPaths = async (paths: CommitDescription["paths"]): Promise<void> => {
    if (paths === "all") {
      await runGit(["add", "--all"])
      return
    }

    const describedKeys = new Set(paths.map(caseFoldPath))
    const touchedPaths = (await changedPaths()).filter((path) =>
      describedKeys.has(caseFoldPath(path)),
    )

    if (touchedPaths.length === 0) return
    await runGit(["add", "--all", "--", ...touchedPaths])
  }

  const init = async (logger: Logger): Promise<void> => {
    await withFileLock(gitDir, async () => {
      try {
        await ensureRepository()
        await commitExternalChanges()
        commitStatus = "ok"
      } catch (error) {
        commitStatus = "degraded"
        logger.warn("git_history_failed", { operation: "init", error: describeError(error) })
      }
    })
  }

  const commitBeforeWrite = async (logger: Logger): Promise<boolean> => {
    try {
      if (!existsSync(join(gitDir, "HEAD"))) await ensureRepository()
      await commitExternalChanges()
      commitStatus = "ok"
      return true
    } catch (error) {
      commitStatus = "degraded"
      logger.warn("git_history_failed", {
        operation: "commit-before-write",
        error: describeError(error),
      })
      return false
    }
  }

  const commitAfterWrite = async <T>(
    params: { describe: (result: T) => CommitDescription; result: T },
    logger: Logger,
  ): Promise<RecordedWrite<T>["outcome"]> => {
    try {
      const description = params.describe(params.result)
      await stageDescribedPaths(description.paths)
      const committed = await commitStaged(description)
      return committed ? "recorded" : "unchanged"
    } catch (error) {
      commitStatus = "degraded"
      unrecordedWritePending = true
      logger.warn("git_history_failed", {
        operation: "commit-after-write",
        error: describeError(error),
      })
      return "after-commit-failed"
    }
  }

  const recordWrite = async <T>(
    params: { describe: (result: T) => CommitDescription },
    run: () => Promise<T>,
    logger: Logger,
  ): Promise<RecordedWrite<T>> => {
    return withFileLock(gitDir, async () => {
      const readyForWrite = await commitBeforeWrite(logger)

      // A required history refuses a write it could not separate from the
      // changes before it; an optional one records what it can.
      if (!readyForWrite && options.required) throw new HistoryUnavailableError()

      const result = await run()
      const outcome = await commitAfterWrite({ describe: params.describe, result }, logger)
      return { result, outcome }
    })
  }

  const readHeadCommit = async (): Promise<string | undefined> => {
    return withFileLock(gitDir, async () => {
      const output = await runGit(["rev-list", "--max-count=1", "--all"])
      return output.trim() || undefined
    })
  }

  const pushEnv = (sshKeyFile: string | undefined): Record<string, string> => {
    if (!sshKeyFile) return {}
    return {
      GIT_SSH_COMMAND: sshCommandFor({
        keyFile: sshKeyFile,
        knownHostsFile: join(gitDir, "known_hosts"),
      }),
    }
  }

  const pushIfChanged = async (logger: Logger): Promise<"pushed" | "unchanged" | "failed"> => {
    const { push } = options

    if (!push) return "unchanged"

    try {
      const headCommit = await readHeadCommit()

      if (!headCommit || headCommit === lastPushedCommit) return "unchanged"

      // Outside the history lock: a push only reads objects, and pushing a
      // fixed commit keeps a commit made meanwhile for the next push.
      await runGit(
        ["push", "--quiet", push.remote, `${headCommit}:refs/heads/main`],
        HISTORY_COMMITTER,
        pushEnv(push.sshKeyFile),
      )
      lastPushedCommit = headCommit
      pushStatus = "ok"
      logger.info("git_history_pushed", { commit: headCommit })
      return "pushed"
    } catch (error) {
      pushStatus = "degraded"
      logger.warn("git_history_failed", { operation: "push", error: describeError(error) })
      return "failed"
    }
  }

  // The push in progress, so a slow push is never overlapped by the next tick.
  let pushInFlight: Promise<unknown> | undefined

  const startPushSchedule = (params: { intervalSeconds: number }, logger: Logger): void => {
    if (!options.push || pushTimer) return

    pushTimer = setInterval(() => {
      if (pushInFlight) return
      pushInFlight = pushIfChanged(logger).finally(() => {
        pushInFlight = undefined
      })
    }, params.intervalSeconds * 1000)
    // The schedule must never keep the process alive on shutdown.
    pushTimer.unref()
  }

  const stop = (): void => {
    clearInterval(pushTimer)
    pushTimer = undefined
  }

  // Unit separator between fields: no hash, date, name or subject holds one.
  const NOTE_HISTORY_FORMAT = "%h%x1f%aI%x1f%an%x1f%s"

  const parseNoteHistoryLine = (line: string): NoteHistoryEntry => {
    const [hash = "", date = "", author = "", subject = ""] = line.split("\u001f")
    return { hash, date, author, subject }
  }

  const noteHistory = async (
    params: { path: string; limit: number },
    logger: Logger,
  ): Promise<ReadonlyArray<NoteHistoryEntry>> => {
    // The path is checked as every tool checks a note path, but not for
    // existence: a deleted note's history is the one most worth reading.
    assertPathHasExtension(params.path, ".md")
    const notePath = relative(workTree, resolveSafePath(workTree, params.path))

    if (!existsSync(join(gitDir, "HEAD"))) return []

    try {
      const output = await runGit([
        "log",
        "--follow",
        `--max-count=${params.limit}`,
        `--format=${NOTE_HISTORY_FORMAT}`,
        "--",
        notePath,
      ])
      return output
        .split("\n")
        .filter((line) => line !== "")
        .map(parseNoteHistoryLine)
    } catch (error) {
      logger.warn("git_history_failed", { operation: "note-history", error: describeError(error) })
      throw new HistoryUnavailableError()
    }
  }

  return {
    init,
    recordWrite,
    noteHistory,
    pushIfChanged,
    startPushSchedule,
    stop,
    status: () => (commitStatus === "ok" && pushStatus === "ok" ? "ok" : "degraded"),
  }
}
