# Notion MCP Gatekeeper

Notion's hosted MCP server, `https://mcp.notion.com/mcp`, as a connection named **Notion**. The connection acts as the signed-in Notion user, so a binding reaches every page they can open, unlike upstream's native Notion Gatekeeper, which reaches only pages picked with full access.

It is upstream's generic MCP connector, `cloudflare-os/packages/gatekeeper-mcp`, with the endpoint fixed. Nothing asks for a URL: the connect link goes straight to Notion's OAuth, which registers its client dynamically, so the Worker needs no secrets. OAuth, token storage, approvals, tool scoping and generated types all come from upstream's `@gadgets/mcp-shared`, linked from the submodule.

## Behavior

- **Name.** The account records the server with `provenance: "deployment"`, so approval prompts say "Notion" rather than whatever the server calls itself.
- **Approvals.** Trust is `byo`, as in upstream's connector. A tool Notion marks `readOnlyHint: true` runs straight away as an observation; every other call waits for approval, and none is applied automatically. Notion MCP can delete pages and restore old versions, so its own annotations are not trusted to approve writes.
- **Grants.** One resource, `https://mcp.notion.com/*`. A grant is the whole server or named tools (`#tool=`). Any other endpoint, including another path on Notion's host, and any `#server=` scope are refused (`src/notion.ts`).
- **Sharing.** Owner-only: observations report `server/notion`, and `verifyObserverAccess` admits nobody.

## Deploying

`workers.notionMcp.name` in `deployment.jsonc` deploys it, bound as `GATEKEEPER_NOTIONMCP` on the Workshop and the router: vendor ID `notionmcp`, route `/gatekeeper/notionmcp`. Every connection is stored under that vendor ID, so it never changes. See `docs/customization.md#notion-mcp-gatekeeper`.

## Keeping up with upstream

`src/index.ts` follows upstream's `gatekeeper-mcp/src/mcp.ts`, and `src/configurator/` and `src/server-subresources.ts` are copies of upstream's. They do not follow the pin. On every pin move, diff `packages/gatekeeper-mcp/src` across the range and port the changes here. The class names and the `v0` migration are upstream's on purpose, so upstream's package could later deploy over this Worker and find its own storage.

## Check

```sh
pnpm exec vp run -F gatekeeper-notionmcp --no-cache build   # configurator codegen, then tsc
pnpm exec vp run -F gatekeeper-notionmcp --no-cache test
pnpm exec wrangler types --include-env=false               # after a wrangler.jsonc change; Env lives in src/env.d.ts
```
