import { env } from "cloudflare:workers";
import pg from "pg";
import { expect, it } from "vitest";

// The connector role (db/migrations/0005) is the only thing between a bug in
// a tool and every company's rows, once row-level security is on. A role made
// in the Neon console would join neon_superuser and get BYPASSRLS, which
// skips every policy, and nothing else would notice. So these tests read the
// role's attributes from Postgres itself and fail the build if it can skip
// policies, change the schema or empty a table.
//
// They connect exactly as the Worker does: through the HYPERDRIVE binding, as
// this test run's login role, a member of stockroom_connector and nothing else
// (test/pg-databases.ts).

const CONNECTOR = "stockroom_connector";

async function asWorker<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
	const client = new pg.Client({ connectionString: env.HYPERDRIVE.connectionString });
	client.on("error", () => {});
	await client.connect();
	try {
		return await work(client);
	} finally {
		await client.end().catch(() => {});
	}
}

const one = async <Row extends pg.QueryResultRow>(sql: string, params: unknown[] = []) =>
	asWorker(async (client) => (await client.query<Row>(sql, params)).rows[0] as Row);

it("the connector role has no BYPASSRLS, and can't create roles, databases or anything else", async () => {
	const role = await one<{ rolbypassrls: boolean; rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean; rolreplication: boolean }>(
		"SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolreplication FROM pg_roles WHERE rolname = $1",
		[CONNECTOR],
	);
	expect(role, `${CONNECTOR} must exist (migration 0005)`).toBeDefined();
	// The one this step is about: BYPASSRLS skips every row-level security policy.
	expect(role.rolbypassrls).toBe(false);
	expect(role).toEqual({ rolbypassrls: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false });
});

it("the connector role isn't a member of neon_superuser or any other role", async () => {
	// The role Neon's console and API add every role to. It doesn't exist on a
	// plain Postgres, so look it up rather than name it in pg_has_role().
	const { memberships, superuser } = await one<{ memberships: string[]; superuser: boolean }>(
		`SELECT array(SELECT g.rolname::text FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
		              WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = $1)) AS memberships,
		        EXISTS (SELECT 1 FROM pg_roles s WHERE s.rolname = 'neon_superuser'
		                AND pg_has_role($1, s.oid, 'MEMBER')) AS superuser`,
		[CONNECTOR],
	);
	expect(superuser).toBe(false);
	expect(memberships).toEqual([]);
});

it("the Worker's own login can't skip policies either, and gets its rights only from the connector role", async () => {
	const login = await one<{ name: string; rolbypassrls: boolean; rolsuper: boolean; memberships: string[] }>(
		`SELECT r.rolname AS name, r.rolbypassrls, r.rolsuper,
		        array(SELECT g.rolname::text FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid) AS memberships
		 FROM pg_roles AS r WHERE r.rolname = current_user`,
	);
	expect(login.rolbypassrls).toBe(false);
	expect(login.rolsuper).toBe(false);
	expect(login.memberships).toEqual([CONNECTOR]);
});

it("the connector role owns nothing and can't TRUNCATE any table", async () => {
	// An owner can alter or drop its table, and by default skips its own
	// policies. TRUNCATE ignores row-level security altogether.
	const { owned, truncatable } = await one<{ owned: string[]; truncatable: string[] }>(
		`SELECT array(SELECT c.relname::text FROM pg_class c WHERE c.relowner = (SELECT oid FROM pg_roles WHERE rolname = $1)) AS owned,
		        array(SELECT n.nspname || '.' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		              WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'staging')
		                AND has_table_privilege($1, c.oid, 'TRUNCATE')) AS truncatable`,
		[CONNECTOR],
	);
	expect(owned).toEqual([]);
	expect(truncatable).toEqual([]);
});

it("the Worker can read and write business rows", async () => {
	const rights = await one<{ select: boolean; insert: boolean; update: boolean; delete: boolean; staging_insert: boolean }>(
		`SELECT has_table_privilege($1, 'public.orders', 'SELECT') AS select,
		        has_table_privilege($1, 'public.order_items', 'INSERT') AS insert,
		        has_table_privilege($1, 'public.customers', 'UPDATE') AS update,
		        has_table_privilege($1, 'public.orders', 'DELETE') AS delete,
		        has_table_privilege($1, 'staging.flat_sales', 'INSERT') AS staging_insert`,
		[CONNECTOR],
	);
	// The staging tables are the client's original spreadsheet: read only.
	expect(rights).toEqual({ select: true, insert: true, update: true, delete: true, staging_insert: false });
	// And it really reads them, through the same connection the tools use, but
	// only with a company set for the transaction (row-level security, 0006).
	const count = "SELECT count(*)::int AS orders FROM orders WHERE org_id = 'demo'";
	expect((await one<{ orders: number }>(count)).orders).toBe(0);
	const asDemo = await asWorker(async (client) => {
		await client.query("BEGIN READ ONLY");
		await client.query("SELECT set_config('app.tenant_id', 'demo', true)");
		const { rows } = await client.query<{ orders: number }>(count);
		await client.query("COMMIT");
		return rows[0]?.orders;
	});
	expect(asDemo).toBe(240);
});

it.each([
	["create a table in public", "CREATE TABLE public.not_allowed (id int)"],
	["create a table in staging", "CREATE TABLE staging.not_allowed (id int)"],
	["add a column", "ALTER TABLE orders ADD COLUMN not_allowed int"],
	["drop a table", "DROP TABLE order_items"],
	["read the migration history", "SELECT * FROM schema_migrations"],
])("the Worker can't %s", async (_what, sql) => {
	await expect(asWorker((client) => client.query(sql))).rejects.toThrow(/permission denied|must be owner/);
});
