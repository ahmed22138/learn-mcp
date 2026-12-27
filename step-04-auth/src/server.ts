import { McpServer } from "@modelcontextprotocol/server";
import type { Caller } from "./caller.ts";
import { registerPrompts } from "./prompts.ts";
import { registerResources } from "./resources.ts";
import { registerTools } from "./tools.ts";

/** What the server needs from outside: who is calling, and a way to say the list of notes changed. */
export interface ServerHooks {
	/** The verified user, company and current role, resolved once for this request. */
	caller: Caller;
	onNotesChanged: () => void;
}

/**
 * Builds a new MCP server. The handler calls this for every request, so two
 * callers never share a server, and every handler below sees only this
 * request's caller.
 */
export function createServer(hooks: ServerHooks): McpServer {
	const server = new McpServer({
		name: "learn-mcp-step-04",
		version: "1.0.0",
	});

	registerTools(server, hooks.caller, hooks.onNotesChanged);
	registerResources(server, hooks.caller);
	registerPrompts(server);

	return server;
}
