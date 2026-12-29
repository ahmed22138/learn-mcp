import { env } from "cloudflare:workers";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { asOwner, callTool, leakedMarkers, setUpTwoCompanies, TOOL_CALLS } from "./two-companies.ts";

// The data matrix (book lesson 19.12): act as one company against every table
// and every tool, and find nothing of another company's.
//
// The table half connects exactly as the Worker does, through HYPERDRIVE as
// the connector role, so row-level security is what's under test. The tool
// half calls every tool through /mcp as company A.
//
// What it catches: a policy that lets a write through (WITH CHECK true), a
// table without forced RLS, a query outside forTenant (it sees nothing, so A's
// own numbers come out wrong). What it can't catch: a tool query with no
// org_id filter, because RLS still hides B's rows here. test/query-check.test.ts
// catches that one. NOTES.md says which check catches which bug.

const { a, b } = await setUpTwoCompanies();
const A = a.orgId;
const B = b.orgId;

const TABLES = [
	"public.customers",
	"public.categories",
	"public.products",
	"public.orders",
	"public.order_items",
	"staging.flat_sales",
	"staging.order_lines_1nf",
	"staging.orders_2nf",
	"staging.order_lines_2nf",
] as const;

/**
 * Every table that holds org_id, so must have forced row-level security. The
 * tenants (0007), company_settings (0008), policy_documents and policy_passages
 * (0009) tables are on this list but not in the matrix above: they have rows
 * only for some companies, so there may be no other companies' rows to hide in
 * this test. They are checked in test/tenant-router.test.ts,
 * test/company-tools.test.ts and, for the policies, the search tests.
 */
const RLS_TABLES = [...TABLES, "public.tenants", "public.company_settings", "public.policy_documents", "public.policy_passages"] as const;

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

/** Runs `work` with `company` set, as forTenant does, then always rolls back: the matrix never keeps a write. */
async function inTransactionAs<T>(client: pg.Client, company: string | null, work: () => Promise<T>): Promise<T> {
	await client.query("BEGIN");
	try {
		if (company) await client.query("SELECT set_config('app.tenant_id', $1, true)", [company]);
		return await work();
	} finally {
		await client.query("ROLLBACK").catch(() => {});
	}
}

// Tables ----------------------------------------------------------------------

