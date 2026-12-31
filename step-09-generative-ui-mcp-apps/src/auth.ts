import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { env } from "cloudflare:workers";
import { authPlugins } from "./auth-plugins.ts";

export { SALES_SCOPE } from "./auth-plugins.ts";

// Better Auth is the sign-in (OAuth) server for this Worker. Claude and ChatGPT
// send the user here to sign in and approve access, then get an access token
// that only this MCP server accepts.
//
// It is created once, when the Worker starts. That is safe because it keeps no
// per-request state: users, sessions and clients are all in D1.

/** Where this Worker is reachable, such as https://learn-mcp-step-09.<you>.workers.dev. */
const baseURL = env.BETTER_AUTH_URL.replace(/\/$/, "");

/** The MCP server's identifier (RFC 8707): every access token names it as its audience. */
export const MCP_RESOURCE = `${baseURL}/mcp`;

export const auth = betterAuth({
	// Signs session cookies and the OAuth flow's signed query. A long random
	// value from .dev.vars locally, and a Worker secret when deployed.
	secret: env.BETTER_AUTH_SECRET,

	// Builds every link and the token issuer. It must match the URL clients use.
	baseURL,

	// The sign-in endpoints live under /api/auth (Better Auth's default).
	basePath: "/api/auth",

	// Better Auth recognises a D1 binding and talks to it directly.
	// D1 holds auth data only: users, sessions, companies and OAuth clients.
	database: env.AUTH_DB,

	// Form posts are only accepted from pages served by this Worker.
	trustedOrigins: [baseURL],

	// Users sign in with an email address and a password. We don't send email
	// in this step, so addresses aren't verified yet.
	emailAndPassword: {
		enabled: true,
		minPasswordLength: 10,
		requireEmailVerification: false,
	},

	// The jwt() plugin could also hand out session JWTs from /token, signed with
	// the same keys as access tokens. Turning that off means the only JWTs this
	// server signs are OAuth access tokens.
	disabledPaths: ["/token"],

	advanced: {
		// Behind Cloudflare, the caller's real address is in this header.
		// Better Auth's sign-in rate limits use it.
		ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
	},

	hooks: {
		// Every SSO provider belongs to exactly one company. Better Auth's
		// register endpoint already requires the caller to be an owner or admin
		// of the company they name; this refuses a provider that names none,
		// whose staff would land in no company at all.
		before: createAuthMiddleware(async (ctx) => {
			if (ctx.path !== "/sso/register") return;
			const organizationId = (ctx.body as { organizationId?: unknown } | undefined)?.organizationId;
			if (typeof organizationId !== "string" || organizationId === "") {
				throw new APIError("BAD_REQUEST", { message: "Choose the company this identity provider is for." });
			}
		}),
	},

	databaseHooks: {
		user: {
			create: {
				// Every user belongs to at least one company from the start.
				after: async (user) => createPersonalCompany(user),
			},
		},
	},

	plugins: authPlugins({ resource: MCP_RESOURCE, isMember, addMemberIfAbsent }),
});

/** True when the user is currently a member of the company, in any role. */
export async function isMember(userId: string, orgId: string): Promise<boolean> {
	const row = await env.AUTH_DB.prepare(
		'SELECT 1 FROM "member" WHERE "userId" = ? AND "organizationId" = ? LIMIT 1',
	)
		.bind(userId, orgId)
		.first();
	return row !== null;
}

/**
 * Adds a user to a company with `role`, unless they already belong to it.
 * Used when single sign-on first creates someone's account (auth-plugins.ts).
 * INSERT ... WHERE NOT EXISTS, so two sign-ins at once can't add them twice.
 */
export async function addMemberIfAbsent(userId: string, orgId: string, role: "member"): Promise<void> {
	await env.AUTH_DB.prepare(
		`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
		SELECT ?1, ?2, ?3, ?4, ?5
		WHERE NOT EXISTS (SELECT 1 FROM "member" WHERE "organizationId" = ?2 AND "userId" = ?3)`,
	)
		.bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
		.run();
}

/**
 * Creates the user's own company, with them as its owner. Declared with an
 * explicit return type because it uses `auth`, which is still being defined.
 */
async function createPersonalCompany(user: { id: string; name: string }): Promise<void> {
	await auth.api.createOrganization({
		body: {
			name: `${user.name || "My"}'s company`,
			// Slugs must be unique; the user's ID already is.
			slug: `personal-${user.id.toLowerCase()}`,
			userId: user.id,
		},
	});
}
