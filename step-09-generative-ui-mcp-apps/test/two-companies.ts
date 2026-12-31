import { exports } from "cloudflare:workers";
import pg from "pg";
import { expect } from "vitest";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { type Connection, connect } from "./connect.ts";
import { A_POLICIES, B_POLICIES, B_POLICY_MARKER, BAIT_DESCRIPTION, DISCOUNT_QUESTION, loadPolicies } from "./policy-fixture.ts";
import { testEnv } from "./test-env.ts";

// Shared by the data matrix (data-matrix.test.ts) and the query check
// (query-check.test.ts): two companies with the same sample data, Alice's (A)
// and Bob's (B), plus a few rows only B has. Anything of B's that reaches A,
// a marker or an extra order in a count, is a leak.

/** Strings only B's rows contain. None may ever appear in anything A gets back. */
export const B_MARKERS = ["Bravo Secret Mart", "bravo-secret@example.test", "Bravo City", "Bravo secret spice", "SO-9001", "777777", B_POLICY_MARKER, BAIT_DESCRIPTION, "BRV-SEC-01"];

export interface ToolResult {
	isError?: boolean;
	content: { type: string; text: string }[];
	// any: each tool returns its own shape, and the checks in TOOL_CALLS read only what they need.
	structuredContent?: any;
}

export async function callTool(as: Connection, name: string, args: object): Promise<ToolResult> {
	const response = await exports.default.fetch("http://localhost/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Host: "localhost",
			Authorization: `Bearer ${as.token}`,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
	});
	expect(response.status).toBe(200);
	const body = await response.text();
	const data = body.split("\n").find((line) => line.startsWith("data: "));
	return (JSON.parse(data?.slice("data: ".length) ?? body) as { result: ToolResult }).result;
}

/** A query as the owner, outside the Worker, with `company` set for the transaction when given. */
export async function asOwner<Row extends pg.QueryResultRow>(sql: string, params: unknown[] = [], company?: string): Promise<Row[]> {
	const client = new pg.Client({ connectionString: testEnv.TEST_OWNER_DATABASE_URL });
	client.on("error", () => {});
	await client.connect();
	try {
		await client.query("BEGIN");
		if (company) await client.query("SELECT set_config('app.tenant_id', $1, true)", [company]);
		const { rows } = await client.query<Row>(sql, params);
		await client.query("COMMIT");
		return rows;
	} finally {
		await client.end().catch(() => {});
	}
}

export interface TwoCompanies {
	a: Connection;
	b: Connection;
}

export async function setUpTwoCompanies(): Promise<TwoCompanies> {
	const [a, b] = await Promise.all([connect(), connect()]);
	await seedCompany(testEnv.TEST_OWNER_DATABASE_URL, a.orgId, () => {});
	await seedCompany(testEnv.TEST_OWNER_DATABASE_URL, b.orgId, () => {});
	// B's own rows: a customer, a product and an order A has nothing like, in
	// every business table, written with B's company set as the policies require.
	await asOwner(
		`WITH cu AS (
		   INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Bravo Secret Mart', 'bravo-secret@example.test', 'Bravo City')
		   RETURNING customer_id),
		 pr AS (
		   INSERT INTO products (org_id, category_id, name, list_price)
		   SELECT $1, min(category_id), 'Bravo secret spice', 999 FROM categories WHERE org_id = $1
		   RETURNING product_id),
		 o AS (
		   INSERT INTO orders (org_id, order_no, customer_id, order_date) SELECT $1, 'SO-9001', customer_id, '2026-06-15' FROM cu
		   RETURNING order_id),
		 i AS (
		   INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
		   SELECT $1, o.order_id, 1, pr.product_id, 7, 999 FROM o, pr RETURNING 1)
		 INSERT INTO staging.flat_sales (org_id, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
		 VALUES ($1, 'SO-9001', '2026-06-15', 'Bravo Secret Mart', 'bravo-secret@example.test', 'Bravo City', 'Bravo secret spice', 'Spices', '999.00', '7')`,
		[b.orgId],
		b.orgId,
	);
	// B's own settings. A has none, so A must get the defaults, never B's.
	await asOwner(
		"INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'USD', 1, 777777, 'test')",
		[b.orgId],
		b.orgId,
	);
	// Each company's policies, and B's secret product described as bait: if A's
	// product search ever reached B's rows, it would be A's best match.
	await asOwner("UPDATE products SET description = $2, sku = 'BRV-SEC-01' WHERE org_id = $1 AND name = 'Bravo secret spice'", [b.orgId, BAIT_DESCRIPTION], b.orgId);
	await loadPolicies(testEnv.TEST_OWNER_DATABASE_URL, a.orgId, A_POLICIES);
	await loadPolicies(testEnv.TEST_OWNER_DATABASE_URL, b.orgId, B_POLICIES);
	return { a, b };
}

/**
 * Every tool, called as A, each with a check that A got its own data: the
 * exact numbers A's company has (240 orders, 12 customers). Leaked rows from
 * B or anyone else would change them; a query that saw nothing (one run
 * outside forTenant, say) would too.
 */
