/** MCP tool definitions — computes the enabled tool set from the registry
 *  and orchestrates tool group registration through the gated wrapper. */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { PdfExtractor } from "../vault-operations/pdf-extractor.js"
import type { SearchIndex } from "../search/search-index.js"
import type { VaultConfig } from "../config.js"
import type { Logger } from "../../logger.js"
import { TOOL_REGISTRY, TOOL_REGISTRY_BY_NAME } from "./tool-registry.js"
import type { RegistryEntry, ToolGroup, ToolName } from "./tool-registry.js"
import { createToolAvailability } from "./tool-availability.js"
import { createSafeHandlers, createStrictInputObject } from "./tools/tool-helpers.js"
import type {
  RegisterGatedTool,
  ToolInputObject,
  ToolRegistrationContext,
  WriteHistory,
} from "./tools/tool-helpers.js"
import type { ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js"
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js"
import type {
  CallToolResult,
  ServerNotification,
  ServerRequest,
} from "@modelcontextprotocol/sdk/types.js"
import { HistoryUnavailableError } from "../vault-operations/git-history.js"
import { cleanClientName, describeToolWrite } from "./write-history.js"
import { registerVaultCrudTools } from "./tools/vault-crud-tools.js"
import { registerSearchTools } from "./tools/search-tools.js"
import { registerMemoryTools } from "./tools/memory-tools.js"
import { registerDailyNoteTools } from "./tools/daily-note-tools.js"
import { registerTaskTools } from "./tools/task-tools.js"
import { registerAssetTools } from "./tools/asset-tools.js"
import { registerHistoryTools } from "./tools/history-tools.js"

/** One AND-chain of independent predicates over the registry decides the
 *  tool surface. Each axis contributes one predicate: the flag-gated groups
 *  (memory, asset), read-only mode — which keeps exactly the tools whose own
 *  `readOnlyHint` annotation says they don't write — and the DISABLED_TOOLS
 *  per-tool list. Subtractive only: no predicate can re-enable a tool
 *  another predicate removed. */
const isEntryEnabled = (entry: RegistryEntry, config: VaultConfig): boolean => {
  if (entry.group === "memory" && !config.memoryEnabled) return false
  if (entry.group === "asset" && !config.fileToolsEnabled) return false
  if (entry.group === "history" && !config.gitHistoryEnabled) return false
  if (config.readOnlyMode && !entry.annotations.readOnlyHint) return false
  if (config.disabledTools.has(entry.name)) return false
  return true
}

/** The set of tool names this config serves — shared by registration, the
 *  router's server metadata, and prompt gating so they cannot disagree. */
export const computeEnabledToolNames = (config: VaultConfig): ReadonlySet<ToolName> => {
  const enabledEntries = TOOL_REGISTRY.filter((entry) => isEntryEnabled(entry, config))
  return new Set(enabledEntries.map((entry) => entry.name))
}

const HISTORY_UNAVAILABLE_TEXT = "write refused: the vault history is unavailable"
const UNRECORDED_WRITE_WARNING =
  "Warning: the write was applied but not recorded in the vault history."
// The author of a write whose client gave no name, at sign-in or at connect.
const FALLBACK_CLIENT_NAME = "mcp-client"

type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>

type ToolHandler<Args> = (args: Args, extra: ToolExtra) => Promise<CallToolResult>

/** Wraps a write tool's handler so each call is committed to the vault
 *  history under the calling client's name. */
const recordInHistory = <Args extends Readonly<Record<string, unknown>>>(params: {
  toolName: ToolName
  handler: ToolHandler<Args>
  history: WriteHistory
  server: McpServer
  config: VaultConfig
  logger: Logger
}): ToolHandler<Args> => {
  const { toolName, handler, history, server, config } = params

  const clientNameFor = async (clientId: string | undefined): Promise<string> => {
    const registeredName = clientId ? await history.resolveClientName(clientId) : undefined
    const handshakeName = server.server.getClientVersion()?.name
    // A blank or symbol-only name counts as no name, so the next source is used.
    const usableName = (name: string | undefined): string | undefined => {
      return name === undefined ? undefined : cleanClientName(name)
    }
    return usableName(registeredName) ?? usableName(handshakeName) ?? FALLBACK_CLIENT_NAME
  }

  return async (args, extra) => {
    const reqLogger = params.logger.child({ requestId: extra.requestId, tool: toolName })
    const clientId = extra.authInfo?.clientId
    const clientName = await clientNameFor(clientId)
    const describe = (result: CallToolResult): ReturnType<typeof describeToolWrite> => {
      return describeToolWrite({
        toolName,
        args,
        result,
        clientName,
        clientId,
        memoryDir: config.memoryDir,
      })
    }

    try {
      const recorded = await history.gitHistory.recordWrite(
        { describe },
        async () => handler(args, extra),
        reqLogger,
      )
      const unrecordedRequiredWrite =
        recorded.outcome === "after-commit-failed" && config.gitHistoryRequired

      if (!unrecordedRequiredWrite) return recorded.result
      return {
        ...recorded.result,
        content: [...recorded.result.content, { type: "text", text: UNRECORDED_WRITE_WARNING }],
      }
    } catch (error) {
      if (error instanceof HistoryUnavailableError) {
        reqLogger.warn("write refused", { reason: "history unavailable" })
        return { isError: true, content: [{ type: "text", text: HISTORY_UNAVAILABLE_TEXT }] }
      }
      throw error
    }
  }
}

/** Binds the SDK server and the enabled set into the gate every group module
 *  registers through. See RegisterGatedTool for the contract. */
const createGatedRegisterTool = (params: {
  server: McpServer
  enabledToolNames: ReadonlySet<ToolName>
  search: Pick<SearchIndex, "trackForegroundWork">
  history: WriteHistory | undefined
  config: VaultConfig
  logger: Logger
}): RegisterGatedTool => {
  const { server, enabledToolNames, search, history } = params

  return (name, config, handler) => {
    const entry = TOOL_REGISTRY_BY_NAME.get(name)

    if (!entry) {
      throw new Error(`tool is not in the registry: ${name}`)
    }
    if (!enabledToolNames.has(name)) return

    // The index counts the call as in flight and returns the handler's own result; background
    // embedding waits while the count is above zero, for a few seconds at most per model call,
    // because model inference would share the one JavaScript thread with the call.
    const trackedHandler: typeof handler = (args, extra) => {
      // The async wrapper turns a handler's synchronous result into a promise
      return search.trackForegroundWork(async () => handler(args, extra))
    }
    // Read-only tools never change the vault, so only writers are recorded.
    const recordedHandler: typeof handler =
      history && !entry.annotations.readOnlyHint
        ? recordInHistory({
            toolName: name,
            handler: async (args, extra) => trackedHandler(args, extra),
            history,
            server,
            config: params.config,
            logger: params.logger,
          })
        : trackedHandler

    // Type inference picks the raw shape for InputArgs; no tool has an output schema
    server.registerTool<ZodRawShapeCompat, ToolInputObject<typeof config.inputSchema>>(
      name,
      {
        ...config,
        inputSchema: createStrictInputObject(config.inputSchema),
        annotations: entry.annotations,
      },
      recordedHandler,
    )
  }
}

/** Group register functions, invoked in registration order. Groups whose
 *  tools are all disabled are skipped entirely, so a disabled group performs
 *  none of its per-group setup. */
const GROUP_REGISTRARS: readonly (readonly [
  ToolGroup,
  (context: ToolRegistrationContext) => void,
])[] = [
  ["vault-crud", registerVaultCrudTools],
  ["search", registerSearchTools],
  ["memory", registerMemoryTools],
  ["daily-note", registerDailyNoteTools],
  ["task", registerTaskTools],
  ["asset", registerAssetTools],
  ["history", registerHistoryTools],
]

export const registerTools = (params: {
  server: McpServer
  vaultPath: string
  search: SearchIndex
  pdfExtractor: PdfExtractor
  logger: Logger
  config: VaultConfig
  /** Set when GIT_HISTORY_ENABLED is on and the server is not read-only. */
  history?: WriteHistory | undefined
}): void => {
  const enabledToolNames = computeEnabledToolNames(params.config)
  const availability = createToolAvailability(enabledToolNames)
  const context: ToolRegistrationContext = {
    ...availability,
    ...createSafeHandlers({
      isToolEnabled: availability.isToolEnabled,
      vaultPath: params.vaultPath,
    }),
    registerTool: createGatedRegisterTool({
      server: params.server,
      enabledToolNames,
      search: params.search,
      history: params.history,
      config: params.config,
      logger: params.logger,
    }),
    vaultPath: params.vaultPath,
    search: params.search,
    pdfExtractor: params.pdfExtractor,
    logger: params.logger,
    config: params.config,
    history: params.history,
  }

  const groupHasEnabledTools = (group: ToolGroup): boolean => {
    return TOOL_REGISTRY.some((entry) => entry.group === group && enabledToolNames.has(entry.name))
  }

  for (const [group, registerGroup] of GROUP_REGISTRARS) {
    if (groupHasEnabledTools(group)) {
      registerGroup(context)
    }
  }

  params.logger.info("registered tools", { count: enabledToolNames.size })
}
