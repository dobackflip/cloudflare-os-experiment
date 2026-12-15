// The Notion MCP gatekeeper: Notion's hosted MCP server as a Gadgets capability, under Notion's own
// name and logo.
//
// Upstream's generic MCP connector (cloudflare-os/packages/gatekeeper-mcp/src/mcp.ts) with the
// endpoint fixed, so there is no form asking for a URL: the connect link goes straight to Notion's
// OAuth. Everything else -- OAuth with dynamic client registration, token storage, approvals, tool
// scoping, generated types -- is `@gadgets/mcp-shared`, as it is there. Notion MCP acts as the
// signed-in user, so a binding reaches every page they can open.
//
// The class names and the `v0` migration are upstream's, so a later switch to upstream's package
// under this Worker's name would find its own classes. Changes to upstream's `mcp.ts` are ported
// here by hand on each pin move; see the README.
import { RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { validateRpc, skipRpcValidation } from "capnweb-validate";
import { createLogger } from "@gadgets/observability/logger";
import {
  stripTrailingSlashes,
  workerVersionTag,
  type AccountDescription,
  type AvatarImage,
  type Gatekeeper,
  type GatekeeperConnectCallback,
  type GatekeeperConnectOptions,
  type GatekeeperUser,
  type GatekeeperUserVerifier,
  type GatekeeperVendor as GatekeeperVendorIface,
  type ResourceConfiguratorFrame,
  type ResourceDescription,
  type SupportedResource,
  type VendorDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { ToolCatalog } from "@gadgets/mcp-shared/client";
import { classifyTool, type ServerTrust } from "@gadgets/mcp-shared/tools";
import { bindingNameFragment } from "@gadgets/mcp-shared/util";
import type { McpLog, McpLogFields } from "@gadgets/mcp-shared/log";
import { generateSessionTypes, sessionTypeName } from "@gadgets/mcp-shared/schema-to-ts";
import { McpAccountBase, type ConnectOutcome } from "@gadgets/mcp-shared/account";
import { generateNonce } from "@gadgets/mcp-shared/connect-nonce";
import { fetchTools, withClient, type ConnectionAccount } from "@gadgets/mcp-shared/connection";
import { McpSessionBase } from "@gadgets/mcp-shared/session";
import { McpFacetBase } from "@gadgets/mcp-shared/facet";
import {
  endpointTag,
  requireCompleteCatalogForToolSelection,
  validateToolScopeAgainstCatalog,
  type ToolScope,
} from "@gadgets/mcp-shared/scope";
import {
  connectHandoffPageHtml,
  errorPageHtml,
  htmlResponse,
  INVALID_LINK_HTML,
} from "@gadgets/mcp-shared/html";
import { handleMcpHttpRequest } from "@gadgets/mcp-shared/http";
import {
  McpGatekeeperUserBase,
  mcpGatekeeperUserContext,
  type McpGatekeeperUserProps,
} from "@gadgets/mcp-shared/user";
import type { ConfiguratorUIOption } from "@gadgets/configurator-ui";
import { MCP_BASE_TYPES } from "@gadgets/mcp-shared/base-types";
import {
  NOTION_GET_SELF_TOOL,
  NOTION_RESOURCE,
  NOTION_SERVER,
  notionGrantScope,
  notionIdentity,
} from "./notion.js";
import { assertOwnServerSubresources, serverSubresourceId } from "./server-subresources.js";
import NOTION_LOGO_SVG from "./notion-logo.svg";
import MCP_SERVER_CONFIGURATOR_HTML from "./generated/server-configurator-ui.txt";
import type { McpServerConfiguratorRpc } from "./configurator/server-configurator-types";

const VENDOR_ID = "notionmcp";

// The deployment chose this endpoint, so `vetted` would be defensible, but it would let Notion's own
// annotations auto-apply writes, and Notion MCP can delete pages and restore old versions. `byo`
// still runs a tool Notion marks `readOnlyHint: true` straight away, and queues everything else.
const TRUST: ServerTrust = "byo";

const logger = createLogger<McpLogFields>({ component: "gatekeeper.notionmcp", vendorId: VENDOR_ID });

const NOTION_AVATAR: AvatarImage = {
  url: `data:image/svg+xml,${encodeURIComponent(NOTION_LOGO_SVG)}`,
};

function getBaseUrl(env: Env): string {
  return stripTrailingSlashes(env.BASE_URL ?? "http://localhost:8787/gatekeeper/notionmcp");
}

// ---------------------------------------------------------------------------
// HTTP handler -- the connect link and the OAuth callback. There is no page asking which server to
// connect, so the only browser round trip is Notion's own authorization.

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleMcpHttpRequest(req, {
      baseUrl: getBaseUrl(env),
      accountForId: id => ctx.exports.McpAccount.get(
        ctx.exports.McpAccount.idFromString(id)),
      log: logger,
      connect: async (request, account, initiationNonce) => {
        if (request.method !== "GET") return new Response("Method Not Allowed", { status: 405 });
        return continueConnect(account, initiationNonce);
      },
    });
  },
};

