import pg from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { testEnv } from "./test-env.ts";
import type { TenantContext } from "../src/tenant.ts";
import { companyQuery } from "../src/db.ts";

// The schema, the data and the company rules, against the real Postgres
// database this test run created and migrated (test/pg-databases.ts). Other
// test files use the same database at the same time, so these tests only read
// the demo company's rows, and anything they write is rolled back or belongs
// to a company made up for the test.

afterEach(() => vi.restoreAllMocks());

/** Runs `work` in a transaction that is always rolled back, so nothing it writes is kept. */
async function inRolledBackTransaction(work: (client: pg.Client) => Promise<void>): Promise<void> {
	const client = new pg.Client({ connectionString: testEnv.TEST_OWNER_DATABASE_URL });
	client.on("error", () => {});
	await client.connect();
	try {
		await client.query("BEGIN");
		await work(client);
	} finally {
		await client.query("ROLLBACK").catch(() => {});
		await client.end().catch(() => {});
	}
}

/** Expects one statement to be refused by the named constraint. A savepoint lets the transaction go on. */
async function expectRefused(client: pg.Client, sql: string, constraint: string): Promise<void> {
	await client.query("SAVEPOINT attempt");
	await expect(client.query(sql)).rejects.toMatchObject({ constraint });
	await client.query("ROLLBACK TO SAVEPOINT attempt");
}

const callerIn = (orgId: string): TenantContext => ({ userId: "test-user", orgId, role: "owner", clientId: "test-client", scopes: ["sales"], tier: "shared", database: "HYPERDRIVE", requestId: "test-request" });

const demo = callerIn("demo");

// The data -----------------------------------------------------------------

it("loads the demo company's sales into the five normalized tables", async () => {
	const [counts] = await companyQuery(
		demo,
		`SELECT (SELECT count(*) FROM customers WHERE org_id = $1)::int AS customers,
		        (SELECT count(*) FROM categories WHERE org_id = $1)::int AS categories,
		        (SELECT count(*) FROM products WHERE org_id = $1)::int AS products,
		        (SELECT count(*) FROM orders WHERE org_id = $1)::int AS orders,
		        (SELECT count(*) FROM order_items WHERE org_id = $1)::int AS items`,
	);
	expect(counts).toEqual({ customers: 12, categories: 7, products: 11, orders: 240, items: 480 });
});

it("keeps every rupee and every unit from the flat sheet through 1NF to 3NF", async () => {
	const [totals] = await companyQuery(
		demo,
		`SELECT (SELECT sum(unit_price * quantity) FROM staging.order_lines_1nf WHERE org_id = $1)::text AS revenue_1nf,
		        (SELECT sum(unit_price * quantity) FROM order_items WHERE org_id = $1)::text AS revenue_3nf,
		        (SELECT sum(quantity) FROM staging.order_lines_1nf WHERE org_id = $1)::int AS units_1nf,
		        (SELECT sum(quantity) FROM order_items WHERE org_id = $1)::int AS units_3nf`,
	);
	expect(totals).toEqual({ revenue_1nf: "5335718.00", revenue_3nf: "5335718.00", units_1nf: 2992, units_3nf: 2992 });
});

it("splits an order crammed into one row into one line per product (1NF)", async () => {
	const lines = await companyQuery(
		demo,
		`SELECT i.line_no, p.name, i.quantity, i.unit_price::text AS unit_price
		 FROM orders AS o
		 JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
		 JOIN products AS p ON p.org_id = i.org_id AND p.product_id = i.product_id
		 WHERE o.org_id = $1 AND o.order_no = 'SO-1027'
		 ORDER BY i.line_no`,
	);
	expect(lines).toEqual([
		{ line_no: 1, name: "Extra virgin olive oil 1 L", quantity: 10, unit_price: "3400.00" },
		{ line_no: 2, name: "Desi ghee 1 kg", quantity: 7, unit_price: "2350.00" },
		{ line_no: 3, name: "Black tea 950 g", quantity: 4, unit_price: "1890.00" },
	]);
});

it("stores each customer's city once (3NF), so Al-Madina Grocers has one city", async () => {
	const rows = await companyQuery(demo, "SELECT city FROM customers WHERE org_id = $1 AND name = 'Al-Madina Grocers'");
	expect(rows).toEqual([{ city: "Islamabad" }]);
});

it("keeps the price paid on each line, even though the catalogue price has gone up", async () => {
	const [prices] = await companyQuery(
		demo,
		`SELECT p.list_price::text AS list_price, min(i.unit_price)::text AS lowest_paid, max(i.unit_price)::text AS highest_paid
		 FROM products AS p JOIN order_items AS i ON i.org_id = p.org_id AND i.product_id = p.product_id
		 WHERE p.org_id = $1 AND p.name = 'Basmati rice 5 kg'
		 GROUP BY p.list_price`,
	);
	expect(prices).toEqual({ list_price: "1566.00", lowest_paid: "1450.00", highest_paid: "1566.00" });
});

