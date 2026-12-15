import { afterEach, describe, expect, it, vi } from "vitest";
import { matchesResourceUrlPattern } from "@gadgets/workshop-shared/gatekeeper";
import { McpClient } from "@gadgets/mcp-shared/client";

import {
  NOTION_MCP_ENDPOINT, NOTION_RESOURCE, NOTION_SERVER, notionGrantScope, notionIdentity,
  notionToolOptions,
} from "../src/notion.js";

// Answers every `tools/list` with `tools`, in one page.
function stubToolsList(tools: unknown[]): void {
  vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
    const id = JSON.parse(String(init?.body)).id;
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { tools } }), {
      status: 200, headers: { "Content-Type": "application/json" },
    });
  });
}

// A tool shaped like Notion's: a long description and a schema of a few kilobytes.
function notionLikeTool(index: number, readOnly: boolean) {
  const properties = Object.fromEntries(Array.from({ length: 12 }, (_, field) => [
    `field_${field}`, { type: "string", description: "Notion-flavored Markdown. ".repeat(8) },
  ]));
  return {
    name: `notion-tool-${index}`,
    title: `Tool ${index}`,
    description: `Does thing ${index}.\n${"More detail. ".repeat(80)}`,
    inputSchema: { type: "object", properties },
    annotations: { readOnlyHint: readOnly },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("NOTION_SERVER", () => {
  // `deployment` provenance is what keeps "Notion" in approval prompts instead of whatever name the
  // server reports about itself.
  it("is a deployment-chosen Notion endpoint", () => {
    expect(NOTION_SERVER).toMatchObject({
      endpoint: "https://mcp.notion.com/mcp",
      serverName: "Notion",
      provenance: "deployment",
    });
  });
});

describe("NOTION_RESOURCE", () => {
  it("matches Notion's endpoint and nothing on another host", () => {
    expect(matchesResourceUrlPattern(NOTION_RESOURCE.urlPattern, NOTION_MCP_ENDPOINT)).toBe(true);
    expect(matchesResourceUrlPattern(NOTION_RESOURCE.urlPattern, "https://mcp.linear.app/mcp")).toBe(false);
    expect(matchesResourceUrlPattern(NOTION_RESOURCE.urlPattern, "https://mcp.notion.com.evil.example/mcp")).toBe(false);
  });
});

describe("notionGrantScope", () => {
  it("grants the whole server when the URL names no tools", () => {
    expect(notionGrantScope(NOTION_MCP_ENDPOINT, NOTION_MCP_ENDPOINT)).toEqual({});
  });

  it("keeps a named-tool scope", () => {
    expect(notionGrantScope(`${NOTION_MCP_ENDPOINT}#tool=notion-search&tool=notion-fetch`, NOTION_MCP_ENDPOINT))
      .toEqual({ tools: ["notion-search", "notion-fetch"] });
  });

  // Same origin, different path: an origin-only check would grant it.
  it("refuses another endpoint on Notion's host", () => {
    expect(() => notionGrantScope("https://mcp.notion.com/sse", NOTION_MCP_ENDPOINT))
      .toThrow(/not https:\/\/mcp\.notion\.com\/sse/);
  });

  it("refuses another host", () => {
    expect(() => notionGrantScope("https://mcp.linear.app/mcp", NOTION_MCP_ENDPOINT)).toThrow();
  });

  it("refuses a portal-style #server= scope rather than ignoring it", () => {
    expect(() => notionGrantScope(`${NOTION_MCP_ENDPOINT}#server=other`, NOTION_MCP_ENDPOINT))
      .toThrow(/gateway/);
  });

  it("refuses when the account recorded some other endpoint", () => {
    expect(() => notionGrantScope(NOTION_MCP_ENDPOINT, "https://mcp.linear.app/mcp"))
      .toThrow(/Reconnect/);
  });
});

describe("notionToolOptions", () => {
  const client = () => new McpClient(NOTION_MCP_ENDPOINT, async () => null);

  // Notion lists about 67 tools: far under the 200-tool cap, but over the full catalog's 96 KiB.
  it("lists every tool of a catalog too large for the full listing, labelled", async () => {
    const tools = Array.from({ length: 67 }, (_, index) => notionLikeTool(index, index % 3 === 0));
    stubToolsList(tools);
    // The fixture trips the limit that refused individual tools before.
    expect((await client().listTools(200)).truncated).toBe(true);

    const options = await notionToolOptions(client(), "byo");
    expect(options).toHaveLength(67);
    expect(options[0]).toEqual({
      value: "notion-tool-0", title: "Tool 0", subtitle: "Does thing 0.", meta: "read-only",
    });
    expect(options[1].meta).toBe("needs approval");
  });

  // A picker missing a tool would hide it from the person granting.
  it("refuses when the server lists more tools than a grant can name", async () => {
    stubToolsList(Array.from({ length: 201 }, (_, index) => ({ name: `t${index}` })));
    await expect(notionToolOptions(client(), "byo"))
      .rejects.toThrow(/too large to select.*Notion listed 201 tools, 201 distinct\./);
  });

  // A cursor that never advances repeats the same page until a scan limit stops the listing.
  it("says when the listing repeated itself", async () => {
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => {
      const id = JSON.parse(String(init?.body)).id;
      const result = { tools: [{ name: "a" }, { name: "b" }], nextCursor: "same" };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
        status: 200, headers: { "Content-Type": "application/json" },
      });
    });
    await expect(notionToolOptions(client(), "byo"))
      .rejects.toThrow(/Notion listed 100 tools, 2 distinct\./);
  });

  // Summaries have their own byte budget; past it a tool is still offered, without a label.
  it("keeps a tool whose summary did not fit, unlabelled", async () => {
    const long = "x".repeat(300);
    stubToolsList(Array.from({ length: 199 }, (_, index) => ({
      name: `t${index}`, title: long, description: long, annotations: { readOnlyHint: true },
    })));
    const options = await notionToolOptions(client(), "byo");
    expect(options).toHaveLength(199);
    expect(options[0].meta).toBe("read-only");
    expect(options.at(-1)).toEqual({ value: "t198", title: "t198", subtitle: undefined, meta: undefined });
  });
});

describe("notionIdentity", () => {
  const self = {
    workspace: { id: "w1", name: "Backflip" },
    user: { type: "person", id: "u1", name: "Anthony McClosky", email: "anthony@backflip.com" },
  };

  it("names the user by email within the workspace, from JSON text", () => {
    expect(notionIdentity({ content: [{ type: "text", text: JSON.stringify(self) }] }))
      .toEqual({ displayName: "Backflip", uniqueName: "anthony@backflip.com (Backflip)" });
  });

  it("reads structured content too", () => {
    expect(notionIdentity({ structuredContent: self })?.uniqueName).toBe("anthony@backflip.com (Backflip)");
  });

  // Notion documents empty names and email only for people.
  it("falls back to the user's name, and leaves out an empty workspace", () => {
    expect(notionIdentity({ structuredContent: { workspace: { name: "" }, user: { type: "bot", name: "Ops bot" } } }))
      .toEqual({ displayName: "Ops bot", uniqueName: "Ops bot" });
  });

  it("names nobody for an error, unparseable text, or no user", () => {
    expect(notionIdentity({ isError: true, structuredContent: self })).toBeNull();
    expect(notionIdentity({ content: [{ type: "text", text: "not json" }] })).toBeNull();
    expect(notionIdentity({ structuredContent: { workspace: { name: "Backflip" }, user: { name: " " } } })).toBeNull();
  });
});
