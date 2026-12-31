import { exports } from "cloudflare:workers";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { expect, it } from "vitest";
import { WIDGETS } from "../src/widgets.ts";
import { connect } from "./connect.ts";

// Every call to /mcp needs an access token, so sign in once for this file.
const { token } = await connect();

/** Sends one JSON-RPC request to /mcp and returns its result (or error). */
async function send<T>(method: string, params: object): Promise<{ result?: T; error?: { message: string } }> {
	const response = await exports.default.fetch("http://localhost/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Host: "localhost",
			Authorization: `Bearer ${token}`,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	expect(response.status).toBe(200);
	const body = await response.text();
	const data = body.split("\n").find((line) => line.startsWith("data: "));
	return JSON.parse(data?.slice("data: ".length) ?? body);
}

it("lists every widget as a ui:// resource of the MCP Apps type", async () => {
	const { result } = await send<{ resources: { uri: string; mimeType: string }[] }>("resources/list", {});
	const listed = result?.resources.map(({ uri, mimeType }) => [uri, mimeType]);
	expect(listed).toEqual(Object.values(WIDGETS).map((w) => [w.uri, RESOURCE_MIME_TYPE]));
});

it("serves each widget as one self-contained HTML file", async () => {
	for (const widget of Object.values(WIDGETS)) {
		const { result } = await send<{ contents: { uri: string; mimeType: string; text: string }[] }>("resources/read", { uri: widget.uri });
		const [content] = result?.contents ?? [];
		expect(content?.uri).toBe(widget.uri);
		expect(content?.mimeType).toBe(RESOURCE_MIME_TYPE);
		expect(content?.text).toContain('<div id="root">');
		// The iframe's security policy blocks outside files, so nothing may be
		// loaded by address: scripts and styles are inlined by the build.
		expect(content?.text).not.toMatch(/<(script|link|img)\b[^>]*\b(src|href)=["'](?!data:)/i);
	}
});

it("links each widget to its one tool, and no other tool to any widget", async () => {
	const { result } = await send<{ tools: { name: string; _meta?: { ui?: { resourceUri?: string }; "ui/resourceUri"?: string } }[] }>(
		"tools/list",
		{},
	);
	const linked = (result?.tools ?? []).filter((tool) => tool._meta?.ui?.resourceUri).map((tool) => [tool.name, tool._meta?.ui?.resourceUri]);
	expect(linked).toEqual([
		["list_orders", WIDGETS.ordersTable.uri],
		["get_sales_summary", WIDGETS.salesChart.uri],
		["open_order_form", WIDGETS.orderForm.uri],
	]);
	// registerAppTool also fills the older key, for hosts that only read that one.
	const listOrders = result?.tools.find((tool) => tool.name === "list_orders");
	expect(listOrders?._meta?.["ui/resourceUri"]).toBe(WIDGETS.ordersTable.uri);
});

it("points each tool that could be mistaken for another to the right one", async () => {
	// The model picks a widget by picking a tool, from these descriptions alone.
	// Each pair that overlaps must name the other, so the choice doesn't rest
	// on luck. This checks the signposts are there, not that a model follows
	// them: that is what the test prompts (and step 17's evals) are for.
	const { result } = await send<{ tools: { name: string; description: string }[] }>("tools/list", {});
	const describe = (name: string) => result?.tools.find((t) => t.name === name)?.description ?? "";
	const signposts: [tool: string, names: string[]][] = [
		["list_orders", ["get_sales_summary", "open_order_form"]],
		["get_sales_summary", ["list_orders", "answer_business_question"]],
		["answer_business_question", ["get_sales_summary"]],
		["open_order_form", ["create_order", "list_orders"]],
		["create_order", ["open_order_form"]],
	];
	for (const [tool, names] of signposts) {
		for (const other of names) expect(describe(tool), `${tool} should name ${other}`).toContain(other);
	}
	// Tools with a screen tell the model not to repeat what the screen shows.
	for (const tool of ["list_orders", "get_sales_summary"]) expect(describe(tool)).toMatch(/don't repeat/);
});

it("refuses a widget URI that doesn't exist", async () => {
	const { error } = await send("resources/read", { uri: "ui://stockroom/orders-table-v0.html" });
	expect(error).toBeDefined();
});
