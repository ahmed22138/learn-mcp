import { env } from "cloudflare:workers";
import pg from "pg";
import { expect, it } from "vitest";
import { dedicatedBindings, migrateAll, planTenantDatabases } from "../scripts/migrate-all.ts";
import type { MigrationFile } from "../scripts/migration-plan.ts";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { setTenant } from "../scripts/set-tenant.ts";
import { connect } from "./connect.ts";
import { testEnv } from "./test-env.ts";
import { asOwner, callTool } from "./two-companies.ts";

// The tenant router (instruction 4). Two tenant databases exist in each test
// run: "main" is the shared one (HYPERDRIVE), "dedicated" is an enterprise
// company's own (HYPERDRIVE_ENTERPRISE_1), both with the same migrations
// (test/pg-databases.ts). The tools are the same for both companies; only the
// tenants table and the router send them to different databases.
//
// The tests in this file run in order and build on each other.

const MAIN = testEnv.TEST_OWNER_DATABASE_URL;
const DEDICATED = testEnv.TEST_DEDICATED_OWNER_DATABASE_URL;
const files = (env as typeof env & { TEST_PG_MIGRATIONS: MigrationFile[] }).TEST_PG_MIGRATIONS;

/** A query as the owner of the dedicated database, with `company` set for the transaction. */
async function inDedicated<Row extends pg.QueryResultRow>(sql: string, params: unknown[], company: string): Promise<Row[]> {
	const client = new pg.Client({ connectionString: DEDICATED });
	client.on("error", () => {});
	await client.connect();
	try {
		await client.query("BEGIN");
		await client.query("SELECT set_config('app.tenant_id', $1, true)", [company]);
		const { rows } = await client.query<Row>(sql, params);
		await client.query("COMMIT");
		return rows;
	} finally {
		await client.end().catch(() => {});
	}
}

const ordersIn = async (where: "main" | "dedicated", company: string) => {
	const sql = "SELECT count(*)::int AS n FROM orders WHERE org_id = $1";
	const rows = where === "main" ? await asOwner<{ n: number }>(sql, [company], company) : await inDedicated<{ n: number }>(sql, [company], company);
	return rows[0]?.n;
};

// Alice is on the shared tier, with the sample data in the shared database.
// Dora's company is the enterprise customer: her data is only in her own database.
const alice = await connect();
const dora = await connect();
await seedCompany(MAIN, alice.orgId, () => {});
await seedCompany(DEDICATED, dora.orgId, () => {});
await inDedicated(
	// One line, so the sales summary (which counts orders with sales) counts it too.
	`WITH cu AS (INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Delta Private Stores', 'delta@example.test', 'Delta City') RETURNING customer_id),
	 o AS (INSERT INTO orders (org_id, order_no, customer_id, order_date) SELECT $1, 'SO-7001', customer_id, '2026-06-15' FROM cu RETURNING order_id)
	 INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
	 SELECT $1, o.order_id, 1, (SELECT min(product_id) FROM products WHERE org_id = $1), 1, 100 FROM o`,
	[dora.orgId],
	dora.orgId,
);

it("puts a company with no tenants row on the shared tier", async () => {
	const access = await callTool(alice, "get_my_access", {});
	expect(access.structuredContent).toMatchObject({ companyId: alice.orgId, tier: "shared" });
	expect((await callTool(alice, "list_orders", {})).structuredContent?.totalMatching).toBe(240);
});

it("sends a dedicated company to its own database, with the same tools and arguments", async () => {
	// Before her row exists she is on the shared tier, where she has no data.
	expect((await callTool(dora, "list_orders", {})).structuredContent?.totalMatching).toBe(0);

	expect(await setTenant(MAIN, dora.orgId, "dedicated", "HYPERDRIVE_ENTERPRISE_1")).toContain("dedicated");

	expect((await callTool(dora, "get_my_access", {})).structuredContent).toMatchObject({ companyId: dora.orgId, tier: "dedicated" });
	const orders = await callTool(dora, "list_orders", { customer: "Delta" });
	expect(orders.structuredContent?.totalMatching).toBe(1);
	expect(JSON.stringify(orders)).toContain("SO-7001");
	expect((await callTool(dora, "list_orders", {})).structuredContent?.totalMatching).toBe(241);
	expect((await callTool(dora, "get_sales_summary", { groupBy: "month" })).structuredContent?.totals.orders).toBe(241);
});

it("writes a dedicated company's new order to its own database, and nothing to the shared one", async () => {
	const result = await callTool(dora, "create_order", {
		customer: "Karachi Foods",
		orderDate: "2026-06-20",
		items: [{ product: "Basmati rice 5 kg", quantity: 2 }],
	});
	expect(result.isError).toBeFalsy();
	expect(await ordersIn("dedicated", dora.orgId)).toBe(242);
	expect(await ordersIn("main", dora.orgId)).toBe(0);
});

