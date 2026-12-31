import { McpServer } from "@modelcontextprotocol/server";
import { registerCompanyTools } from "./company-tools.ts";
import { registerOrderTools } from "./order-tools.ts";
import { registerSalesTools } from "./sales-tools.ts";
import { registerSearchTools } from "./search-tools.ts";
import type { TenantContext } from "./tenant.ts";
import { registerTools } from "./tools.ts";
import { registerWidgets } from "./widgets.ts";

/** What the server needs from outside: who is calling, for which company. */
export interface ServerHooks {
	/** The tenant context, resolved once for this request by tenant.ts. */
	tenant: TenantContext;
}

/**
 * Builds a new MCP server. The handler calls this for every request, so two
 * callers never share a server, and every handler below sees only this
 * request's tenant context. Any resource or prompt added later is registered
 * here the same way, with the same context.
 */
export function createServer(hooks: ServerHooks): McpServer {
	const server = new McpServer({
		name: "learn-mcp-step-09",
		version: "1.0.0",
	});

	registerTools(server, hooks.tenant);
	registerSalesTools(server, hooks.tenant);
	registerSearchTools(server, hooks.tenant);
	registerOrderTools(server, hooks.tenant);
	registerCompanyTools(server, hooks.tenant);
	// The ui:// widget resources: the same HTML for every company, no data.
	registerWidgets(server);

	return server;
}
