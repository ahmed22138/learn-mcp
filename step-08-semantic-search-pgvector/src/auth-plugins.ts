import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { sso } from "@better-auth/sso";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch.ts";

// The Better Auth plugins, in a file with no Cloudflare imports. The Worker
// (auth.ts) and Better Auth's CLI (auth.schema.ts, for `npx auth generate`)
// both build their config from this one list, so the database schema always
// matches what the Worker runs. The CLI runs in Node, which can't load
// `cloudflare:workers`, so it couldn't read auth.ts itself.

/** The scope that lets a client use the sales-data tools. */
export const SALES_SCOPE = "sales";

const SCOPES = ["openid", "profile", "email", "offline_access", SALES_SCOPE];

export interface AuthPluginDeps {
	/** The MCP server's identifier, such as https://learn-mcp-step-08.<you>.workers.dev/mcp. */
	resource: string;
	/** True when the user is currently a member of the company. */
	isMember: (userId: string, orgId: string) => Promise<boolean>;
	/** Adds the user to the company as a member, unless they already belong to it. */
	addMemberIfAbsent: (userId: string, orgId: string, role: "member") => Promise<void>;
}

export function authPlugins({ resource, isMember, addMemberIfAbsent }: AuthPluginDeps) {
	return [
		// Companies (tenants) and roles. The creator of a company is its owner;
		// owner and admin both count as admin in our tools, member is read-only.
		organization({
			creatorRole: "owner",
			// This server sends no email, so the only proof that someone owns
			// an address is a verified one (TENANCY.md). An invitation is
			// accepted only by a signed-in user whose verified email matches it.
			requireEmailVerificationOnInvitation: true,
		}),

		// Signs access tokens as JWTs and publishes the public keys at
		// /api/auth/jwks, so a token can be checked without a database lookup.
		jwt({
			// Don't add a session JWT header to normal sign-in responses. (The
			// /token endpoint that would hand one out is disabled in auth.ts.)
			disableSettingJwtHeader: true,
		}),

		// The OAuth 2.1 authorization server for MCP. It serves /oauth2/authorize
		// and /oauth2/token and the discovery documents, and binds every access
		// token to `resource` (RFC 8707): a token made for another server is
		// refused here, and ours is refused anywhere else.
		mcp({
			resource,

			// What a client can ask for. openid, profile and email identify the
			// user; offline_access gives a refresh token so the user doesn't have
			// to sign in again every hour; "sales" is our own scope.
			scopes: SCOPES,

			// Our own pages (see pages.ts).
			loginPage: "/sign-in",
			consentPage: "/consent",

			// After signing in, the user chooses which company this connection
			// is for. The choice becomes the consent's reference ID, and so a
			// claim in every access token for that connection.
			postLogin: {
				page: "/select-company",
				shouldRedirect: async ({ session, isContinuation }) => {
					// A fresh authorization always asks, so a user is never
					// connected to a company they didn't choose.
					if (!isContinuation) return true;
					// Coming back from the page proves nothing by itself:
					// check that the chosen company is really theirs.
					const orgId = activeCompanyOf(session);
					return !(orgId && (await isMember(session.userId, orgId)));
				},
				consentReferenceId: async ({ session }) => {
					const orgId = activeCompanyOf(session);
					if (!orgId || !(await isMember(session.userId, orgId))) {
						throw new APIError("FORBIDDEN", { message: "Choose a company before connecting." });
					}
					return orgId;
				},
			},

			// Puts the chosen company into the access token as org_id. Tools
			// will read it only from the verified token (prompt 5), never from
			// a tool argument.
			customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),

			// Dynamic Client Registration: only the fallback for clients that
			// don't support Client ID Metadata Documents yet. Claude and ChatGPT
			// use CIMD (below) when this server advertises it.
			allowDynamicClientRegistration: true,
			// MCP clients register without a pre-shared credential, so this
			// must be on for DCR to work at all. Anyone can register a client,
			// but a client can still do nothing until a user signs in and
			// approves it on the consent page.
			allowUnauthenticatedClientRegistration: true,
			// Some clients leave out application_type and use a localhost or
			// custom-scheme callback; "infer" works out the right type from it.
			clientRegistrationDefaultApplicationType: "infer",
			// Scopes a dynamically registered client gets if it asks for none.
			clientRegistrationDefaultScopes: SCOPES,
		}),

		// Single sign-on with a company's own identity provider (OIDC). A
		// company's owner or admin registers its provider on /company-sso, bound
		// to that company (organizationId), for its email domain. Staff then
		// choose "Sign in with your company" on /sign-in, sign in at their own
		// identity provider, and come back signed in here; the connect flow from
		// Claude or ChatGPT carries on as usual. SSO proves who they are; which
		// company and what they may do are still ours to decide (TENANCY.md).
		sso({
			// The company must prove it owns the email domain (a DNS TXT record)
			// before its provider can sign anyone in. Otherwise any company could
			// register a provider for someone else's domain and sign in as their
			// staff.
			domainVerification: { enabled: true },
			// Better Auth would add the user to the provider's company on every
			// SSO sign-in. Then remove_member would only last until the person's
			// next sign-in. So that's off, and provisionUser below adds them once,
			// when SSO first creates their account. After that, membership is
			// managed here (invite_member, remove_member), like everyone else's.
			organizationProvisioning: { disabled: true },
			provisionUser: async ({ user, provider }) => {
				// Staff always land as members. An admin promotes them if needed.
				if (provider.organizationId) await addMemberIfAbsent(user.id, provider.organizationId, "member");
			},
		}),

		// Client ID Metadata Documents: the client's ID is an HTTPS URL that
		// describes it (name, redirect URIs), so there is nothing to register.
		// Installing this plugin is what adds
		// client_id_metadata_document_supported: true to our discovery metadata.
		cimd({
			// Our own SSRF-limited fetch (see cimd-fetch.ts).
			fetchClientMetadataResource,
			// The rules from the MCP 2026-07-28 spec: the document must have a
			// client_name and at least one redirect URI.
			metadataProfile: "mcp-2026-07-28",
		}),
	];
}

/** The company chosen for this session, if any. */
function activeCompanyOf(session: Record<string, unknown>): string | undefined {
	const orgId = session.activeOrganizationId;
	return typeof orgId === "string" && orgId.length > 0 ? orgId : undefined;
}
