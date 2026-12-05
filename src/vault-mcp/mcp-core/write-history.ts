/** Turns one write tool call into the commit that records it in the vault
 *  history: the client as author, the touched paths in the subject and the
 *  call's arguments in trailers, with every argument that carries note text
 *  reduced to its length. */

import { posix } from "node:path"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import type { CommitDescription, GitIdentity } from "../vault-operations/git-history.js"
import { toForwardSlashes } from "../obsidian-markdown/vault-paths.js"
import { TOOL_NAMES } from "./tool-registry.js"
import type { ToolName } from "./tool-registry.js"

/** Arguments that name a place or an option, never note text, so their values
 *  can stand in a commit message. Every other argument is reduced to its size. */
const VERBATIM_ARG_KEYS: ReadonlySet<string> = new Set([
  "path",
  "old_path",
  "new_path",
  "file",
  "section",
  "operation",
  "heading",
  "heading_level",
  "include_children",
  "overwrite",
  "replace",
  "replace_all_occurrences",
  "first_match",
  "position",
  "prune_empty_folders",
  "line",
  "block_id",
  "parent_block_id",
  "parent_line",
  "assign_block_id",
  "next_block_id",
  "task_id",
  "status",
  "priority",
  "due",
  "scheduled",
  "start",
  "created",
  "date",
  "format",
])

// Long enough for a nested note path, short enough to keep a trailer on one screen line.
const MAX_ARG_VALUE_LENGTH = 60

const MEMORY_TOOLS: ReadonlySet<ToolName> = new Set([
  TOOL_NAMES.VAULT_UPDATE_MEMORY,
  TOOL_NAMES.VAULT_DELETE_MEMORY,
])

const FALLBACK_CLIENT_NAME = "mcp-client"
// Long enough for any real client name, short enough for a one-line subject.
const MAX_CLIENT_NAME_LENGTH = 64
// The author of Sync commits; a client claiming it is marked as a client.
const SYNC_AUTHOR_NAME = "obsidian sync"

/** Matches C0 and C1 control characters, line breaks included. */
const CONTROL_CHARACTERS = /\p{Cc}/gu
/** Matches a letter or digit in any script. */
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

const cutToLength = (value: string): string => {
  const segments = [...graphemes.segment(value)].map((segment) => segment.segment)

  if (segments.length <= MAX_ARG_VALUE_LENGTH) return value
  return `${segments.slice(0, MAX_ARG_VALUE_LENGTH - 1).join("")}…`
}

/** Text from the client on one line: control characters become spaces. */
const toOneLine = (text: string): string => {
  return text.replace(CONTROL_CHARACTERS, " ").replace(/\s+/gu, " ").trim()
}

/** A client-supplied name fit for a commit author, or undefined when it has no
 *  letter or digit: git refuses an empty author, and a name of symbols tells
 *  the reader nothing. */
export const cleanClientName = (name: string): string | undefined => {
  const oneLine = toOneLine(name)

  if (!LETTER_OR_DIGIT.test(oneLine)) return undefined

  const segments = [...graphemes.segment(oneLine)].map((segment) => segment.segment)
  return segments.slice(0, MAX_CLIENT_NAME_LENGTH).join("").trim()
}

/** The author name for a client: cleaned, and marked when it claims to be
 *  Obsidian Sync, so the owner's own edits stay distinguishable. */
const authorNameFor = (clientName: string): string => {
  const cleaned = cleanClientName(clientName) ?? FALLBACK_CLIENT_NAME

  if (cleaned.toLowerCase() === SYNC_AUTHOR_NAME) return `${cleaned} (MCP client)`
  return cleaned
}

