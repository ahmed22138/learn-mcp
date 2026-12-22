import { McpServer } from "@modelcontextprotocol/server";
import { registerTools } from "./tools.ts";

/**
 * Builds a new MCP server. The handler calls this for every request, so two
 * callers never share a server.
 */
export function createServer(): McpServer {
	const server = new McpServer({
		name: "learn-mcp-step-01",
		version: "1.0.0",
	});

	registerTools(server);

	return server;
}
