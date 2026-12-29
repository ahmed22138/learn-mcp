import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { addMemberIfAbsent } from "../src/auth.ts";
import { BASE, connect } from "./connect.ts";

// Per-company single sign-on (instruction 5, optional). A real identity
// provider can't run inside the Workers test runtime, so these tests cover
// everything on our side of it: who may link a provider to a company, that an
// unverified domain signs nobody in, that a verified one sends staff to their
// company's provider, and the rule that adds a new SSO user as a member. The
// full round trip is tried by hand with a test identity provider (NOTES.md).

const json = { "content-type": "application/json", origin: BASE };

/** Registers an OIDC provider as the signed-in user, without network discovery. */
function register(cookie: string, body: Record<string, unknown>) {
	return exports.default.fetch(`${BASE}/api/auth/sso/register`, {
		method: "POST",
		headers: { ...json, cookie },
		body: JSON.stringify({
			issuer: "https://idp.example.test",
			oidcConfig: {
				clientId: "stockroom-test",
				clientSecret: "not-a-real-secret",
				skipDiscovery: true,
				authorizationEndpoint: "https://idp.example.test/authorize",
				tokenEndpoint: "https://idp.example.test/token",
				jwksEndpoint: "https://idp.example.test/jwks",
				mapping: {},
			},
			...body,
		}),
	});
}

const signInSso = (email: string) =>
	exports.default.fetch(`${BASE}/api/auth/sign-in/sso`, {
		method: "POST",
		headers: json,
		body: JSON.stringify({ email, callbackURL: "/sign-in" }),
	});

const unique = () => crypto.randomUUID().slice(0, 8);

it("refuses a provider that names no company", async () => {
	const owner = await connect();
	const response = await register(owner.cookie, { providerId: `p-${unique()}`, domain: `${unique()}.example.test` });
	expect(response.status).toBe(400);
	expect(await response.text()).toContain("Choose the company");
});

it("lets only an owner or admin of the company link a provider to it", async () => {
	const owner = await connect();
	const member = await connect();
	await env.AUTH_DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
		.bind(crypto.randomUUID(), owner.orgId, member.userId, "member", new Date().toISOString())
		.run();
	const stranger = await connect();

	const domain = `${unique()}.example.test`;
	expect((await register(member.cookie, { providerId: `p-${unique()}`, domain, organizationId: owner.orgId })).status).toBe(403);
	expect((await register(stranger.cookie, { providerId: `p-${unique()}`, domain, organizationId: owner.orgId })).status).toBe(400);
	const providerId = `p-${unique()}`;
	expect((await register(owner.cookie, { providerId, domain, organizationId: owner.orgId })).status).toBe(200);

	const row = await env.AUTH_DB.prepare('SELECT "organizationId", "domainVerified" FROM "ssoProvider" WHERE "providerId" = ?')
		.bind(providerId)
		.first<{ organizationId: string; domainVerified: number | null }>();
	expect(row?.organizationId).toBe(owner.orgId);
	expect(row?.domainVerified).toBeFalsy();
});

it("signs nobody in through a provider until the company proves it owns the domain, then sends staff to it", async () => {
	const owner = await connect();
	const providerId = `p-${unique()}`;
	const domain = `${unique()}.example.test`;
	expect((await register(owner.cookie, { providerId, domain, organizationId: owner.orgId })).status).toBe(200);

	expect((await signInSso(`staff@${domain}`)).status).toBe(401);

	// What a passing DNS check (or the operator, after checking by hand) records.
	await env.AUTH_DB.prepare('UPDATE "ssoProvider" SET "domainVerified" = 1 WHERE "providerId" = ?').bind(providerId).run();
	const response = await signInSso(`staff@${domain}`);
	expect(response.status).toBe(200);
	const { url } = (await response.json()) as { url: string };
	const next = new URL(url);
	expect(next.origin + next.pathname).toBe("https://idp.example.test/authorize");
	expect(next.searchParams.get("client_id")).toBe("stockroom-test");
	expect(next.searchParams.get("redirect_uri")).toBe(`${BASE}/api/auth/sso/callback/${providerId}`);
});

it("adds a new SSO user to the provider's company as a member, once, and never changes an existing role", async () => {
	const owner = await connect();
	const staff = await connect();
	const roleOf = async (userId: string) =>
		(
			await env.AUTH_DB.prepare('SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
				.bind(userId, owner.orgId)
				.all<{ role: string }>()
		).results.map((r) => r.role);

	await addMemberIfAbsent(staff.userId, owner.orgId, "member");
	await addMemberIfAbsent(staff.userId, owner.orgId, "member");
	expect(await roleOf(staff.userId)).toEqual(["member"]);

	// The owner is already in the company: the rule leaves them as they are.
	await addMemberIfAbsent(owner.userId, owner.orgId, "member");
	expect(await roleOf(owner.userId)).toEqual(["owner"]);
});

it("shows the setup page only to owners and admins, and lists only their companies' providers", async () => {
	const owner = await connect();
	const outsider = await connect();
	const providerId = `p-${unique()}`;
	await register(owner.cookie, { providerId, domain: `${unique()}.example.test`, organizationId: owner.orgId });

	const signedOut = await exports.default.fetch(`${BASE}/company-sso`);
	expect(signedOut.status).toBe(401);

	const ownPage = await (await exports.default.fetch(`${BASE}/company-sso`, { headers: { cookie: owner.cookie } })).text();
	expect(ownPage).toContain(providerId);
	expect(ownPage).toContain("domain not verified yet");

	// The outsider owns their own personal company, so sees the form, but not the owner's provider.
	const otherPage = await (await exports.default.fetch(`${BASE}/company-sso`, { headers: { cookie: outsider.cookie } })).text();
	expect(otherPage).not.toContain(providerId);
});
