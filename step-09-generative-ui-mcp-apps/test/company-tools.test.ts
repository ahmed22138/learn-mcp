import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { BASE, type Connection, connect, connectAs } from "./connect.ts";
import { asOwner, callTool } from "./two-companies.ts";

// The company tools (instruction 5): settings in Neon with a KV cache,
// invitations and removals through Better Auth's adapter, and the accept page.
// Every check acts through real tokens and real pages, as a client would.

async function addMember(orgId: string, userId: string, role: "member" | "admin") {
	await env.AUTH_DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
		.bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
		.run();
}

/** Alice owns a company; Bob joins it with `role` and connects to it. */
async function aliceAndBob(role: "member" | "admin") {
	const alice = await connect();
	const bobEmail = `bob-${crypto.randomUUID()}@example.test`;
	const bobSelf = await connect(bobEmail);
	await addMember(alice.orgId, bobSelf.userId, role);
	const bob = await connectAs(bobSelf.userId, bobSelf.cookie, undefined, alice.orgId);
	return { alice, bob, bobEmail };
}

const page = (path: string, cookie?: string) => exports.default.fetch(`${BASE}${path}`, { headers: cookie ? { cookie } : {} });

/** Accepts an invitation as a signed-in user, through Better Auth's own endpoint, as the page's button does. */
const accept = (cookie: string, invitationId: string) =>
	exports.default.fetch(`${BASE}/api/auth/organization/accept-invitation`, {
		method: "POST",
		headers: { "content-type": "application/json", origin: BASE, cookie },
		body: JSON.stringify({ invitationId }),
	});

const markVerified = (userId: string) => env.AUTH_DB.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?').bind(userId).run();

// Settings ----------------------------------------------------------------------

it("gives every member the settings, defaults first", async () => {
	const { bob } = await aliceAndBob("member");
	expect((await callTool(bob, "get_company_settings", {})).structuredContent).toEqual({
		currency: "PKR",
		fiscalYearStartMonth: 7,
		salesThreshold: null,
	});
});

it("lets an admin change some settings, keeps the rest, and clears the cache so the next read is fresh", async () => {
	const alice = await connect();
	await callTool(alice, "get_company_settings", {});
	const key = `org:${alice.orgId}:settings`;
	expect(await env.SETTINGS_CACHE.get(key, "json")).toMatchObject({ currency: "PKR" });

	const saved = await callTool(alice, "update_company_settings", { currency: "USD", salesThreshold: 1500000 });
	expect(saved.isError).toBeFalsy();
	expect(saved.structuredContent).toEqual({ currency: "USD", fiscalYearStartMonth: 7, salesThreshold: 1500000 });
	expect(await env.SETTINGS_CACHE.get(key)).toBeNull();

	expect((await callTool(alice, "get_company_settings", {})).structuredContent).toMatchObject({ currency: "USD", salesThreshold: 1500000 });
	expect(await env.SETTINGS_CACHE.get(key, "json")).toMatchObject({ currency: "USD" });

	// Stored in Neon, under the company, by the person who changed it.
	const [row] = await asOwner<{ currency: string; updated_by: string }>(
		"SELECT currency, updated_by FROM company_settings WHERE org_id = $1",
		[alice.orgId],
		alice.orgId,
	);
	expect(row).toEqual({ currency: "USD", updated_by: alice.userId });

	// Clearing the target works too.
	expect((await callTool(alice, "update_company_settings", { salesThreshold: null })).structuredContent?.salesThreshold).toBeNull();
});

it("keeps one company's settings and cache entry out of another's", async () => {
	const alice = await connect();
	const carol = await connect();
	await callTool(carol, "update_company_settings", { currency: "AED", fiscalYearStartMonth: 1 });
	expect((await callTool(alice, "get_company_settings", {})).structuredContent?.currency).toBe("PKR");
	expect((await callTool(carol, "get_company_settings", {})).structuredContent?.currency).toBe("AED");
	const keys = (await env.SETTINGS_CACHE.list({ prefix: `org:${alice.orgId}:` })).keys.map((k) => k.name);
	expect(keys).toEqual([`org:${alice.orgId}:settings`]);
});