// The constraints ------------------------------------------------------------

it("refuses a row that points at another company's row", async () => {
	await inRolledBackTransaction(async (client) => {
		await client.query("INSERT INTO customers (org_id, name, email, city) VALUES ('other_co', 'Other Shop', 'shop@other.pk', 'Lahore')");
		await expectRefused(
			client,
			`INSERT INTO orders (org_id, order_no, customer_id, order_date)
			 SELECT 'demo', 'SO-9999', customer_id, DATE '2026-12-31' FROM customers WHERE org_id = 'other_co'`,
			"orders_org_id_customer_id_fkey",
		);
	});
});

it.each([
	["a quantity of zero", "INSERT INTO order_items VALUES ('demo', 1, 99, 1, 0, 100)", "order_items_quantity_check"],
	["a negative price", "INSERT INTO order_items VALUES ('demo', 1, 99, 1, 1, -5)", "order_items_unit_price_check"],
	["a second customer with the same email", "INSERT INTO customers (org_id, name, email, city) VALUES ('demo', 'Copy', 'buying@karachifoods.pk', 'Karachi')", "customers_org_id_email_key"],
	["an email that isn't one", "INSERT INTO customers (org_id, name, email, city) VALUES ('demo', 'X', 'not-an-email', 'Karachi')", "customers_email_check"],
	["a blank customer name", "INSERT INTO customers (org_id, name, email, city) VALUES ('demo', '  ', 'blank@shop.pk', 'Karachi')", "customers_name_check"],
	["an order number used twice", "INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ('demo', 'SO-1001', 1, '2026-12-31')", "orders_org_id_order_no_key"],
	["a badly formed order number", "INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ('demo', '1001', 1, '2026-12-31')", "orders_order_no_check"],
	["a company ID with a colon", "INSERT INTO categories (org_id, name) VALUES ('demo:other', 'X')", "categories_org_id_check"],
	["deleting a product that has been sold", "DELETE FROM products WHERE org_id = 'demo' AND product_id = 1", "order_items_org_id_product_id_fkey"],
])("refuses %s", async (_label, sql, constraint) => {
	await inRolledBackTransaction((client) => expectRefused(client, sql, constraint));
});

it("lets two companies sell to the same shop, because uniqueness is per company", async () => {
	await inRolledBackTransaction(async (client) => {
		await client.query("INSERT INTO customers (org_id, name, email, city) VALUES ('other_co', 'Karachi Foods', 'buying@karachifoods.pk', 'Karachi')");
	});
});

it("deletes an order's lines with the order", async () => {
	await inRolledBackTransaction(async (client) => {
		const deleted = await client.query<{ order_id: string }>(
			"DELETE FROM orders WHERE org_id = 'demo' AND order_no = 'SO-1027' RETURNING order_id",
		);
		const orderId = deleted.rows[0]?.order_id;
		expect(orderId).toBeDefined();
		const { rows } = await client.query("SELECT count(*)::int AS lines FROM order_items WHERE org_id = 'demo' AND order_id = $1", [orderId]);
		expect(rows).toEqual([{ lines: 0 }]);
	});
});

// companyQuery and the connection ----------------------------------------------

it("scopes companyQuery to the caller's company: another company sees none of the demo rows", async () => {
	const sql = "SELECT count(*)::int AS orders FROM orders WHERE org_id = $1";
	expect(await companyQuery(demo, sql)).toEqual([{ orders: 240 }]);
	expect(await companyQuery(callerIn(`company_${crypto.randomUUID().slice(0, 8)}`), sql)).toEqual([{ orders: 0 }]);
});

it("passes the caller's company as $1 and the tool's own values after it, so a value can't replace the company", async () => {
	const rows = await companyQuery(demo, "SELECT $1::text AS company, $2::text AS value", ["other_co"]);
	expect(rows).toEqual([{ company: "demo", value: "other_co" }]);
});

it("logs a dropped connection by its code only, instead of crashing, and fails the query normally", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	// The server ends this very connection, as a Neon restart would.
	await expect(companyQuery(demo, "SELECT pg_terminate_backend(pg_backend_pid()), $1::text")).rejects.toThrow();
	const logged = log.mock.calls.map((call) => call.join(" ")).filter((line) => line.includes("db_connection_error"));
	expect(logged.length).toBeGreaterThan(0);
	// A code, never the message: messages can name hosts or values.
	expect(logged.every((line) => /^\{"event":"db_connection_error","code":"[^"]+"\}$/.test(line))).toBe(true);
	// The next call opens a new connection and works.
	expect(await companyQuery(demo, "SELECT 1 AS ok, $1::text AS company")).toEqual([{ ok: 1, company: "demo" }]);
});
