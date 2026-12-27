import { createHash } from "node:crypto";
import { exports } from "cloudflare:workers";

// Gets a real access token the way Claude or ChatGPT does, through the
// Worker's own OAuth endpoints: sign up, register a client, authorize, choose
// a company, consent, exchange the code. No shortcut or test-only door in the
// Worker, so the tests prove the same path a real client takes.

export const BASE = "http://localhost";
const REDIRECT_URI = "http://127.0.0.1:9999/callback";
const json = { "content-type": "application/json", accept: "application/json", origin: BASE };

export interface Connection {
	/** The access token to send as "Authorization: Bearer <token>". */
	token: string;
	userId: string;
	/** The company chosen while connecting: the user's personal company. */
	orgId: string;
	/** The user's session cookie, for calling Better Auth's own endpoints as them. */
	cookie: string;
}

async function call(path: string, init: RequestInit = {}): Promise<Response> {
	return exports.default.fetch(`${BASE}${path}`, init);
}

async function readJson<T>(response: Response, what: string): Promise<T> {
	if (!response.ok) throw new Error(`${what} failed: ${response.status} ${await response.text()}`);
	return (await response.json()) as T;
}

/** Signs up a new user (with a personal company) and connects a test client as them. */
export async function connect(email = `user-${crypto.randomUUID()}@example.test`, scope = "openid offline_access notes"): Promise<Connection> {
	const signUp = await call("/api/auth/sign-up/email", {
		method: "POST",
		headers: json,
		body: JSON.stringify({ name: "Test User", email, password: "test-password-123" }),
	});
	const { user } = await readJson<{ user: { id: string } }>(signUp, "Sign-up");
	const cookie = (signUp.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
	return connectAs(user.id, cookie, scope);
}

/** Connects a new test client as an existing user, choosing `orgId` (default: their first company). */
export async function connectAs(userId: string, cookie: string, scope = "openid offline_access notes", orgId?: string): Promise<Connection> {
	const headers = { ...json, cookie };

	const client = await readJson<{ client_id: string }>(
		await call("/api/auth/oauth2/register", {
			method: "POST",
			headers: json,
			body: JSON.stringify({
				client_name: "Test client",
				redirect_uris: [REDIRECT_URI],
				token_endpoint_auth_method: "none",
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
			}),
		}),
		"Client registration",
	);

	const verifier = `${crypto.randomUUID()}${crypto.randomUUID()}`;
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	const query = new URLSearchParams({
		response_type: "code",
		client_id: client.client_id,
		redirect_uri: REDIRECT_URI,
		scope,
		state: "test",
		code_challenge: challenge,
		code_challenge_method: "S256",
		resource: `${BASE}/mcp`,
	});

	// Authorize: signed in already, so Better Auth sends us to choose a company.
	let next = await readJson<{ url: string }>(await call(`/api/auth/oauth2/authorize?${query}`, { headers }), "Authorize");
	const chosen =
		orgId ??
		(await readJson<{ id: string }[]>(await call("/api/auth/organization/list", { headers }), "Company list"))[0]?.id;
	if (!chosen) throw new Error("The user has no company.");
	await readJson(
		await call("/api/auth/organization/set-active", { method: "POST", headers, body: JSON.stringify({ organizationId: chosen }) }),
		"Choosing a company",
	);
	next = await readJson(
		await call("/api/auth/oauth2/continue", {
			method: "POST",
			headers,
			body: JSON.stringify({ postLogin: true, oauth_query: new URL(next.url, BASE).search.slice(1) }),
		}),
		"Continue",
	);

	// Consent, unless this user already approved this client for this company.
	if (!next.url.startsWith(REDIRECT_URI)) {
		next = await readJson(
			await call("/api/auth/oauth2/consent", {
				method: "POST",
				headers,
				body: JSON.stringify({ accept: true, oauth_query: new URL(next.url, BASE).search.slice(1) }),
			}),
			"Consent",
		);
	}

	const code = new URL(next.url).searchParams.get("code");
	if (!code) throw new Error(`No code in ${next.url}`);
	const tokens = await readJson<{ access_token: string }>(
		await call("/api/auth/oauth2/token", {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code,
				redirect_uri: REDIRECT_URI,
				client_id: client.client_id,
				code_verifier: verifier,
				resource: `${BASE}/mcp`,
			}),
		}),
		"Token exchange",
	);

	return { token: tokens.access_token, userId, orgId: chosen, cookie };
}
