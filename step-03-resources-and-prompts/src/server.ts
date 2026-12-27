import { McpServer } from "@modelcontextprotocol/server";
import { registerPrompts } from "./prompts.ts";
import { registerResources } from "./resources.ts";
import { registerTools } from "./tools.ts";

/** What the server needs from outside: a way to say the list of notes changed. */
export interface ServerHooks {
	onNotesChanged: () => void;
}

/**
 * Builds a new MCP server. The handler calls this for every request, so two
 * callers never share a server.
 */
export function createServer(hooks: ServerHooks): McpServer {
	const server = new McpServer({
		name: "learn-mcp-step-03",
		version: "1.0.0",
	});

	registerTools(server, hooks.onNotesChanged);
	registerResources(server);
	registerPrompts(server);

	return server;
}