// The same call for a first connect and a reconnect: the target never changes.
async function continueConnect(
  account: DurableObjectStub<McpAccount>,
  initiationNonce: string,
): Promise<Response> {
  let outcome: ConnectOutcome;
  try {
    outcome = await account.beginConnect(initiationNonce, NOTION_SERVER);
  } catch (err) {
    logger.warn("connect failed", { event: "connect.failed", error: err });
    return htmlResponse(errorPageHtml(
      "Could not connect to Notion", err instanceof Error ? err.message : String(err)), 502);
  }

  if (outcome.kind === "invalid") return htmlResponse(INVALID_LINK_HTML, 400);
  if (outcome.kind === "redirect") return Response.redirect(outcome.url, 302);
  return htmlResponse(connectHandoffPageHtml(outcome.handoff));
}

// ---------------------------------------------------------------------------
// Vendor

@validateRpc()
export class GatekeeperVendor extends WorkerEntrypoint<Env> implements GatekeeperVendorIface {
  async describe(): Promise<VendorDescription> {
    return {
      displayName: "Notion",
      url: "https://developers.notion.com/docs/mcp",
      logo: NOTION_AVATAR,
      color: "#f7f6f3",
      tagline: "Every page you can open in Notion",
      description:
        "Search, read and edit Notion as yourself, through Notion's MCP server: every page you " +
        "can open, not only ones shared with an integration. Reads happen straight away. " +
        "Anything that writes waits for your approval.",
    };
  }

  async versionTag(): Promise<string | undefined> {
    return workerVersionTag(this.env);
  }

  async connectAccount(
    callback: Fetcher<GatekeeperConnectCallback>,
    _options?: GatekeeperConnectOptions,
  ): Promise<{ url: string }> {
    const accountId = this.ctx.exports.McpAccount.newUniqueId();
    const initiationNonce = generateNonce();
    await this.ctx.exports.McpAccount.get(accountId).setCallback(callback, initiationNonce);
    return { url: `${getBaseUrl(this.env)}/${accountId.toString()}/${initiationNonce}` };
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return [NOTION_RESOURCE];
  }

  async getTypeScriptTypes(): Promise<string> {
    // The per-tool overloads are generated per resource, in `McpGatekeeperImpl.getTypeScriptTypes()`.
    return MCP_BASE_TYPES;
  }
}

// ---------------------------------------------------------------------------
// Account DO -- owns every credential for one user's Notion connection.

export class McpAccount extends McpAccountBase<Env> {
  protected baseUrl(): string {
    return getBaseUrl(this.env);
  }

  protected log(): McpLog {
    return logger;
  }

  protected mintAccount(): Fetcher<GatekeeperUser> {
    const props: McpGatekeeperUserProps = { accountObjectId: this.ctx.id.toString() };
    return this.ctx.exports.GatekeeperUserImpl({ props });
  }
}

// ---------------------------------------------------------------------------
// Account-facing interface