it("keeps the two databases apart: Alice never sees Dora's rows, and Dora's database holds nothing of Alice's", async () => {
	for (const call of [
		["list_orders", { customer: "Delta" }],
		["get_sales_summary", { groupBy: "customer", limit: 50 }],
		["describe_schema", {}],
	] as const) {
		const result = await callTool(alice, call[0], call[1]);
		expect(JSON.stringify(result), call[0]).not.toMatch(/Delta Private Stores|SO-7001/);
		expect(JSON.stringify(result), call[0]).not.toContain(dora.orgId);
	}
	expect(await ordersIn("dedicated", alice.orgId)).toBe(0);
});

it("lets the Worker read only its own company's tenants row, and never write one", async () => {
	const asWorker = async (sql: string, params: unknown[], company: string) => {
		const client = new pg.Client({ connectionString: env.HYPERDRIVE.connectionString });
		client.on("error", () => {});
		await client.connect();
		try {
			await client.query("BEGIN");
			await client.query("SELECT set_config('app.tenant_id', $1, true)", [company]);
			return (await client.query(sql, params)).rows;
		} finally {
			await client.query("ROLLBACK").catch(() => {});
			await client.end().catch(() => {});
		}
	};
	// Alice, set as her own company, can't see Dora's row.
	expect(await asWorker("SELECT org_id FROM tenants", [], alice.orgId)).toEqual([]);
	// No company can move itself to the dedicated tier or point itself at another database.
	await expect(
		asWorker("INSERT INTO tenants (org_id, tier, db_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_ENTERPRISE_1')", [alice.orgId], alice.orgId),
	).rejects.toThrow(/permission denied/);
	await expect(asWorker("UPDATE tenants SET db_binding = 'HYPERDRIVE' WHERE org_id = $1", [dora.orgId], dora.orgId)).rejects.toThrow(
		/permission denied/,
	);
});

it("refuses a tier and binding that don't match", async () => {
	await expect(setTenant(MAIN, alice.orgId, "dedicated", "HYPERDRIVE")).rejects.toThrow(/tenants_binding_matches_tier/);
	await expect(setTenant(MAIN, alice.orgId, "dedicated", "hyperdrive_lower")).rejects.toThrow(/tenants_binding_matches_tier/);
	expect((await callTool(alice, "get_my_access", {})).structuredContent?.tier).toBe("shared");
});

it("migrates every tenant database the tenants table names, and stops before anything if one can't be reached", async () => {
	expect(await dedicatedBindings(MAIN)).toEqual(["HYPERDRIVE_ENTERPRISE_1"]);
	expect(() => planTenantDatabases(MAIN, ["HYPERDRIVE_ENTERPRISE_1"], () => undefined)).toThrow(/\.env\.enterprise-1/);

	const log: string[] = [];
	const ran = await migrateAll(MAIN, (binding) => (binding === "HYPERDRIVE_ENTERPRISE_1" ? DEDICATED : undefined), files, (line) => log.push(line));
	// Both were migrated when the run started, so nothing is pending on either.
	expect(ran).toEqual({ "shared (HYPERDRIVE)": [], HYPERDRIVE_ENTERPRISE_1: [] });
	expect(log.join("\n")).toMatch(/Dedicated database \(HYPERDRIVE_ENTERPRISE_1\)/);

	const recorded = async (where: "main" | "dedicated") => {
		const sql = "SELECT array_agg(filename ORDER BY filename) AS names FROM schema_migrations";
		const rows = where === "main" ? await asOwner<{ names: string[] }>(sql) : await inDedicated<{ names: string[] }>(sql, [], "none");
		return rows[0]?.names;
	};
	expect(await recorded("dedicated")).toEqual(await recorded("main"));
	expect(await recorded("main")).toContain("0007_tenants.sql");
});

// Last, because it leaves a tenants row pointing at a binding that doesn't exist.
it("refuses a dedicated company whose binding is missing, and never falls back to the shared database", async () => {
	const lost = await connect();
	await setTenant(MAIN, lost.orgId, "dedicated", "HYPERDRIVE_ENTERPRISE_9");

	expect((await callTool(lost, "get_my_access", {})).structuredContent?.tier).toBe("dedicated");
	const read = await callTool(lost, "list_orders", {});
	expect(read.isError).toBe(true);
	expect(read.structuredContent).toBeUndefined();

	const write = await callTool(lost, "create_order", {
		customer: "Karachi Foods",
		orderDate: "2026-06-20",
		items: [{ product: "Basmati rice 5 kg", quantity: 1 }],
	});
	expect(write.isError).toBe(true);
	expect(await ordersIn("main", lost.orgId)).toBe(0);
});