it("ignores a damaged cache entry and reads Neon instead", async () => {
	const alice = await connect();
	await env.SETTINGS_CACHE.put(`org:${alice.orgId}:settings`, JSON.stringify({ currency: "XXX" }));
	expect((await callTool(alice, "get_company_settings", {})).structuredContent?.currency).toBe("PKR");
});

it("refuses an empty or out-of-range change", async () => {
	const alice = await connect();
	expect((await callTool(alice, "update_company_settings", {})).isError).toBe(true);
	expect((await callTool(alice, "update_company_settings", { fiscalYearStartMonth: 13 })).isError).toBe(true);
	expect((await callTool(alice, "update_company_settings", { currency: "BTC" })).isError).toBe(true);
});

// 403s for members -------------------------------------------------------------

it("refuses every admin-only company tool to a member, with a 403-style error and no change", async () => {
	const { alice, bob } = await aliceAndBob("member");
	for (const [tool, args] of [
		["update_company_settings", { currency: "USD" }],
		["invite_member", { email: "someone@example.test" }],
		["remove_member", { email: "someone@example.test" }],
	] as const) {
		const result = await callTool(bob, tool, args);
		expect(result.isError, tool).toBe(true);
		expect(result.content[0]?.text, tool).toMatch(/^Forbidden \(403\): .* your role in this company is member/);
	}
	expect((await callTool(alice, "get_company_settings", {})).structuredContent?.currency).toBe("PKR");
	const invitations = await env.AUTH_DB.prepare('SELECT count(*) AS n FROM "invitation" WHERE "organizationId" = ?').bind(alice.orgId).first<{ n: number }>();
	expect(invitations?.n).toBe(0);
});

// Companies --------------------------------------------------------------------

it("lists the user's own companies, marks this connection's, and says to reconnect to switch", async () => {
	const { alice, bob } = await aliceAndBob("member");
	const result = await callTool(bob, "list_my_companies", {});
	const companies = result.structuredContent?.companies as { companyId: string; role: string; current: boolean }[];
	expect(companies).toHaveLength(2);
	expect(companies.find((c) => c.current)).toMatchObject({ companyId: alice.orgId, role: "member" });
	expect(result.content[0]?.text).toMatch(/reconnect the app/);
	// Alice sees only her own company, not Bob's personal one.
	expect((await callTool(alice, "list_my_companies", {})).structuredContent?.companies).toHaveLength(1);
});

// Invitations ------------------------------------------------------------------

it("invites by email, and only the signed-in owner of that verified address can accept", async () => {
	const alice = await connect();
	const email = `dana-${crypto.randomUUID()}@example.test`;

	const invited = await callTool(alice, "invite_member", { email: email.toUpperCase(), role: "admin" });
	expect(invited.isError).toBeFalsy();
	const { invitationId, acceptUrl } = invited.structuredContent as { invitationId: string; acceptUrl: string };
	expect(acceptUrl).toBe(`${BASE}/accept-invitation?id=${invitationId}`);
	expect(invited.content[0]?.text).toMatch(/sends no email/);

	// Inviting again renews the same invitation, never a second one.
	const again = await callTool(alice, "invite_member", { email, role: "member" });
	expect(again.structuredContent?.invitationId).toBe(invitationId);

	// Someone else, signed in, can't accept it, and isn't told which company it is for.
	const mallory = await connect();
	await markVerified(mallory.userId);
	expect((await accept(mallory.cookie, invitationId)).status).toBe(403);
	const wrongPage = await page(`/accept-invitation?id=${invitationId}`, mallory.cookie);
	expect(wrongPage.status).toBe(403);
	expect(await wrongPage.text()).not.toContain("company");

	// Dana signs up with the invited address. Unverified, she can't accept yet.
	const dana = await connect(email);
	expect((await accept(dana.cookie, invitationId)).status).toBe(403);
	expect(await (await page(`/accept-invitation?id=${invitationId}`, dana.cookie)).text()).toContain("isn't verified");

	// Verified, she can, and joins with the role of the latest invitation.
	await markVerified(dana.userId);
	expect(await (await page(`/accept-invitation?id=${invitationId}`, dana.cookie)).text()).toContain("Join ");
	expect((await accept(dana.cookie, invitationId)).status).toBe(200);
	const joined = await connectAs(dana.userId, dana.cookie, undefined, alice.orgId);
	expect((await callTool(joined, "get_my_access", {})).structuredContent).toMatchObject({ companyId: alice.orgId, role: "member" });

	// Used once: the link is dead now.
	expect((await accept(dana.cookie, invitationId)).status).toBe(400);
	expect((await page(`/accept-invitation?id=${invitationId}`, dana.cookie)).status).toBe(404);

	// And she is already a member, so a new invitation is refused.
	expect((await callTool(alice, "invite_member", { email })).isError).toBe(true);
});

