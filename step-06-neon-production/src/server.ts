import { McpServer } from "@modelcontextprotocol/server";
import type { Caller } from "./caller.ts";
import { registerOrderTools } from "./order-tools.ts";
import { registerSalesTools } from "./sales-tools.ts";
import { registerTools } from "./tools.ts";

/** What the server needs from outside: who is calling. */
export interface ServerHooks {
	/** The verified user, company and current role, resolved once for this request. */
	caller: Caller;
}

/**
 * Builds a new MCP server. The handler calls this for every request, so two
 * callers never share a server, and every handler below sees only this
 * request's caller.
 */
export function createServer(hooks: ServerHooks): McpServer {
	const server = new McpServer({
		name: "learn-mcp-step-06",
		version: "1.0.0",
	});

	registerTools(server, hooks.caller);
	registerSalesTools(server, hooks.caller);
	registerOrderTools(server, hooks.caller);

	return server;
}
