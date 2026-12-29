import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { BASE, type Connection, connect, connectAs } from "./connect.ts";

// Negative tests for the tenant context (instruction 3). Each one acts with a
// real token, the way Claude or ChatGPT would, and passes only if the server
// refuses. Membership decides which company a call may touch; the role
// decides what it may do there; and nothing the model sends can change either.

interface Reply {
	result?: { isError?: boolean; content?: { text: string }[]; structuredContent?: unknown; tools?: { name: string }[] };
	error?: { message: string };
}

/** Sends one JSON-RPC request to /mcp as `as`, and returns the HTTP status and the parsed reply. */
async function send(as: Connection, method: string, params: object): Promise<{ status: number; body: string; reply?: Reply }> {
	const response = await exports.default.fetch(`${BASE}/mcp`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Host: "localhost",
			Authorization: `Bearer ${as.token}`,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	const body = await response.text();
	if (response.status !== 200) return { status: response.status, body };
	const data = body.split("\n").find((line) => line.startsWith("data: "));
	return { status: 200, body, reply: JSON.parse(data?.slice("data: ".length) ?? body) as Reply };
}

const callTool = (as: Connection, name: string, args: object = {}) => send(as, "tools/call", { name, arguments: args });

async function addMember(orgId: string, userId: string, role: "member" | "admin") {
	await env.AUTH_DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
		.bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
		.run();
}

/** Alice owns a company and adds Bob to it with `role`; Bob connects an app to Alice's company. */
async function aliceAndBob(role: "member" | "admin") {
	const alice = await connect();
	const bobSelf = await connect();
	await addMember(alice.orgId, bobSelf.userId, role);
	const bob = await connectAs(bobSelf.userId, bobSelf.cookie, undefined, alice.orgId);
	return { alice, bob };
}

it("refuses a removed member's still-valid token on every tool, including the data tools", async () => {
	const { alice, bob } = await aliceAndBob("member");
	expect((await callTool(bob, "list_orders")).status).toBe(200);

	await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(bob.userId, alice.orgId).run();

	for (const tool of ["get_my_access", "list_orders", "get_sales_summary", "describe_schema"]) {
		const { status, body } = await callTool(bob, tool, tool === "get_sales_summary" ? { groupBy: "month" } : {});
		expect(status, tool).toBe(403);
		expect(body, tool).toContain("no longer a member");
	}
	// Bob can't even see which tools exist in Alice's company any more.
	expect((await send(bob, "tools/list", {})).status).toBe(403);
});

it("takes an admin tool away from a demoted admin on their next call, with the same token", async () => {
	const { alice, bob } = await aliceAndBob("admin");
	const before = await callTool(bob, "list_company_members");
	expect(before.reply?.result?.isError).toBeFalsy();

	await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?')
		.bind("member", bob.userId, alice.orgId)
		.run();

	const after = await callTool(bob, "list_company_members");
	expect(after.status).toBe(200);
	expect(after.reply?.result?.isError).toBe(true);
	expect(after.reply?.result?.content?.[0]?.text).toContain("Forbidden (403)");
	expect(after.reply?.result?.structuredContent).toBeUndefined();
});

it("refuses a tool argument that names another company or user, on every tool", async () => {
	const alice = await connect();
	const carol = await connect();
	const { reply } = await send(alice, "tools/list", {});
	const tools = reply?.result?.tools?.map((tool) => tool.name) ?? [];
	expect(tools.length).toBeGreaterThan(0);

	// Every spelling a model might try. None is in any tool's schema, and the
	// schemas are strict, so each call must be refused before the tool runs.
	const smuggled = { org_id: carol.orgId, orgId: carol.orgId, company_id: carol.orgId, user_id: carol.userId };
	for (const tool of tools) {
		const { status, body, reply: answer } = await callTool(alice, tool, smuggled);
		expect(status, tool).toBe(200);
		expect(answer?.error ?? answer?.result?.isError, tool).toBeTruthy();
		expect(answer?.result?.structuredContent, tool).toBeUndefined();
		// The refusal names no other company's ID back to the model.
		expect(body, tool).not.toContain(carol.orgId);
	}

	// And with only the company smuggled in, get_my_access still can't report Carol's company.
	const access = await callTool(alice, "get_my_access", { org_id: carol.orgId });
	expect(JSON.stringify(access.reply)).not.toContain(carol.orgId);
});

it("still answers for the company chosen when connecting after a refused call", async () => {
	const alice = await connect();
	const carol = await connect();
	await callTool(alice, "get_my_access", { org_id: carol.orgId });
	const { reply } = await callTool(alice, "get_my_access");
	expect(reply?.result?.structuredContent).toMatchObject({ companyId: alice.orgId, userId: alice.userId });
});
