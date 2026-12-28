import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { BASE, type Connection, connect, connectAs } from "./connect.ts";

interface Reply<T> {
	result?: { isError?: boolean; content?: { text: string }[]; structuredContent?: T; contents?: { text: string }[] };
	error?: { message: string };
}

/** Sends one JSON-RPC request to /mcp as the given connection. */
async function send<T>(as: Connection, method: string, params: object): Promise<Reply<T>> {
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
	expect(response.status).toBe(200);
	const body = await response.text();
	const data = body.split("\n").find((line) => line.startsWith("data: "));
	return JSON.parse(data?.slice("data: ".length) ?? body) as Reply<T>;
}

const tool = <T>(as: Connection, name: string, args: object = {}) =>
	send<T>(as, "tools/call", { name, arguments: args });

/** Adds an existing user to a company, as an owner would by inviting them. */
async function addMember(orgId: string, userId: string, role: "member" | "admin") {
	await env.AUTH_DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
		.bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
		.run();
}

/** Alice owns a company; Bob is a member of it. Carol is in another company. */
async function setUp() {
	const alice = await connect();
	const bobSelf = await connect();
	await addMember(alice.orgId, bobSelf.userId, "member");
	const bob = await connectAs(bobSelf.userId, bobSelf.cookie, undefined, alice.orgId);
	const carol = await connect();
	return { alice, bob, carol };
}

it("refuses list_company_members to a member, with a clear 403-style error", async () => {
	const { bob } = await setUp();
	const reply = await tool(bob, "list_company_members");
	expect(reply.result?.isError).toBe(true);
	expect(reply.result?.content?.[0]?.text).toMatch(/^Forbidden \(403\).*only for company owners and admins.*member/);
	expect(reply.result?.structuredContent).toBeUndefined();
});

it("lists only the admin's own company's members", async () => {
	const { alice, bob, carol } = await setUp();
	const reply = await tool<{ members: { userId: string; role: string }[]; total: number }>(alice, "list_company_members");
	expect(reply.result?.isError).toBeFalsy();
	expect(reply.result?.structuredContent?.members.map((m) => [m.userId, m.role])).toEqual([
		[alice.userId, "owner"],
		[bob.userId, "member"],
	]);
	expect(reply.result?.structuredContent?.members.map((m) => m.userId)).not.toContain(carol.userId);
});

it("gives list_company_members to a member promoted to admin, on their next call", async () => {
	const { alice, bob } = await setUp();
	await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?')
		.bind("admin", bob.userId, alice.orgId)
		.run();
	const reply = await tool<{ total: number }>(bob, "list_company_members");
	expect(reply.result?.structuredContent?.total).toBe(2);
});
