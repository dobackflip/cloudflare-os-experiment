// What makes this connector Notion's: the one endpoint it talks to, and the grant rule that keeps a
// binding on it. Free of `cloudflare:workers`, so the tests import it as it is.

import type { SupportedResource } from "@gadgets/workshop-shared/gatekeeper";
import type { ConnectedServer } from "@gadgets/mcp-shared/account";
import {
  endpointOfResourceUrl,
  parseToolScope,
  sameEndpoint,
  type ToolScope,
} from "@gadgets/mcp-shared/scope";

/** Notion's hosted MCP server. */
export const NOTION_MCP_ENDPOINT = "https://mcp.notion.com/mcp";

/**
 * The server record every account connects with, first connect and reconnect alike.
 *
 * `provenance: "deployment"` is what keeps the name: `McpAccountBase` adopts the server's
 * self-reported name only for an endpoint a user chose, so every approval prompt says "Notion".
 * `auth: "oauth"` is Notion's dynamic client registration; the probe corrects it if that changes.
 */
export const NOTION_SERVER: ConnectedServer = {
  endpoint: NOTION_MCP_ENDPOINT,
  serverId: "notion",
  serverName: "Notion",
  provenance: "deployment",
  auth: "oauth",
};

/** The one resource type this connector offers. */
export const NOTION_RESOURCE: SupportedResource = {
  id: "notion",
  // Origin-scoped, as the portal connector scopes its own: a resource URL for anything else matches
  // nothing here. The full endpoint is compared in `notionGrantScope`.
  urlPattern: `${new URL(NOTION_MCP_ENDPOINT).origin}/*`,
  title: "Notion",
  description:
    "Every page you can open in Notion, through Notion's MCP server. Writes need approval.",
};

/**
 * The scope a resource URL grants on the account's connection, or a thrown error when the URL is
 * not this connector's to grant.
 *
 * `connected` is the endpoint the account recorded. An account only ever connects to Notion, but a
 * facet calls whatever the account recorded, so the check covers both sides rather than trusting
 * that. A `#server=` scope belongs to the portal connector's grammar and is refused rather than
 * ignored, as the generic connector refuses it.
 */
export function notionGrantScope(url: string, connected: string): ToolScope {
  if (!sameEndpoint(connected, NOTION_MCP_ENDPOINT)) {
    throw new Error(`This connection is for ${endpointOfResourceUrl(connected)}, not Notion. Reconnect it.`);
  }
  const requested = new URL(url, NOTION_MCP_ENDPOINT);
  if (!sameEndpoint(requested.toString(), NOTION_MCP_ENDPOINT)) {
    throw new Error(
      `This connection is for ${NOTION_MCP_ENDPOINT}, not ${endpointOfResourceUrl(requested)}.`);
  }
  const scope = parseToolScope(requested);
  if (scope.serverId !== undefined) {
    throw new Error(`"${url}" scopes the grant to one server behind a gateway, which Notion is not.`);
  }
  return scope;
}
