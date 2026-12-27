import { env } from "cloudflare:workers";
import { z } from "zod";

// Company members, read from the auth database (D1). The company always comes
// from the verified caller, never from tool input, so an admin of one company
// can never list another company's people.

export const memberSchema = z.object({
	userId: z.string(),
	name: z.string(),
	email: z.string(),
	role: z.string().describe("owner, admin or member. Several roles are separated by commas."),
	joinedAt: z.string().describe("When they joined the company, in UTC (ISO 8601)."),
});

export type Member = z.infer<typeof memberSchema>;

interface MemberRow {
	userId: string;
	name: string;
	email: string;
	role: string;
	createdAt: string | number;
}

/** The company's members, oldest first, plus how many there are in all. */
export async function listCompanyMembers(orgId: string, limit: number): Promise<{ members: Member[]; total: number }> {
	const [rows, count] = await env.AUTH_DB.batch([
		env.AUTH_DB.prepare(
			`SELECT m."userId", u."name", u."email", m."role", m."createdAt"
			FROM "member" m JOIN "user" u ON u."id" = m."userId"
			WHERE m."organizationId" = ?
			ORDER BY m."createdAt", m."id"
			LIMIT ?`,
		).bind(orgId, limit),
		env.AUTH_DB.prepare('SELECT COUNT(*) AS "total" FROM "member" WHERE "organizationId" = ?').bind(orgId),
	]);

	const members = ((rows?.results ?? []) as MemberRow[]).map((row) => ({
		userId: row.userId,
		name: row.name,
		email: row.email,
		role: row.role,
		// Better Auth stores dates as ISO text in SQLite; accept a number too.
		joinedAt: new Date(row.createdAt).toISOString(),
	}));
	const total = Number((count?.results?.[0] as { total?: number } | undefined)?.total ?? members.length);
	return { members, total };
}
