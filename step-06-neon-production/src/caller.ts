import type { AuthInfo } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
/** The verified access token's claims, as requireMcpAuth hands them over. */
type Claims = Record<string, unknown>;

// Who is calling: the one place that turns a verified access token into a
// user, a company and a role. Tools get the result; they never read the token,
// and no tool takes a user or company ID as input.

export const ROLES = ["member", "admin", "owner"] as const;
export type Role = (typeof ROLES)[number];

export interface Caller {
	/** The signed-in user, from the token's `sub` claim. */
	userId: string;
	/** The company chosen when the app connected, from the token's `org_id` claim. */
	orgId: string;
	/** The user's role in that company right now, read from D1 on this request. */
	role: Role;
	/** The app (OAuth client) the user connected. */
	clientId: string;
	/** What the user allowed the app to do. */
	scopes: string[];
}

/** Owners and admins can use admin-only tools; members can't. */
export const isAdmin = (caller: Caller): boolean => caller.role === "owner" || caller.role === "admin";

export type CallerResult = { ok: true; caller: Caller } | { ok: false; reason: "invalid_token" | "not_a_member" };

/**
 * Builds the caller from a token that requireMcpAuth has already verified
 * (signature, issuer, audience, expiry), then looks up the role.
 *
 * The role is read from the membership table on every request, not taken from
 * the token: a token lives for an hour, and a user who is removed or demoted
 * must lose that access on their next call, not when the token expires.
 */
export async function resolveCaller(claims: Claims): Promise<CallerResult> {
	const userId = claims.sub;
	const orgId = claims.org_id;
	const clientId = claims.azp ?? claims.client_id;
	if (typeof userId !== "string" || typeof orgId !== "string" || typeof clientId !== "string") {
		return { ok: false, reason: "invalid_token" };
	}

	const row = await env.AUTH_DB.prepare(
		'SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ? LIMIT 1',
	)
		.bind(userId, orgId)
		.first<{ role: string }>();
	if (!row) return { ok: false, reason: "not_a_member" };

	const scopes = typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [];
	return { ok: true, caller: { userId, orgId, role: highestRole(row.role), clientId, scopes } };
}

/**
 * Better Auth can store several roles as "admin,member". Use the strongest one
 * we know. An unknown role counts as member, the least access.
 */
function highestRole(stored: string): Role {
	const roles = stored.split(",").map((role) => role.trim());
	for (const role of [...ROLES].reverse()) if (roles.includes(role)) return role;
	return "member";
}

/** Carries the caller from the Worker to the MCP server through the SDK's AuthInfo. */
export function toAuthInfo(token: string, caller: Caller, expiresAt: number | undefined): AuthInfo {
	return {
		token,
		clientId: caller.clientId,
		scopes: caller.scopes,
		...(expiresAt !== undefined && { expiresAt }),
		extra: { caller },
	};
}

/**
 * The caller for one MCP request. Throws if there is none, which can only
 * happen if /mcp is reached without going through requireMcpAuth: failing
 * loudly is safer than running a tool for nobody.
 */
export function callerFrom(authInfo: AuthInfo | undefined): Caller {
	const caller = authInfo?.extra?.caller as Caller | undefined;
	if (!caller) throw new Error("No verified caller: /mcp must be wrapped in requireMcpAuth.");
	return caller;
}
