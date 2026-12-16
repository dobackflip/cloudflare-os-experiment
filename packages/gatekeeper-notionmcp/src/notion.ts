// What makes this connector Notion's: the one endpoint it talks to, and the grant rule that keeps a
// binding on it. Free of `cloudflare:workers`, so the tests import it as it is.

import type { SupportedResource } from "@gadgets/workshop-shared/gatekeeper";
import type { ConfiguratorUIOption } from "@gadgets/configurator-ui";
import type { ConnectedServer } from "@gadgets/mcp-shared/account";
import type { McpClient } from "@gadgets/mcp-shared/client";
import {
  endpointOfResourceUrl,
  parseToolScope,
  sameEndpoint,
  type ToolScope,
} from "@gadgets/mcp-shared/scope";
import { classifyTool, MAX_TOOLS_PER_SERVER, type ServerTrust } from "@gadgets/mcp-shared/tools";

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
  // Only the connection's owner may observe it, as with upstream's MCP servers, so the Workshop
  // warns before it locks collaborators out of a workspace or gadget.
  ownerOnly: true,
};

/** Notion MCP's read-only tool naming the connection's workspace and user. */
export const NOTION_GET_SELF_TOOL = "notion-get-self";

/**
 * The grant form's tool list: every tool Notion offers, labelled with whether calls need approval.
 *
 * Upstream's connector builds this from the full catalog, whose 96 KiB budget Notion's long
 * descriptions and schemas exceed, so the form refused individual tools. The form needs no
 * schemas: the names index says which tools exist, and is what refuses an incomplete list, since a
 * picker missing a tool would hide it from the person granting. Schema-free summaries supply the
 * titles and annotations. Their labels are advisory, as each call is classified again from the
 * tool's full definition, so a tool whose summary was cut off is still listed, unlabelled.
 */
export async function notionToolOptions(
  client: Pick<McpClient, "listToolIndex" | "listMatchingToolIndex" | "listMatchingToolSummaries">,
  trust: ServerTrust,
): Promise<ConfiguratorUIOption[]> {
  const index = await client.listToolIndex(MAX_TOOLS_PER_SERVER);
  if (index.truncated) throw await incompleteListingError(client);
  const summaries = new Map((await client.listMatchingToolSummaries(MAX_TOOLS_PER_SERVER, () => true))
    .map(tool => [tool.name, tool]));
  return index.tools.map(({ name }) => {
    const tool = summaries.get(name);
    return {
      value: name,
      title: tool?.title ?? name,
      subtitle: tool?.description?.split(/\r?\n/)[0],
      meta: tool && (classifyTool(tool, trust).mode === "read" ? "read-only" : "needs approval"),
    };
  });
}

/**
 * Upstream's refusal of an incomplete listing, with what Notion's listing held before a limit
 * stopped it: more than 200 distinct tools, or the same tools over and over from a cursor that
 * does not advance. Counts only, so nothing Notion wrote reaches the message.
 */
async function incompleteListingError(client: Pick<McpClient, "listMatchingToolIndex">): Promise<Error> {
  const distinct = new Set<string>();
  let seen = 0;
  let survey = "";
  try {
    // Retains nothing, so only the scan limits stop it.
    await client.listMatchingToolIndex(MAX_TOOLS_PER_SERVER, tool => {
      seen++;
      distinct.add(tool.name);
      return false;
    });
    survey = ` Notion listed ${seen} tools, ${distinct.size} distinct.`;
  } catch {
    survey = seen ? ` Notion listed ${seen} tools, ${distinct.size} distinct, then failed.` : "";
  }
  return new Error(
    `This server's tool catalog is too large to select individual tools. Grant all tools instead.${survey}`);
}

/** Longest piece of identity text kept: it heads the account row. */
const MAX_IDENTITY_TEXT = 80;

function identityText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/\s+/g, " ").trim().slice(0, MAX_IDENTITY_TEXT);
  return cleaned || undefined;
}

/**
 * Who a connection is, from a `notion-get-self` result, or null when it names nobody.
 *
 * `uniqueName` is both the account row's title and the identity the Workshop dedupes accounts on,
 * so it carries the workspace: the same person in two workspaces is two connections. Notion
 * documents `user.email` (people only), `user.name` and `workspace.name`, any of which can be
 * empty. The result arrives as structured content or as JSON text, depending on the server.
 */
export function notionIdentity(result: { structuredContent?: unknown; content?: unknown; isError?: boolean }):
  { displayName: string; uniqueName: string } | null {
  if (result.isError) return null;
  let self: unknown = result.structuredContent;
  if (!self || typeof self !== "object") {
    const text = Array.isArray(result.content)
      ? result.content.find((block): block is { type: "text"; text: string } =>
        block?.type === "text" && typeof block.text === "string")?.text
      : undefined;
    try {
      self = text === undefined ? undefined : JSON.parse(text);
    } catch {
      return null;
    }
  }
  const { user, workspace } = (self ?? {}) as { user?: Record<string, unknown>; workspace?: Record<string, unknown> };
  const name = identityText(user?.name);
  const who = identityText(user?.email) ?? name;
  if (!who) return null;
  const workspaceName = identityText(workspace?.name);
  return {
    displayName: workspaceName ?? name ?? who,
    uniqueName: workspaceName ? `${who} (${workspaceName})` : who,
  };
}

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
