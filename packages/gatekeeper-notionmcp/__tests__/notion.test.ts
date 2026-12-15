import { describe, expect, it } from "vitest";
import { matchesResourceUrlPattern } from "@gadgets/workshop-shared/gatekeeper";

import { NOTION_MCP_ENDPOINT, NOTION_RESOURCE, NOTION_SERVER, notionGrantScope } from "../src/notion.js";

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
