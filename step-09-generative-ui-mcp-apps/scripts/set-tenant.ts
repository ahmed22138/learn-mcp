import pg from "pg";

// Puts a company on a tier, as the platform operator: a script you run, never
// a tool, because a tool's caller could move their own company or point it at
// another company's database.
//
//   npm run db:tenant:set -- <companyId> dedicated HYPERDRIVE_ENTERPRISE_1
//   npm run db:tenant:set -- <companyId> shared
//
// It writes one row in the shared database's tenants table (migration 0007),
// as the owner (DATABASE_URL in .env.step-09), with the company set for the
// transaction as row-level security requires.
//
// It moves no data. Before you point a company at a new database, copy its
// rows there (for a new enterprise company, seed it there), or it will see an
// empty database from its next request on.

const ID = /^[A-Za-z0-9_-]+$/;

export async function setTenant(connectionString: string, orgId: string, tier: string, binding: string | undefined): Promise<string> {
	if (!ID.test(orgId)) throw new Error(`"${orgId}" doesn't look like a company ID. Copy companyId from get_my_access.`);
	if (tier !== "shared" && tier !== "dedicated") throw new Error('The tier must be "shared" or "dedicated".');
	const dbBinding = tier === "shared" ? "HYPERDRIVE" : binding;
	if (!dbBinding) throw new Error("A dedicated company needs its binding name, such as HYPERDRIVE_ENTERPRISE_1.");

	const client = new pg.Client({ connectionString });
	client.on("error", (error) => console.error("Neon connection error:", error.message));
	await client.connect();
	try {
		await client.query("BEGIN");
		try {
			await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
			// The CHECK in 0007 refuses a binding that doesn't match the tier.
			await client.query(
				`INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, $2, $3)
				 ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, db_binding = EXCLUDED.db_binding, updated_at = now()`,
				[orgId, tier, dbBinding],
			);
			await client.query("COMMIT");
		} catch (error) {
			await client.query("ROLLBACK").catch(() => {});
			throw error;
		}
	} finally {
		await client.end().catch(() => {});
	}
	return `Company ${orgId} is now on the ${tier} tier, through ${dbBinding}.`;
}

if (import.meta.main) {
	const url = process.env.DATABASE_URL;
	const [orgId, tier, binding] = process.argv.slice(2);
	if (!url) {
		console.error("DATABASE_URL is empty. Paste the shared database's owner connection string into .env.step-09.");
		process.exit(1);
	}
	if (!orgId || !tier) {
		console.error("Usage: npm run db:tenant:set -- <companyId> dedicated HYPERDRIVE_ENTERPRISE_1   (or: <companyId> shared)");
		process.exit(1);
	}
	try {
		console.log(await setTenant(url, orgId, tier, binding));
	} catch (error) {
		console.error((error as Error).message);
		process.exit(1);
	}
}