it("asks a signed-out visitor to sign in before showing anything about the invitation", async () => {
	const alice = await connect();
	const { structuredContent } = await callTool(alice, "invite_member", { email: `erin-${crypto.randomUUID()}@example.test` });
	const signedOut = await (await page(`/accept-invitation?id=${structuredContent?.invitationId}`)).text();
	expect(signedOut).toContain("Sign in with the email address");
	expect(signedOut).not.toContain("Join ");
});

// Removal ----------------------------------------------------------------------

it("removes a member, who loses access on their next call and can't refresh back in", async () => {
	const { alice, bob, bobEmail } = await aliceAndBob("member");
	expect((await callTool(bob, "get_my_access", {})).structuredContent?.companyId).toBe(alice.orgId);

	const removed = await callTool(alice, "remove_member", { email: bobEmail.toUpperCase() });
	expect(removed.isError).toBeFalsy();
	expect(removed.structuredContent).toEqual({ removed: bobEmail, role: "member" });

	const next = await exports.default.fetch(`${BASE}/mcp`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${bob.token}` },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_my_access", arguments: {} } }),
	});
	expect(next.status).toBe(403);

	const left = await env.AUTH_DB.prepare(
		`SELECT (SELECT count(*) FROM "oauthRefreshToken" WHERE "userId" = ?1 AND "referenceId" = ?2) AS refresh,
		        (SELECT count(*) FROM "oauthConsent" WHERE "userId" = ?1 AND "referenceId" = ?2) AS consent`,
	)
		.bind(bob.userId, alice.orgId)
		.first<{ refresh: number; consent: number }>();
	expect(left).toEqual({ refresh: 0, consent: 0 });

	// Removing again finds nobody: the same words as for a stranger's address.
	const twice = await callTool(alice, "remove_member", { email: bobEmail });
	expect(twice.content[0]?.text).toBe(`No member of this company has the email ${bobEmail}. Check the address with list_company_members.`);
});

it("won't remove an owner or yourself, and only an owner removes an admin", async () => {
	const alice = await connect();
	const aliceEmail = (await env.AUTH_DB.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(alice.userId).first<{ email: string }>())
		?.email as string;
	const adminEmail = `ada-${crypto.randomUUID()}@example.test`;
	const adaSelf = await connect(adminEmail);
	await addMember(alice.orgId, adaSelf.userId, "admin");
	const ada: Connection = await connectAs(adaSelf.userId, adaSelf.cookie, undefined, alice.orgId);
	const otherAdminEmail = `abe-${crypto.randomUUID()}@example.test`;
	const abe = await connect(otherAdminEmail);
	await addMember(alice.orgId, abe.userId, "admin");

	expect((await callTool(ada, "remove_member", { email: aliceEmail })).content[0]?.text).toMatch(/owners can't be removed/);
	expect((await callTool(ada, "remove_member", { email: adminEmail })).content[0]?.text).toMatch(/can't remove yourself/);
	expect((await callTool(ada, "remove_member", { email: otherAdminEmail })).content[0]?.text).toMatch(/only an owner can remove an admin/);
	expect((await callTool(alice, "remove_member", { email: otherAdminEmail })).structuredContent).toEqual({ removed: otherAdminEmail, role: "admin" });
});

it("only ever looks in the caller's own company when removing", async () => {
	const alice = await connect();
	const carolEmail = `carol-${crypto.randomUUID()}@example.test`;
	const carol = await connect(carolEmail);
	const result = await callTool(alice, "remove_member", { email: carolEmail });
	expect(result.content[0]?.text).toBe(`No member of this company has the email ${carolEmail}. Check the address with list_company_members.`);
	// Carol is untouched in her own company.
	expect((await callTool(carol, "get_my_access", {})).structuredContent?.role).toBe("owner");
});
