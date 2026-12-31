import type { AuthInfo } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { lookupTenantDatabase } from "./db.ts";

// The tenant module: the one place that turns a verified access token into a
// tenant context (company, user, role, tier), once per request. Every tool,
// resource and prompt handler gets that context; none reads the token, and no
// tool takes a company or user ID as input (TENANCY.md).
//
// Membership decides which company's data a call may touch. The role decides
// what the call may do there. Both are read from the database on every
// request, not taken from the token, so a removed member or a demoted admin
// loses access on their next call instead of when the token runs out (book
// lesson 18.14).

/** Not a business table; just the vocabulary for roles Better Auth stores. */
export const ROLES = ["member", "admin", "owner"] as const;
export type Role = (typeof ROLES)[number];

/**
 * Where a company's business data lives: the shared database with row-level
 * security, or its own dedicated Neon database (TENANCY.md, "Decision").
 */
export const TIERS = ["shared", "dedicated"] as const;
export type Tier = (typeof TIERS)[number];

/** Everything a handler may know about who is calling, for one request. */
export interface TenantContext {
	/** The company chosen when the app connected, from the token's `org_id` claim. */
	readonly orgId: string;
	/** The signed-in user, from the token's `sub` claim. */
	readonly userId: string;
	/** The user's role in that company right now, read from D1 on this request. */
	readonly role: Role;
	/** Which kind of database the company's data is in. Only the tenant router acts on it. */
	readonly tier: Tier;
	/** The Hyperdrive binding for that database. Only the tenant router (db.ts) reads it. */
	readonly database: string;
	/** A new ID for this request, so logs and background work can be traced to it. */
	readonly requestId: string;
	/** The app (OAuth client) the user connected. */
	readonly clientId: string;
	/** What the user allowed the app to do. */
	readonly scopes: readonly string[];
}

/** Owners and admins can use admin-only tools; members can't. */
export const isAdmin = (tenant: TenantContext): boolean => tenant.role === "owner" || tenant.role === "admin";

/** The verified access token's claims, as requireMcpAuth hands them over. */
type Claims = Record<string, unknown>;

export type TenantResult = { ok: true; tenant: TenantContext } | { ok: false; reason: "invalid_token" | "not_a_member" };

/**
 * The same characters the database allows in org_id (db/migrations/0004), so
 * an ID that could never own a row never gets a context, and a key or object
 * name built from it can't contain a ":" that changes its meaning.
 */
const ID = /^[A-Za-z0-9_-]+$/;

/**
 * Builds the tenant context from a token that requireMcpAuth has already
 * verified (signature, issuer, audience, expiry). Call it once per request.
 */
export async function resolveTenant(claims: Claims): Promise<TenantResult> {
	const userId = claims.sub;
	const orgId = claims.org_id;
	const clientId = claims.azp ?? claims.client_id;
	if (typeof userId !== "string" || typeof orgId !== "string" || typeof clientId !== "string") {
		return { ok: false, reason: "invalid_token" };
	}
	if (!ID.test(orgId) || !ID.test(userId)) return { ok: false, reason: "invalid_token" };

	const row = await env.AUTH_DB.prepare(
		'SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ? LIMIT 1',
	)
		.bind(userId, orgId)
		.first<{ role: string }>();
	if (!row) return { ok: false, reason: "not_a_member" };

	const scopes = typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [];
	// Only after the membership check: a non-member learns nothing, not even
	// whether the company has its own database.
	const { tier, binding } = await lookupTenantDatabase(orgId);
	const tenant: TenantContext = Object.freeze({
		orgId,
		userId,
		role: highestRole(row.role),
		tier,
		database: binding,
		requestId: crypto.randomUUID(),
		clientId,
		scopes: Object.freeze(scopes),
	});
	return { ok: true, tenant };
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

/** Carries the tenant context from the Worker to the MCP server through the SDK's AuthInfo. */
export function toAuthInfo(token: string, tenant: TenantContext, expiresAt: number | undefined): AuthInfo {
	return {
		token,
		clientId: tenant.clientId,
		scopes: [...tenant.scopes],
		...(expiresAt !== undefined && { expiresAt }),
		extra: { tenant },
	};
}

/**
 * The tenant context for one MCP request. Throws if there is none, which can
 * only happen if /mcp is reached without going through requireMcpAuth:
 * failing loudly is safer than running a tool for nobody.
 */
export function tenantFrom(authInfo: AuthInfo | undefined): TenantContext {
	const tenant = authInfo?.extra?.tenant as TenantContext | undefined;
	if (!tenant) throw new Error("No verified tenant: /mcp must be wrapped in requireMcpAuth.");
	return tenant;
}

// ---------------------------------------------------------------------------
// Tenant-scoped names. Every later step builds its KV keys, Durable Object
// names and background messages with these, never by hand, so nothing the
// server stores or sends can be shared between two companies.

/**
 * A KV key (or cache key) that belongs to the caller's company:
 * tenantKey(tenant, "settings") is "org:<orgId>:settings".
 *
 * Parts are fixed words from our code, such as "settings" or "limits". They
 * may not be empty or contain ":", so no part can pretend to be the prefix of
 * another company's key. Never pass tool input as a part.
 */
export function tenantKey(tenant: Pick<TenantContext, "orgId">, ...parts: string[]): string {
	if (!ID.test(tenant.orgId)) throw new Error("tenantKey needs a valid company ID.");
	if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company.");
	for (const part of parts) {
		if (part === "" || part.includes(":")) throw new Error(`tenantKey parts can't be empty or contain ":" (got ${JSON.stringify(part)}).`);
	}
	return ["org", tenant.orgId, ...parts].join(":");
}

/**
 * The name of a Durable Object for this tenant:
 * "org:<orgId>:user:<userId>" for one person's state (drafts, rate limits),
 * or "org:<orgId>" with scope "company" for company-wide state (quotas).
 * Built from the verified context only, never from tool input.
 */
export function tenantObjectName(tenant: Pick<TenantContext, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
	if (!ID.test(tenant.orgId)) throw new Error("tenantObjectName needs a valid company ID.");
	if (scope === "company") return `org:${tenant.orgId}`;
	if (!ID.test(tenant.userId)) throw new Error("tenantObjectName needs a valid user ID.");
	return `org:${tenant.orgId}:user:${tenant.userId}`;
}

/**
 * What every queue message, Workflow run, task and event carries (steps 12
 * to 15). The handler that receives it must re-check the user's membership
 * and role before it acts, because they may have changed since the request
 * that started the work.
 */
export interface TenantEnvelope {
	readonly orgId: string;
	readonly userId: string;
	readonly requestId: string;
}

/** The envelope for work started by this request. Copies only what is needed; never the role or the token. */
export function envelopeFor(tenant: TenantContext): TenantEnvelope {
	return Object.freeze({ orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId });
}