@validateRpc()
export class GatekeeperUserImpl
  extends McpGatekeeperUserBase<Env>
  implements GatekeeperUser {

  #account(): DurableObjectStub<McpAccount> {
    return this.ctx.exports.McpAccount.get(
      this.ctx.exports.McpAccount.idFromString(this.ctx.props.accountObjectId));
  }

  protected [mcpGatekeeperUserContext]() {
    return { account: this.#account(), avatar: NOTION_AVATAR, baseUrl: getBaseUrl(this.env) };
  }

  /**
   * Names the connected Notion user and workspace, from `notion-get-self`. The inherited
   * description names only the endpoint, which every Notion connection shares, so the Workshop
   * would show each one alike and refuse a second as a duplicate of the first. Best-effort: when
   * Notion cannot say, the account is still connected, so it falls back to the inherited one.
   */
  async describe(): Promise<AccountDescription> {
    const fallback = await super.describe();
    try {
      const server = await this.#account().getServer();
      const result = await withClient(this.env, this.#account(), server.endpoint,
        client => client.callTool(NOTION_GET_SELF_TOOL, {}));
      const identity = notionIdentity(result);
      if (identity) return { ...fallback, ...identity };
      logger.warn("notion-get-self named nobody", { event: "describe.identity.missing" });
    } catch (err) {
      logger.warn("could not read the Notion identity", { event: "describe.identity.failed", error: err });
    }
    return fallback;
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return [NOTION_RESOURCE];
  }

  async getGatekeeperClassFor(url: string): Promise<{
    class: DurableObjectClass<Gatekeeper<unknown>>;
    resource: SupportedResource;
  }> {
    const server = await this.#account().getServer();
    const scope = notionGrantScope(url, server.endpoint);
    if (scope.tools !== undefined) {
      const selected = new Set(scope.tools);
      validateToolScopeAgainstCatalog(
        scope,
        selected.size === 0
          ? { tools: [], truncated: false }
          : await withClient(
            this.env,
            this.#account(),
            server.endpoint,
            client => client.listMatchingToolIndex(selected.size, tool => selected.has(tool.name)),
          ),
      );
    }

    const props: McpGatekeeperImplProps = {
      accountObjectId: this.ctx.props.accountObjectId,
      endpoint: server.endpoint,
      serverId: NOTION_SERVER.serverId,
      serverName: NOTION_SERVER.serverName,
      scope,
    };
    return { class: this.ctx.exports.McpGatekeeperImpl({ props }), resource: NOTION_RESOURCE };
  }

  async startResourceConfigurator(_resourceUrlPattern: string): Promise<ResourceConfiguratorFrame> {
    return {
      iframeHtml: MCP_SERVER_CONFIGURATOR_HTML,
      ui: new RpcStub(new McpServerConfiguratorUI(this.env, this.#account())),
    };
  }

  @skipRpcValidation()
  async getVerifier(): Promise<Fetcher<GatekeeperUserVerifier>> {
    return this.ctx.exports.McpVerifier({});
  }
}

// ---------------------------------------------------------------------------
// Verifier

// Required by the `GatekeeperUser` contract but never interrogated, since `verifyObserverAccess`
// admits nobody. Carries no props for the same reason.
@validateRpc()
export class McpVerifier extends WorkerEntrypoint<Env> implements GatekeeperUserVerifier {
  verify(): void {}
}

// ---------------------------------------------------------------------------
// Resource configurator

@validateRpc()
class McpServerConfiguratorUI extends RpcTarget implements McpServerConfiguratorRpc {
  #env: Env;
  #account: DurableObjectStub<McpAccount>;
  #toolsPromise: Promise<ToolCatalog> | undefined;

  constructor(env: Env, account: DurableObjectStub<McpAccount>) {
    super();
    this.#env = env;
    this.#account = account;
  }

  async getEndpoint(): Promise<string> {
    return (await this.#account.getServer()).endpoint;
  }

  // One `tools/list` per configurator frame, shared by every question the form asks.
  #tools(): Promise<ToolCatalog> {
    this.#toolsPromise ??= (async () => {
      const server = await this.#account.getServer();
      return await fetchTools(this.#env, this.#account, server.endpoint);
    })();
    return this.#toolsPromise;
  }

  async listToolOptions(): Promise<ConfiguratorUIOption[]> {
    const { tools, truncated } = await this.#tools();
    requireCompleteCatalogForToolSelection(truncated);
    return tools.map(tool => ({
      value: tool.name,
      title: tool.title ?? tool.name,
      subtitle: tool.description?.split(/\r?\n/)[0],
      // Surfaced here so the person granting can see, per tool, whether calls will interrupt them.
      meta: classifyTool(tool, TRUST).mode === "read" ? "read-only" : "needs approval",
    }));
  }
}

// ---------------------------------------------------------------------------
// Gatekeeper facet

type McpGatekeeperImplProps = {
  accountObjectId: string;
  endpoint: string;
  serverId: string;
  serverName: string;
  // How much of Notion this binding may call. Empty means every tool, including ones added later.
  scope: ToolScope;
};

export class McpGatekeeperImpl
  extends McpFacetBase<Env, McpGatekeeperImplProps, McpSessionImpl> {

  protected get log() {
    return logger;
  }

  /** Namespaces this binding's action-kind tags by the whole endpoint, as upstream does. */
  protected get actionScopeTag(): string {
    return `mcp:${endpointTag(this.ctx.props.endpoint)}`;
  }

  protected account(): ConnectionAccount {
    return this.ctx.exports.McpAccount.get(
      this.ctx.exports.McpAccount.idFromString(this.ctx.props.accountObjectId));
  }

  protected get trust(): ServerTrust {
    return TRUST;
  }

  protected get sessionClass() {
    return McpSessionImpl;
  }

  protected get observerName(): string {
    return "Notion";
  }

  get serverName(): string {
    return this.ctx.props.serverName;
  }

  get observationSubresources(): string[] {
    return [serverSubresourceId(this.ctx.props.serverId)];
  }

  /**
   * Owner-only: a binding runs on its owner's Notion permissions, and being able to sign in to
   * Notion is not evidence of being allowed to see what the owner read. A valid `server/notion`
   * admits nobody; any other ID fails the whole call.
   */
  async verifyObserverAccess(
    _observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    assertOwnServerSubresources(subresources, this.ctx.props.serverId);
    return { allowedObserverIds: [] };
  }

  /** The same `server/notion` reads report, which admits nobody, as upstream's connector exports. */
  async getHistoricalSubresources(): Promise<string[]> {
    return [serverSubresourceId(this.ctx.props.serverId)];
  }

  async describe(): Promise<ResourceDescription> {
    const tools = await this.tools();
    const reads = tools.filter(entry => entry.mode === "read").length;
    const { scope, serverName } = this.ctx.props;

    const counts = `${reads} read-only, ${tools.length - reads} requiring approval`;
    const plural = tools.length === 1 ? "" : "s";
    const snippet = scope.tools
      ? `${scope.tools.length} named Notion tool${scope.tools.length === 1 ? "" : "s"} \u2014 ` +
        `${counts}. Other tools are refused.`
      : `All Notion tools; ${tools.length} tool definition${plural} shown here (${counts}).`;

    return {
      url: this.resourceUrl,
      title: scope.tools?.length === 1 ? `${serverName}: ${scope.tools[0]}` : serverName,
      snippet,
      suggestedBindingName: `MCP_${bindingNameFragment(this.ctx.props.serverId)}`,
      tsType: sessionTypeName(this.ctx.props.serverId, this.resourceUrl),
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return generateSessionTypes({
      baseTypes: MCP_BASE_TYPES,
      serverId: this.ctx.props.serverId,
      serverName: this.ctx.props.serverName,
      endpoint: this.ctx.props.endpoint,
      discriminator: this.resourceUrl,
      trust: TRUST,
      tools: await this.tools(),
    });
  }
}

// ---------------------------------------------------------------------------
// Session -- the capability handed to the Gadget

@validateRpc()
class McpSessionImpl extends McpSessionBase {}
