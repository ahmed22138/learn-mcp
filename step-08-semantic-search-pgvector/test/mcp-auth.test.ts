import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { BASE, connect, connectAs } from "./connect.ts";

interface Access {
	userId: string;
	companyId: string;
	role: string;
	isAdmin: boolean;
	tier: string;
}

/** Calls a tool on /mcp, with the token if one is given. */
function callTool(name: string, token?: string): Promise<Response> {
	return exports.default.fetch(`${BASE}/mcp`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Host: "localhost",
			...(token && { Authorization: `Bearer ${token}` }),
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
	});
}

async function myAccess(token: string): Promise<Access> {
	const response = await callTool("get_my_access", token);
	expect(response.status).toBe(200);
	const body = await response.text();
	const data = body.split("\n").find((line) => line.startsWith("data: "));
	const message = JSON.parse(data?.slice("data: ".length) ?? body) as { result: { structuredContent: Access } };
	return message.result.structuredContent;
}

it("answers 401 without a token, and says where to sign in", async () => {
	const response = await callTool("get_my_access");
	expect(response.status).toBe(401);
	// The challenge names the protected resource metadata (RFC 9728): that is
	// how Claude and ChatGPT find the sign-in server.
	expect(response.headers.get("www-authenticate")).toContain(
		`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
	);
});

it("refuses a token that has been tampered with", async () => {
	const { token } = await connect();
	const [header, payload, signature] = token.split(".");
	const forged = `${header}.${payload}.${signature?.slice(0, -4)}AAAA`;
	expect((await callTool("get_my_access", forged)).status).toBe(401);
	expect((await callTool("get_my_access", "not-a-token")).status).toBe(401);
});

it("refuses a token without the sales scope", async () => {
	const { token } = await connect(undefined, "openid offline_access");
	const response = await callTool("get_my_access", token);
	expect(response.status).toBe(403);
	expect(response.headers.get("www-authenticate")).toContain("insufficient_scope");
});

it("gives tools the user, the company from the token, and the current role", async () => {
	const { token, userId, orgId } = await connect();
	expect(await myAccess(token)).toEqual({ userId, companyId: orgId, role: "owner", isAdmin: true, tier: "shared" });
});

it("takes the company from the token only: no tool accepts a user or company ID", async () => {
	const { token } = await connect();
	const response = await exports.default.fetch(`${BASE}/mcp`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Host: "localhost",
			Authorization: `Bearer ${token}`,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
	});
	const body = await response.text();
	const data = body.split("\n").find((line) => line.startsWith("data: "));
	const { result } = JSON.parse(data?.slice("data: ".length) ?? body) as {
		result: { tools: { inputSchema: { properties?: Record<string, unknown> } }[] };
	};
	const inputs = result.tools.flatMap((tool) => Object.keys(tool.inputSchema.properties ?? {}));
	expect(inputs.filter((name) => /user|org|company|tenant/i.test(name))).toEqual([]);
});

it("sees a demotion on the very next call, with the same token", async () => {
	const { token, userId, orgId } = await connect();
	await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?')
		.bind("member", userId, orgId)
		.run();
	expect(await myAccess(token)).toMatchObject({ role: "member", isAdmin: false });
});

it("refuses a user removed from the company, even with an unexpired token", async () => {
	const { token, userId, orgId } = await connect();
	await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(userId, orgId).run();
	const response = await callTool("get_my_access", token);
	expect(response.status).toBe(403);
	expect(await response.text()).toContain("no longer a member");
});

it("uses the company chosen when connecting, not the user's other companies", async () => {
	const first = await connect();
	// The same user creates a second company, then connects a new app to it.
	const created = await exports.default.fetch(`${BASE}/api/auth/organization/create`, {
		method: "POST",
		headers: { "content-type": "application/json", origin: BASE, cookie: first.cookie },
		body: JSON.stringify({ name: "Second company", slug: `second-${crypto.randomUUID()}` }),
	});
	const second = (await created.json()) as { id: string };
	const other = await connectAs(first.userId, first.cookie, undefined, second.id);

	expect((await myAccess(other.token)).companyId).toBe(second.id);
	// The first connection still works in the first company.
	expect((await myAccess(first.token)).companyId).toBe(first.orgId);
});
