/** Vault history tool registration. */

import { z } from "zod"
import { TOOL_NAMES } from "../tool-registry.js"
import type { ToolRegistrationContext } from "./tool-helpers.js"

// Enough to see a note's recent edits without filling the context window.
const DEFAULT_HISTORY_LIMIT = 10
const MAX_HISTORY_LIMIT = 50

export const registerHistoryTools = ({
  registerTool,
  safeHandler,
  whenToolEnabledText,
  logger: sessionLogger,
  history,
}: ToolRegistrationContext): void => {
  registerTool(
    TOOL_NAMES.VAULT_NOTE_HISTORY,
    {
      title: "Note History",
      description: `List the recorded changes to one note, newest first: which AI client changed it, or "Obsidian Sync" for edits from the owner's devices, and when. Follows the note across renames and still lists a deleted note.

Example: vault_note_history({ path: "Projects/Plan.md" })
Example: vault_note_history({ path: "Projects/Plan.md", limit: 3 })

When to use: When the user asks who changed a note, when it changed, or whether an AI client edited or deleted it.${whenToolEnabledText("vault_read_note", " For the note's current text, use vault_read_note.")}

Errors:
- "path must end in ".md" …" — pass the note's full filename, extension included
- "path traversal blocked" / "hidden path blocked" / "absolute path blocked" — pass a vault-relative path outside hidden folders
- "the vault history is unavailable" — the server cannot read its history; ask the server's operator to check its logs

Returns: JSON array of { hash, date, author, subject }: hash is the commit's short id, date ISO 8601, author the client's name or "Obsidian Sync", subject "<client>: <tool> <path>". An empty array when the history holds no change to the note.`,
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe('Vault-relative note path ending in .md (e.g. "Projects/Plan.md").'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_HISTORY_LIMIT)
          .optional()
          .describe(`Most changes to list, newest first. Defaults to ${DEFAULT_HISTORY_LIMIT}.`),
      },
    },
    async ({ path, limit }, extra) => {
      const reqLogger = sessionLogger.child({
        requestId: extra.requestId,
        tool: TOOL_NAMES.VAULT_NOTE_HISTORY,
      })
      reqLogger.info("tool_call", { path, limit })
      return safeHandler(
        reqLogger,
        async () => {
          // Registration is gated on GIT_HISTORY_ENABLED, which is exactly when
          // the server hands a history in; this guards a caller that does not.
          if (!history) throw new Error("the vault history is unavailable")
          return history.gitHistory.noteHistory(
            { path, limit: limit ?? DEFAULT_HISTORY_LIMIT },
            reqLogger,
          )
        },
        (entries) => {
          reqLogger.info("tool_result", { path, count: entries.length })
          return JSON.stringify(entries)
        },
      )
    },
  )
}