describe.each(TABLES)("%s, as company A", (table) => {
	it("shows A none of another company's rows, while other rows do exist", async () => {
		const seen = await asWorker((client) =>
			inTransactionAs(client, A, async () => {
				const { rows } = await client.query<{ others: number; visible: number }>(
					`SELECT count(*) FILTER (WHERE org_id <> $1)::int AS others, count(*)::int AS visible FROM ${table}`,
					[A],
				);
				return rows[0];
			}),
		);
		expect(seen?.others).toBe(0);
		// The owner bypasses the policies (BYPASSRLS on Neon): the table holds
		// more than A can see, so the zero above is the policy at work.
		const [all] = await asOwner<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
		expect(all?.n).toBeGreaterThan(seen?.visible ?? 0);
	});

	it("shows nothing at all when no company is set: it fails closed", async () => {
		const counts = await asWorker(async (client) => {
			const before = (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n;
			// A transaction that set a company leaves '' behind on the connection, not A.
			await inTransactionAs(client, A, () => client.query(`SELECT 1 FROM ${table} LIMIT 1`));
			const after = (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]?.n;
			return [before, after];
		});
		expect(counts).toEqual([0, 0]);
	});

	it("lets A neither update nor delete B's rows", async () => {
		const touched = await asWorker((client) =>
			inTransactionAs(client, A, async () => {
				// Staging is read-only for the connector, so there a write is refused outright.
				if (table.startsWith("staging.")) return [0, 0];
				const updated = await client.query(`UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [B]);
				const deleted = await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [B]);
				return [updated.rowCount, deleted.rowCount];
			}),
		);
		expect(touched).toEqual([0, 0]);
	});
});

/** A row for B in each table, written while A is set. Every one must be refused. */
const WRITES_FOR_B: [string, string][] = [
	["public.customers", "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'M', 'm@example.test', 'C')"],
	["public.categories", "INSERT INTO categories (org_id, name) VALUES ($1, 'M')"],
	["public.products", "INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, 1, 'M', 1)"],
	["public.orders", "INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'SO-99999', 1, '2026-01-01')"],
	["public.order_items", "INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 1, 99, 1, 1, 1)"],
	["public.orders, moved", "UPDATE orders SET org_id = $1 WHERE order_id = (SELECT min(order_id) FROM orders)"],
	["public.customers, moved", "UPDATE customers SET org_id = $1 WHERE customer_id = (SELECT min(customer_id) FROM customers)"],
	["staging.flat_sales", "INSERT INTO staging.flat_sales (org_id, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity) VALUES ($1, 'SO-1', '2026-01-01', 'M', 'm@x.yz', 'C', 'P', 'K', '1', '1')"],
];

it.each(WRITES_FOR_B)("refuses a write of a row for B while A is set: %s", async (_where, sql) => {
	const attempt = asWorker((client) => inTransactionAs(client, A, () => client.query(sql, [B])));
	await expect(attempt).rejects.toThrow(/row-level security|permission denied/);
});

// Each transaction is four round trips to Neon, so this one gets more time.
it("keeps 20 alternating companies apart on one connection, and leaves none set afterwards", { timeout: 90_000 }, async () => {
	const results = await asWorker(async (client) => {
		const seen: string[] = [];
		for (let i = 0; i < 20; i++) {
			const company = i % 2 === 0 ? A : B;
			await client.query("BEGIN READ ONLY");
			await client.query("SELECT set_config('app.tenant_id', $1, true)", [company]);
			const { rows } = await client.query<{ others: number; orders: number }>(
				"SELECT count(*) FILTER (WHERE org_id <> $1)::int AS others, count(*)::int AS orders FROM orders",
				[company],
			);
			await client.query("COMMIT");
			seen.push(`${company === A ? "A" : "B"}:${rows[0]?.others}:${rows[0]?.orders}`);
		}
		const left = (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM orders")).rows[0]?.n;
		return { seen: new Set(seen), left };
	});
	// A has the 240 sample orders, B those and its own SO-9001.
	expect(results.seen).toEqual(new Set(["A:0:240", "B:0:241"]));
	expect(results.left).toBe(0);
});

// Tools -------------------------------------------------------------------------

it.each(TOOL_CALLS.map((call, i) => [`${call.tool} ${JSON.stringify(call.args)}`, i] as const))(
	"as company A, %s returns A's own data and nothing of B's",
	async (_name, i) => {
		const call = TOOL_CALLS[i]!;
		const result = await callTool(a, call.tool, call.args);
		expect(leakedMarkers(result, call.args)).toEqual([]);
		expect(JSON.stringify(result)).not.toContain(B);
		call.ownData(result, a);
	},
);

// What row-level security doesn't cover (lesson 19.10) ---------------------------

it("forces row-level security, with the company policy for reads and writes, on every table that holds org_id", async () => {
	const tables = await asOwner<{ table: string; enabled: boolean; forced: boolean; policies: string[] }>(
		`SELECT n.nspname || '.' || c.relname AS table, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
		        array(SELECT p.polname || ' ' || pg_get_expr(p.polqual, p.polrelid) || ' / ' || pg_get_expr(p.polwithcheck, p.polrelid)
		              FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
		 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		 WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'staging')
		   AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped)
		 ORDER BY 1`,
	);
	expect(tables.map((t) => t.table).sort()).toEqual([...RLS_TABLES].sort());
	const rule = "(org_id = current_setting('app.tenant_id'::text, true))";
	for (const t of tables) {
		expect({ table: t.table, enabled: t.enabled, forced: t.forced, policies: t.policies }).toEqual({
			table: t.table,
			enabled: true,
			forced: true,
			policies: [`tenant_isolation ${rule} / ${rule}`],
		});
	}
});

it("gives the connector no SECURITY DEFINER function, no view that isn't security_invoker and no materialized view", async () => {
	const [reach] = await asOwner<{ definers: string[]; views: string[]; matviews: string[] }>(
		`SELECT
		   array(SELECT p.oid::regprocedure::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
		         WHERE p.prosecdef AND n.nspname IN ('public', 'staging')
		           AND has_function_privilege('stockroom_connector', p.oid, 'EXECUTE')) AS definers,
		   array(SELECT n.nspname || '.' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		         WHERE c.relkind = 'v' AND n.nspname IN ('public', 'staging')
		           AND NOT coalesce('security_invoker=true' = ANY(c.reloptions), false)
		           AND has_table_privilege('stockroom_connector', c.oid, 'SELECT')) AS views,
		   array(SELECT n.nspname || '.' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		         WHERE c.relkind = 'm' AND has_table_privilege('stockroom_connector', c.oid, 'SELECT')) AS matviews`,
	);
	expect(reach).toEqual({ definers: [], views: [], matviews: [] });
});

it("lets neither the owner nor the connector TRUNCATE a business table, because TRUNCATE ignores the policies", async () => {
	const truncatable = await asOwner<{ who: string; table: string }>(
		`SELECT r.rolname AS who, n.nspname || '.' || c.relname AS table
		 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
		 CROSS JOIN pg_roles r
		 WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'staging')
		   AND r.oid IN (c.relowner, (SELECT oid FROM pg_roles WHERE rolname = 'stockroom_connector'))
		   AND has_table_privilege(r.oid, c.oid, 'TRUNCATE')`,
	);
	expect(truncatable).toEqual([]);
	await expect(asOwner(`TRUNCATE ${TABLES[3]}`)).rejects.toThrow(/permission denied/);
});
