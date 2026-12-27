import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { auth, MCP_RESOURCE, NOTES_SCOPE } from "./auth.ts";
import { callerFrom, resolveCaller, toAuthInfo } from "./caller.ts";
import { consentPage, selectCompanyPage, signInPage } from "./pages.ts";
import { createServer } from "./server.ts";

// Created once, when the Worker starts. This is safe to share because it holds
// only the factory function, never anything about a request.
//
// The factory runs for every request. `ctx.authInfo` is what the protected
// route below passes in, so each server is built for exactly one caller.
//
// The server for one request can't reach the open subscriptions/listen streams,
// but the handler can, so each server gets a hook that asks the handler to
// tell those streams the list of notes changed. The hook runs only during a
// request, long after `handler` has been assigned.
const handler = createMcpHandler(
	(ctx) =>
		createServer({
			caller: callerFrom(ctx.authInfo),
			onNotesChanged: () => handler.notify.resourcesChanged(),
		}),
	{ route: "/mcp" },
);

/** Where MCP clients read how to get a token for this server (RFC 9728). */
const RESOURCE_METADATA = new URL("/.well-known/oauth-protected-resource/mcp", MCP_RESOURCE).href;

/** A JSON-RPC error with the HTTP status a client acts on. */
function refuse(status: 401 | 403, message: string, challenge?: string): Response {
	return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }), {
		status,
		headers: { "content-type": "application/json", ...(challenge && { "www-authenticate": challenge }) },
	});
}

/**
 * /mcp needs a valid access token. requireMcpAuth checks its signature against
 * our keys, its issuer, its expiry, and that its audience is this MCP server,
 * so a token made for another server is refused. It also requires the "notes"
 * scope. Without a usable token it answers 401 with a WWW-Authenticate header
 * naming RESOURCE_METADATA, which is how Claude and ChatGPT find the sign-in
 * server and start the sign-in.
 */
const protectedMcp = requireMcpAuth(
	auth,
	async (request, claims) => {
		const result = await resolveCaller(claims);
		if (!result.ok && result.reason === "invalid_token") {
			// A token we signed but without a user, company or client. Ask the
			// client to sign in again rather than guess.
			return refuse(
				401,
				"This token doesn't say which user and company it is for. Reconnect the app.",
				`Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA}"`,
			);
		}
		if (!result.ok) {
			// The token is fine, but the user has left the company (or was
			// removed) since connecting. Signing in again won't help unless they
			// choose a company they belong to, so this is 403, not 401.
			return refuse(
				403,
				"You are no longer a member of the company this app was connected to. Reconnect the app and choose a company you belong to.",
			);
		}

		const expiresAt = typeof claims.exp === "number" ? claims.exp : undefined;
		const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
		return handler.fetch(request, { authInfo: toAuthInfo(token, result.caller, expiresAt) });
	},
	{ resource: MCP_RESOURCE, requiredScopes: [NOTES_SCOPE] },
);

export default {
	async fetch(request, env, ctx) {
		const { pathname } = new URL(request.url);

		// Better Auth: sign-in and OAuth endpoints, and the discovery documents
		// MCP clients read first (/.well-known/oauth-protected-resource/mcp and
		// /.well-known/oauth-authorization-server/api/auth).
		if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
			return auth.handler(request);
		}

		// The pages a user sees while connecting an app.
		if (request.method === "GET") {
			if (pathname === "/sign-in") return signInPage();
			if (pathname === "/select-company") return selectCompanyPage(request);
			if (pathname === "/consent") return consentPage(request);
		}

		// A browser-based client asks permission (CORS) before sending its
		// token, and that question carries no token. The handler answers it.
		if (pathname === "/mcp" && request.method === "OPTIONS") return handler(request, env, ctx);

		// The MCP server, for callers with a valid token only.
		if (pathname === "/mcp") return protectedMcp(request);

		return new Response("Not Found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;