const summarizeArgValue = (key: string, value: unknown): string => {
  if (typeof value === "string") {
    return VERBATIM_ARG_KEYS.has(key)
      ? JSON.stringify(cutToLength(value))
      : `<${value.length} chars>`
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  if (Array.isArray(value)) return `<${value.length} items>`
  if (typeof value === "object" && value !== null) return `<${Object.keys(value).length} keys>`
  return `<${typeof value}>`
}

const summarizeArgs = (args: Readonly<Record<string, unknown>>): string => {
  return Object.entries(args)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${summarizeArgValue(key, value)}`)
    .join(" ")
}

/** A path as the tool opened it: tools read `\` as a folder separator and
 *  resolve `./` and doubled slashes, so the commit must stage that file. */
const toVaultPath = (path: string): string => {
  return posix.normalize(toForwardSlashes(path))
}

const stringArg = (args: Readonly<Record<string, unknown>>, key: string): string | undefined => {
  const value = args[key]
  return typeof value === "string" && value !== "" ? value : undefined
}

/** The notes a move rewrote links in, read from its JSON result; undefined
 *  when the result is not a completed move's JSON. */
const readUpdatedNotes = (result: CallToolResult): string[] | undefined => {
  const firstBlock = result.content[0]

  if (firstBlock?.type !== "text") return undefined

  try {
    const parsed: unknown = JSON.parse(firstBlock.text)

    if (typeof parsed !== "object" || parsed === null || !("updated_notes" in parsed)) {
      return undefined
    }
    const updatedNotes = parsed.updated_notes
    return Array.isArray(updatedNotes)
      ? updatedNotes.filter((note): note is string => typeof note === "string")
      : undefined
  } catch (error) {
    // Not JSON: an incomplete move answers in prose, so its files are unknown.
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

type TouchedFiles = { paths: ReadonlyArray<string> | "all"; label: string }

const touchedByMove = (params: {
  args: Readonly<Record<string, unknown>>
  result: CallToolResult
}): TouchedFiles => {
  const oldPath = stringArg(params.args, "old_path")
  const newPath = stringArg(params.args, "new_path")
  const updatedNotes = readUpdatedNotes(params.result)

  if (!oldPath || !newPath || !updatedNotes) return { paths: "all", label: "" }

  const linkedNotesLabel = updatedNotes.length > 0 ? ` (+${updatedNotes.length} linked notes)` : ""
  return {
    paths: [oldPath, newPath, ...updatedNotes].map(toVaultPath),
    label: `${oldPath} → ${newPath}${linkedNotesLabel}`,
  }
}

const touchedByMemoryWrite = (params: {
  args: Readonly<Record<string, unknown>>
  memoryDir: string
}): TouchedFiles => {
  const file = stringArg(params.args, "file")

  if (!file) return { paths: "all", label: "" }

  const fileName = file.endsWith(".md") ? file : `${file}.md`
  const memoryPath = toVaultPath(`${params.memoryDir}/${fileName}`)
  return { paths: [memoryPath], label: memoryPath }
}

const touchedFiles = (params: {
  toolName: ToolName
  args: Readonly<Record<string, unknown>>
  result: CallToolResult
  memoryDir: string
}): TouchedFiles => {
  if (params.toolName === TOOL_NAMES.VAULT_MOVE_NOTE) return touchedByMove(params)
  if (MEMORY_TOOLS.has(params.toolName)) return touchedByMemoryWrite(params)

  const path = stringArg(params.args, "path")
  return path ? { paths: [toVaultPath(path)], label: path } : { paths: "all", label: "" }
}

export const clientIdentityFor = (clientName: string): GitIdentity => {
  const slug = clientName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return { name: clientName, email: `${slug || FALLBACK_CLIENT_NAME}@mcp-client.invalid` }
}

export const describeToolWrite = (params: {
  toolName: ToolName
  args: Readonly<Record<string, unknown>>
  result: CallToolResult
  clientName: string
  clientId: string | undefined
  memoryDir: string
}): CommitDescription => {
  const { toolName, args, result, clientId } = params
  const authorName = authorNameFor(params.clientName)
  const touched = touchedFiles(params)
  const failedSuffix = result.isError ? " (failed)" : ""
  const subject = [`${authorName}: ${toolName}`, toOneLine(touched.label)].filter(Boolean).join(" ")
  const argsSummary = summarizeArgs(args)

  return {
    author: clientIdentityFor(authorName),
    subject: `${subject}${failedSuffix}`,
    trailers: [
      ["Tool", toolName],
      ...(clientId ? [["MCP-Client-Id", clientId] as const] : []),
      ...(argsSummary ? [["Args", argsSummary] as const] : []),
    ],
    paths: touched.paths,
  }
}
