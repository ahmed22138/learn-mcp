import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server.ts";

// Created once, when the Worker starts. This is safe to share because it holds
// only the factory function, never anything about a request.
//
// The server for one request can't reach the open subscriptions/listen streams,
// but the handler can, so each server gets a hook that asks the handler to
// tell those streams the list of notes changed. The hook runs only during a
// request, long after `handler` has been assigned.
const handler = createMcpHandler(
	() => createServer({ onNotesChanged: () => handler.notify.resourcesChanged() }),
	{ route: "/mcp" },
);

export default {
	fetch(request, env, ctx) {
		return handler(request, env, ctx);
	},
} satisfies ExportedHandler;