export const TOOL_CALLS: { tool: string; args: object; ownData: (r: ToolResult, a: Connection) => void }[] = [
	{ tool: "get_my_access", args: {}, ownData: (r, a) => expect(JSON.stringify(r)).toContain(a.orgId) },
	{ tool: "list_company_members", args: {}, ownData: (r) => expect(r.structuredContent?.members).toHaveLength(1) },
	{
		tool: "list_my_companies",
		args: {},
		ownData: (r, a) => expect(r.structuredContent?.companies).toEqual([expect.objectContaining({ companyId: a.orgId, current: true })]),
	},
	{
		tool: "get_company_settings",
		args: {},
		ownData: (r) => expect(r.structuredContent).toEqual({ currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: null }),
	},
	{
		tool: "describe_schema",
		args: {},
		ownData: (r) =>
			expect(r.structuredContent?.tables.map((t: { rowsInYourCompany: number }) => t.rowsInYourCompany)).toEqual([12, 7, 11, 240, 480, 474]),
	},
	...[
		"monthly_revenue",
		"top_products",
		"top_customers",
		"revenue_by_category",
		"revenue_by_city",
		"average_order_value",
		"largest_orders",
		"price_changes",
		"inactive_customers",
		"slow_movers",
	].map((question) => ({
		tool: "answer_business_question",
		args: { question, limit: 50 },
		ownData: (r: ToolResult) => {
			expect(r.isError).toBeFalsy();
			if (question === "average_order_value") expect(r.structuredContent?.rows[0]?.orders).toBe(240);
			if (question === "top_customers") expect(r.structuredContent?.rows).toHaveLength(12);
			if (question === "top_products") expect(r.structuredContent?.rows).toHaveLength(11);
		},
	})),
	...["customer_cities", "revenue_by_customer", "product_catalogue", "order_lines"].map((question) => ({
		tool: "compare_designs",
		args: { question },
		ownData: (r: ToolResult) => {
			expect(r.isError).toBeFalsy();
			expect(r.structuredContent?.normalized.length).toBeGreaterThan(0);
		},
	})),
	{ tool: "list_orders", args: { pageSize: 50 }, ownData: (r) => expect(r.structuredContent?.totalMatching).toBe(240) },
	{ tool: "list_orders", args: { customer: "Bravo" }, ownData: (r) => expect(r.structuredContent?.totalMatching).toBe(0) },
	...["month", "product", "customer"].map((groupBy) => ({
		tool: "get_sales_summary",
		args: { groupBy, limit: 50 },
		ownData: (r: ToolResult) => {
			expect(r.structuredContent?.totals.orders).toBe(240);
			if (groupBy === "customer") expect(r.structuredContent?.groupsTotal).toBe(12);
		},
	})),
	{
		tool: "search_sales_policy",
		args: { question: DISCOUNT_QUESTION },
		ownData: (r) => {
			expect(r.structuredContent?.passages[0]?.citation).toBe("Discounts, line 1");
			expect(r.structuredContent?.passages[0]?.content).toContain("10%");
		},
	},
	// A asks about B's secret rule in B's own words: A has nothing like it, so the search abstains.
	{ tool: "search_sales_policy", args: { question: "Bravo secret festival markup Friday" }, ownData: (r) => expect(r.structuredContent?.abstained).toBe(true) },
	{
		tool: "find_products",
		args: { description: "oil for deep frying samosas" },
		ownData: (r) => expect(r.structuredContent?.products[0]?.name).toBe("Sunflower cooking oil 5 L"),
	},
	// B's product code, asked for by A: search by words must not cross companies either.
	{ tool: "find_products", args: { description: "Is BRV-SEC-01 in stock?" }, ownData: (r) => expect(r.structuredContent?.abstained).toBe(true) },
	{ tool: "find_products", args: { description: "OIL-SUN-5L" }, ownData: (r) => expect(r.structuredContent?.products[0]?.sku).toBe("OIL-SUN-5L") },
	{
		// A writes a document of its own. With row-level security bypassed (the query check), only org_id = $1 keeps it A's.
		tool: "add_policy_document",
		args: { documentId: "delivery", text: "# Delivery\n1. Orders before noon are delivered the next day." },
		ownData: (r) => expect(["added", "unchanged"]).toContain(r.structuredContent?.status),
	},
	{
		// The order form's pickers: A's 12 customers and 11 products, and nothing of B's.
		tool: "open_order_form",
		args: {},
		ownData: (r) => {
			expect(r.structuredContent?.customers).toHaveLength(12);
			expect(r.structuredContent?.products).toHaveLength(11);
		},
	},
	{
		// B's customer is "not found" for A, in the very words used for a customer nobody has.
		tool: "create_order",
		args: { customer: "Bravo Secret Mart", items: [{ product: "Basmati rice 5 kg", quantity: 1 }] },
		ownData: (r) =>
			expect(r.content[0]?.text).toBe(
				'No customer named "Bravo Secret Mart" was found in this company, so no order was created. Check the exact name with the user (list_orders shows customer names), then try again.',
			),
	},
	{
		tool: "create_order",
		args: { customer: "Karachi Foods", items: [{ product: "Bravo secret spice", quantity: 1 }] },
		ownData: (r) => expect(r.content[0]?.text).toContain('aren\'t in this company\'s catalogue, so no order was created: "Bravo secret spice"'),
	},
];

/** Everything A got back, with A's own typing removed (create_order repeats the names A asked for). */
export function leakedMarkers(result: ToolResult, args: object): string[] {
	let text = JSON.stringify(result);
	for (const typed of JSON.stringify(args).match(/"[^"]*"/g) ?? []) text = text.replaceAll(typed.slice(1, -1), "");
	return B_MARKERS.filter((marker) => text.includes(marker));
}
