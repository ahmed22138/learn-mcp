import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { connect } from "./connect.ts";

// Every call to /mcp needs an access token, so sign in once for this file.
const { token } = await connect();

const headers = {
	"Content-Type": "application/json",
	Accept: "application/json, text/event-stream",
	// A real client always sends Host. Here we call the Worker directly, so we
	// add it ourselves, or the handler's DNS rebinding check answers 403.
	Host: "localhost",
	Authorization: `Bearer ${token}`,
};

it("answers MCP requests at /mcp", async () => {
	// `initialize` is how clients from before the 2026-07-28 spec connect, and
	// the handler still answers it. It is the simplest request to write by hand.
	const response = await exports.default.fetch("http://localhost/mcp", {
		method: "POST",
		headers,
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: { name: "test", version: "1.0.0" },
			},
		}),
	});

	expect(response.status).toBe(200);
	expect(await response.text()).toContain('"name":"learn-mcp-step-09"');
});

it("serves nothing outside /mcp", async () => {
	const response = await exports.default.fetch("http://localhost/");
	expect(response.status).toBe(404);
});
