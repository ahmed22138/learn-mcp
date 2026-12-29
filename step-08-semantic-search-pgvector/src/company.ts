import { env } from "cloudflare:workers";
import { auth } from "./auth.ts";
import type { Role, TenantContext } from "./tenant.ts";

// Companies and their people, in the auth database (D1), for the company
// tools. Better Auth's organization plugin owns these tables, but its
// endpoints expect a signed-in browser session, and an MCP call carries the
// connector's OAuth token instead. So the tools write through Better Auth's
// own database adapter (the same code the plugin uses), always for the
// company in the tenant context, and check the caller's role themselves
// before calling anything here.
//
// The rules about who may do what are in the tools (company-tools.ts); this
// file only reads and writes. No function here takes a company ID: it comes
// from the tenant context.

/** How long an invitation can be accepted for. The same as Better Auth's own default. */
export const INVITATION_LIFETIME_MS = 48 * 60 * 60 * 1000;

/** Better Auth's adapter. A promise on `auth`, resolved once per isolate. */
const adapter = async () => (await auth.$context).adapter;

export interface MyCompany {
	companyId: string;
	name: string;
	role: string;
	/** True for the company this connection is for. */
	current: boolean;
}

/** The companies the signed-in user belongs to, from their own memberships only. */
export async function listMyCompanies(tenant: TenantContext): Promise<MyCompany[]> {
	const { results } = await env.AUTH_DB.prepare(
		`SELECT o."id", o."name", m."role"
		FROM "member" m JOIN "organization" o ON o."id" = m."organizationId"
		WHERE m."userId" = ?
		ORDER BY o."name", o."id"
		LIMIT 100`,
	)
		.bind(tenant.userId)
		.all<{ id: string; name: string; role: string }>();
	return results.map((row) => ({ companyId: row.id, name: row.name, role: row.role, current: row.id === tenant.orgId }));
}

/** Email addresses are compared in lowercase, as Better Auth does when accepting. */
export const normalizeEmail = (email: string) => email.trim().toLowerCase();

interface MemberRow {
	id: string;
	userId: string;
	role: string;
}

/** A member of the tenant's company with this email, or null. Never looks in any other company. */
export async function findMemberByEmail(tenant: TenantContext, email: string): Promise<(MemberRow & { email: string }) | null> {
	const row = await env.AUTH_DB.prepare(
		`SELECT m."id", m."userId", m."role", u."email"
		FROM "member" m JOIN "user" u ON u."id" = m."userId"
		WHERE m."organizationId" = ? AND lower(u."email") = ?
		LIMIT 1`,
	)
		.bind(tenant.orgId, normalizeEmail(email))
		.first<MemberRow & { email: string }>();
	return row ?? null;
}

export interface Invitation {
	invitationId: string;
	email: string;
	role: "member" | "admin";
	expiresAt: string;
	/** The page where the invitee signs in and accepts. */
	acceptUrl: string;
}

interface InvitationRow {
	id: string;
	email: string;
	role: string;
	status: string;
	expiresAt: Date | string;
}

const acceptUrl = (id: string) => `${env.BETTER_AUTH_URL.replace(/\/$/, "")}/accept-invitation?id=${encodeURIComponent(id)}`;

/**
 * Invites someone into the tenant's company with `role`, or renews the
 * pending invitation they already have (a new expiry, the new role), so
 * inviting twice never leaves two invitations. Sends no email.
 */
export async function inviteMember(tenant: TenantContext, email: string, role: "member" | "admin"): Promise<Invitation> {
	const db = await adapter();
	const address = normalizeEmail(email);
	const expiresAt = new Date(Date.now() + INVITATION_LIFETIME_MS);

	const pending = await db.findOne<InvitationRow>({
		model: "invitation",
		where: [
			{ field: "organizationId", value: tenant.orgId },
			{ field: "email", value: address },
			{ field: "status", value: "pending" },
		],
	});

	const row = pending
		? await db.update<InvitationRow>({
				model: "invitation",
				where: [
					{ field: "id", value: pending.id },
					{ field: "organizationId", value: tenant.orgId },
				],
				update: { role, expiresAt, inviterId: tenant.userId },
			})
		: await db.create<Record<string, unknown>, InvitationRow>({
				model: "invitation",
				data: {
					organizationId: tenant.orgId,
					email: address,
					role,
					status: "pending",
					expiresAt,
					createdAt: new Date(),
					inviterId: tenant.userId,
				},
			});
	if (!row) throw new Error("The invitation couldn't be saved.");

	return { invitationId: row.id, email: address, role, expiresAt: expiresAt.toISOString(), acceptUrl: acceptUrl(row.id) };
}

/**
 * Removes a member from the tenant's company, and everything that would let
 * them back in without being invited again: their refresh tokens and their
 * saved approvals for this company (book field guide F9). Their current
 * access token stops working on its next call, because every request
 * re-checks membership (tenant.ts).
 */
export async function removeMember(tenant: TenantContext, member: MemberRow): Promise<void> {
	const db = await adapter();
	await db.delete({
		model: "member",
		where: [
			{ field: "id", value: member.id },
			{ field: "organizationId", value: tenant.orgId },
		],
	});
	await db.deleteMany({
		model: "oauthRefreshToken",
		where: [
			{ field: "userId", value: member.userId },
			{ field: "referenceId", value: tenant.orgId },
		],
	});
	await db.deleteMany({
		model: "oauthConsent",
		where: [
			{ field: "userId", value: member.userId },
			{ field: "referenceId", value: tenant.orgId },
		],
	});
	// A pending invitation for the same address would let them straight back in.
	const user = await env.AUTH_DB.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(member.userId).first<{ email: string }>();
	if (user) {
		await db.updateMany({
			model: "invitation",
			where: [
				{ field: "organizationId", value: tenant.orgId },
				{ field: "email", value: normalizeEmail(user.email) },
				{ field: "status", value: "pending" },
			],
			update: { status: "canceled" },
		});
	}
}

/** The strongest of several stored roles ("admin,member"), as tenant.ts reads them. */
export function strongestRole(stored: string): Role {
	const roles = stored.split(",").map((role) => role.trim());
	if (roles.includes("owner")) return "owner";
	if (roles.includes("admin")) return "admin";
	return "member";
}
