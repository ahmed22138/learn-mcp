import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";

// The tests call the Worker at http://localhost, which is BETTER_AUTH_URL in
// vitest.config.ts. Better Auth only accepts form posts from that origin.
const BASE = "http://localhost";
const json = { "content-type": "application/json", origin: BASE };

async function signUp(email: string, name = "Test User") {
	const response = await exports.default.fetch(`${BASE}/api/auth/sign-up/email`, {
		method: "POST",
		headers: json,
		body: JSON.stringify({ name, email, password: "test-password-123" }),
	});
	expect(response.status).toBe(200);
	// The session cookie, for the next request.
	const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
	return { cookie, user: ((await response.json()) as { user: { id: string } }).user };
}

it("advertises the MCP server as an OAuth-protected resource", async () => {
	const response = await exports.default.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`);
	expect(response.status).toBe(200);
	const metadata = (await response.json()) as Record<string, unknown>;
	expect(metadata.resource).toBe(`${BASE}/mcp`);
	expect(metadata.authorization_servers).toEqual([`${BASE}/api/auth`]);
	expect(metadata.scopes_supported).toEqual(["sales"]);
});

it("advertises CIMD first, with registration only as the fallback", async () => {
	// RFC 8414: an issuer with a path has its metadata under that path.
	const response = await exports.default.fetch(`${BASE}/.well-known/oauth-authorization-server/api/auth`);
	expect(response.status).toBe(200);
	const metadata = (await response.json()) as Record<string, unknown>;
	expect(metadata.issuer).toBe(`${BASE}/api/auth`);
	expect(metadata.client_id_metadata_document_supported).toBe(true);
	expect(metadata.registration_endpoint).toBe(`${BASE}/api/auth/oauth2/register`);
	expect(metadata.code_challenge_methods_supported).toContain("S256");
});

it("gives every new user a personal company, with them as its owner", async () => {
	const { cookie, user } = await signUp("owner@example.test", "Ayesha");

	const list = await exports.default.fetch(`${BASE}/api/auth/organization/list`, { headers: { cookie } });
	const companies = (await list.json()) as { id: string; name: string }[];
	expect(companies).toHaveLength(1);
	expect(companies[0]?.name).toBe("Ayesha's company");

	const full = await exports.default.fetch(
		`${BASE}/api/auth/organization/get-full-organization?organizationId=${companies[0]?.id}`,
		{ headers: { cookie } },
	);
	const company = (await full.json()) as { members: { userId: string; role: string }[] };
	expect(company.members).toEqual([expect.objectContaining({ userId: user.id, role: "owner" })]);
});

it("keeps one user's company out of another user's list", async () => {
	await signUp("first@example.test", "First");
	const { cookie } = await signUp("second@example.test", "Second");

	const list = await exports.default.fetch(`${BASE}/api/auth/organization/list`, { headers: { cookie } });
	const companies = (await list.json()) as { name: string }[];
	expect(companies.map((company) => company.name)).toEqual(["Second's company"]);
});

it("serves the sign-in page without letting other sites frame it", async () => {
	const response = await exports.default.fetch(`${BASE}/sign-in`);
	expect(response.status).toBe(200);
	expect(response.headers.get("x-frame-options")).toBe("DENY");
	expect(response.headers.get("cache-control")).toBe("no-store");
});
