import { describe, it, expect } from "vitest"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { clientIdentityFor, describeToolWrite } from "../write-history.js"
import { TOOL_NAMES } from "../tool-registry.js"

const textResult = (text: string): CallToolResult => ({ content: [{ type: "text", text }] })

const CLAUDE = { name: "Claude", email: "claude@mcp-client.invalid" }

describe("describeToolWrite", () => {
  it("names the note a write touched", () => {
    expect(
      describeToolWrite({
        toolName: TOOL_NAMES.VAULT_WRITE_NOTE,
        args: { path: "Projects/Plan.md", body: "secret plan", overwrite: true },
        result: textResult("Wrote Projects/Plan.md"),
        clientName: "Claude",
        clientId: "client-1",
        memoryDir: "About Me",
      }),
    ).toEqual({
      author: CLAUDE,
      subject: "Claude: vault_write_note Projects/Plan.md",
      trailers: [
        ["Tool", "vault_write_note"],
        ["MCP-Client-Id", "client-1"],
        ["Args", 'path="Projects/Plan.md" body=<11 chars> overwrite=true'],
      ],
      paths: ["Projects/Plan.md"],
    })
  })

  it("stages the file a path with backslashes and ./ opens", () => {
    const description = describeToolWrite({
      toolName: TOOL_NAMES.VAULT_PATCH_NOTE,
      args: { path: "./Projects\\Plan.md", operation: "append", content: "x" },
      result: textResult("Applied append"),
      clientName: "Claude",
      clientId: undefined,
      memoryDir: "About Me",
    })

    expect(description.paths).toEqual(["Projects/Plan.md"])
  })

  it("names both paths of a move and every note whose links it rewrote", () => {
    const description = describeToolWrite({
      toolName: TOOL_NAMES.VAULT_MOVE_NOTE,
      args: { old_path: "Old.md", new_path: "Archive/New.md" },
      result: textResult(
        JSON.stringify({
          moved_to: "Archive/New.md",
          links_updated: 3,
          updated_notes: ["A.md", "Board.canvas"],
          pruned_empty_folders: 0,
        }),
      ),
      clientName: "Claude",
      clientId: undefined,
      memoryDir: "About Me",
    })

    expect(description.paths).toEqual(["Old.md", "Archive/New.md", "A.md", "Board.canvas"])
    expect(description.subject).toBe(
      "Claude: vault_move_note Old.md → Archive/New.md (+2 linked notes)",
    )
  })

  it("names the memory file a memory update writes", () => {
    const description = describeToolWrite({
      toolName: TOOL_NAMES.VAULT_UPDATE_MEMORY,
      args: { file: "Principles", section: "Work", entry: "Ship small" },
      result: textResult("Added entry"),
      clientName: "Claude",
      clientId: undefined,
      memoryDir: "About Me",
    })

    expect(description.paths).toEqual(["About Me/Principles.md"])
    expect(description.subject).toBe("Claude: vault_update_memory About Me/Principles.md")
  })

  it("stages every change when a move result cannot be read", () => {
    const description = describeToolWrite({
      toolName: TOOL_NAMES.VAULT_MOVE_NOTE,
      args: { old_path: "Old.md", new_path: "New.md" },
      result: textResult("move incomplete"),
      clientName: "Claude",
      clientId: undefined,
      memoryDir: "About Me",
    })

    expect(description.paths).toBe("all")
  })

  it("stages every change when no path argument is present", () => {
    const description = describeToolWrite({
      toolName: TOOL_NAMES.VAULT_WRITE_NOTE,
      args: {},
      result: textResult("Wrote"),
      clientName: "Claude",
      clientId: undefined,
      memoryDir: "About Me",
    })

    expect(description.paths).toBe("all")
    expect(description.subject).toBe("Claude: vault_write_note")
  })

  it("marks a failed call in the subject", () => {
    const description = describeToolWrite({
      toolName: TOOL_NAMES.VAULT_PATCH_NOTE,
      args: { path: "A.md", operation: "append", content: "x" },
      result: { content: [{ type: "text", text: "concurrent write in progress" }], isError: true },
      clientName: "Claude",
      clientId: undefined,
      memoryDir: "About Me",
    })

    expect(description.subject).toBe("Claude: vault_patch_note A.md (failed)")
  })

  it("leaves out the client id trailer when the client has none", () => {
    const description = describeToolWrite({
      toolName: TOOL_NAMES.VAULT_DELETE_NOTE,
      args: { path: "A.md", prune_empty_folders: false },
      result: textResult("Deleted A.md"),
      clientName: "Claude",
      clientId: undefined,
      memoryDir: "About Me",
    })

    expect(description.trailers).toEqual([
      ["Tool", "vault_delete_note"],
      ["Args", 'path="A.md" prune_empty_folders=false'],
    ])
  })

  it("shortens arguments without quoting note text", () => {
    const description = describeToolWrite({
      toolName: TOOL_NAMES.VAULT_REPLACE_IN_NOTE,
      args: {
        path: "A.md",
        old_text: "private words",
        new_text: "other words",
        replace_all_occurrences: false,
      },
      result: textResult("Replaced 1 occurrence"),
      clientName: "Claude",
      clientId: undefined,
      memoryDir: "About Me",
    })

    expect(description.trailers.at(-1)).toEqual([
      "Args",
      'path="A.md" old_text=<13 chars> new_text=<11 chars> replace_all_occurrences=false',
    ])
  })

  it("summarizes list and object arguments by size", () => {
    const description = describeToolWrite({
      toolName: TOOL_NAMES.VAULT_CREATE_TASK,
      args: {
        path: "Tasks.md",
        description: "Call the bank",
        subtasks: ["a", "b"],
        priority: "high",
      },
      result: textResult(JSON.stringify({ path: "Tasks.md", line: 4 })),
      clientName: "Claude",
      clientId: undefined,
      memoryDir: "About Me",
    })

    expect(description.trailers.at(-1)).toEqual([
      "Args",
      'path="Tasks.md" description=<13 chars> subtasks=<2 items> priority="high"',
    ])
  })

  it("cuts a long path argument to 60 characters", () => {
    const longPath = `${"a".repeat(70)}.md`
    const description = describeToolWrite({
      toolName: TOOL_NAMES.VAULT_DELETE_NOTE,
      args: { path: longPath },
      result: textResult("Deleted"),
      clientName: "Claude",
      clientId: undefined,
      memoryDir: "About Me",
    })

    expect(description.trailers.at(-1)).toEqual(["Args", `path="${"a".repeat(59)}…"`])
  })

  it("lists at most three paths in the subject", () => {
    const description = describeToolWrite({
      toolName: TOOL_NAMES.VAULT_MOVE_NOTE,
      args: { old_path: "Old.md", new_path: "New.md" },
      result: textResult(
        JSON.stringify({ moved_to: "New.md", updated_notes: ["A.md", "B.md", "C.md", "D.md"] }),
      ),
      clientName: "Claude",
      clientId: undefined,
      memoryDir: "About Me",
    })

    expect(description.subject).toBe("Claude: vault_move_note Old.md → New.md (+4 linked notes)")
  })
})

describe("clientIdentityFor", () => {
  it("derives an address from the client name", () => {
    expect(clientIdentityFor("Claude Code")).toEqual({
      name: "Claude Code",
      email: "claude-code@mcp-client.invalid",
    })
  })

  it("falls back to mcp-client for a name without letters or digits", () => {
    expect(clientIdentityFor("☃")).toEqual({ name: "☃", email: "mcp-client@mcp-client.invalid" })
  })
})
