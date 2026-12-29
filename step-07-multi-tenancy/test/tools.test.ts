import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { connect } from "./connect.ts";

// Every call to /mcp needs an access token, so sign in once for this file.
const { token } = await connect();

/** Sends one JSON-RPC request to /mcp and returns its result. */
async function send<T>(method: string, params: object): Promise<T> {
	const response = await exports.default.fetch("http://localhost/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			// Real clients always send Host. Without it, the handler answers 403.
			Host: "localhost",
			Authorization: `Bearer ${token}`,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	expect(response.status).toBe(200);

	// The handler replies with a server-sent event: the JSON follows "data: ".
	const body = await response.text();
	const data = body.split("\n").find((line) => line.startsWith("data: "));
	const message = JSON.parse(data?.slice("data: ".length) ?? body) as { result: T };
	return message.result;
}

it("offers the access, sales, order and company tools, with remove_member the only destructive one", async () => {
	const { tools } = await send<{
		tools: { name: string; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }[];
	}>("tools/list", {});

	expect(tools.map(({ name, annotations: a }) => [name, a.readOnlyHint, a.destructiveHint])).toEqual([
		["get_my_access", true, false],
		["list_company_members", true, false],
		["describe_schema", true, false],
		["answer_business_question", true, false],
		["compare_designs", true, false],
		["list_orders", true, false],
		["get_sales_summary", true, false],
		["create_order", false, false],
		["list_my_companies", true, false],
		["get_company_settings", true, false],
		["update_company_settings", false, false],
		["invite_member", false, false],
		["remove_member", false, true],
	]);
});
