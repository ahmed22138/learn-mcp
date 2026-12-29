import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { testEnv } from "./test-env.ts";
import { seedCompany } from "../scripts/seed-my-company.ts";
import type { TenantContext } from "../src/tenant.ts";
import { companyQuery } from "../src/db.ts";
import { type Connection, connect } from "./connect.ts";

// The three sales tools, called through /mcp exactly as Claude or ChatGPT
// would, against the run's own migrated Postgres database. Alice's company
// gets the sample data; Bob's company is left empty.
//
// Expected answers are worked out separately, from the 1NF table
// (staging.order_lines_1nf) rather than the normalized tables the tools read,
// so a wrong join in a tool's query shows up as a mismatch.

const alice = await connect();
const bob = await connect();
await seedCompany(testEnv.TEST_OWNER_DATABASE_URL, alice.orgId, () => {});

interface ToolResult<T> {
	isError?: boolean;
	content: { type: string; text: string }[];
	structuredContent?: T;
}
type Row = Record<string, string | number | null>;
interface Answer {
	question: string;
	year: number | null;
	rows: Row[];
	rowCount: number;
}

async function callTool<T>(as: Connection, name: string, args: object): Promise<ToolResult<T>> {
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
	return (JSON.parse(data?.slice("data: ".length) ?? body) as { result: ToolResult<T> }).result;
}

const ask = (as: Connection, args: object) => callTool<Answer>(as, "answer_business_question", args);

/**
 * The oracle: a query on the demo company's 1NF lines. Alice's company is an
 * exact copy of the demo company (the seed script copies the flat sheet and
 * the normalized tables, not the intermediate 1NF and 2NF tables), so the
 * answers must match.
 */
const oracle = (sql: string) =>
	companyQuery<Row>({ userId: "oracle", orgId: "demo", role: "owner", clientId: "oracle", scopes: [], tier: "shared", database: "HYPERDRIVE", requestId: "test-request" } satisfies TenantContext, sql);

// describe_schema --------------------------------------------------------------

it("describes every table, with keys that include the company, and the caller's row counts", async () => {
	const result = await callTool<{ tables: { table: string; rowsInYourCompany: number; primaryKey: string[]; foreignKeys: { columns: string[]; referencesTable: string }[]; uniqueKeys: string[][] }[] }>(
		alice,
		"describe_schema",
		{},
	);
	const tables = result.structuredContent?.tables ?? [];
	expect(tables.map((t) => [t.table, t.rowsInYourCompany])).toEqual([
		["public.customers", 12],
		["public.categories", 7],
		["public.products", 11],
		["public.orders", 240],
		["public.order_items", 480],
		["staging.flat_sales", 474],
	]);
	const orders = tables.find((t) => t.table === "public.orders");
	expect(orders?.primaryKey).toEqual(["org_id", "order_id"]);
	expect(orders?.uniqueKeys).toEqual([["org_id", "order_no"]]);
	expect(orders?.foreignKeys).toEqual([
		{ columns: ["org_id", "customer_id"], referencesTable: "public.customers", referencesColumns: ["org_id", "customer_id"] },
	]);
	expect(result.content[0]?.text).toContain("Foreign key: (org_id, customer_id) references public.customers (org_id, customer_id).");
});

it("describes one table when asked", async () => {
	const result = await callTool<{ tables: { table: string; columns: { name: string }[] }[] }>(alice, "describe_schema", { table: "order_items" });
	expect(result.structuredContent?.tables.map((t) => t.table)).toEqual(["public.order_items"]);
	expect(result.structuredContent?.tables[0]?.columns.map((c) => c.name)).toEqual(["org_id", "order_id", "line_no", "product_id", "quantity", "unit_price"]);
});

// answer_business_question -----------------------------------------------------

it("answers monthly_revenue with twelve months that add up to the year's revenue", async () => {
	const { structuredContent: answer, content } = await ask(alice, { question: "monthly_revenue", year: 2026 });
	const [expected] = await oracle("SELECT sum(unit_price * quantity)::float8 AS revenue FROM staging.order_lines_1nf WHERE org_id = $1");
	expect(answer?.rows).toHaveLength(12);
	const total = (answer?.rows ?? []).reduce((sum, row) => sum + Number(row.revenue), 0);
	expect(Math.round(total * 100) / 100).toBe(expected?.revenue);
	expect(content[0]?.text).toContain("| month | orders | revenue |");
});

it("answers top_products in the same order as the oracle", async () => {
	const { structuredContent: answer } = await ask(alice, { question: "top_products", limit: 3 });
	const expected = await oracle(
		`SELECT product_name AS product, category, sum(quantity)::int AS units, round(sum(unit_price * quantity), 2)::float8 AS revenue
		 FROM staging.order_lines_1nf WHERE org_id = $1 GROUP BY product_name, category ORDER BY revenue DESC, product LIMIT 3`,
	);
	expect(answer?.rows).toEqual(expected);
});

it("answers top_customers in the same order as the oracle", async () => {
	const { structuredContent: answer } = await ask(alice, { question: "top_customers", limit: 5 });
	const expected = await oracle(
		`SELECT customer_name AS customer, count(DISTINCT order_no)::int AS orders, round(sum(unit_price * quantity), 2)::float8 AS revenue
		 FROM staging.order_lines_1nf WHERE org_id = $1 GROUP BY customer_name ORDER BY revenue DESC, customer LIMIT 5`,
	);
	expect(answer?.rows.map(({ customer, orders, revenue }) => ({ customer, orders, revenue }))).toEqual(expected);
});

it("answers average_order_value from all 240 orders", async () => {
	const { structuredContent: answer } = await ask(alice, { question: "average_order_value" });
	expect(answer?.rows).toEqual([{ orders: 240, revenue: 5335718, average_order_value: 22232.16, average_lines_per_order: 2 }]);
});

it("answers price_changes with the price paid before and after July's rise", async () => {
	const { structuredContent: answer } = await ask(alice, { question: "price_changes" });
	expect(answer?.rows).toContainEqual({
		product: "Basmati rice 5 kg",
		list_price_today: 1566,
		lowest_price_paid: 1450,
		highest_price_paid: 1566,
		first_sale: expect.any(String),
		last_sale: expect.any(String),
	});
	// Sheer khurma sold once, at one price, so it isn't a price change.
	expect(answer?.rows.map((row) => row.product)).not.toContain("Sheer khurma mix 1 kg");
});

it("answers slow_movers with the product sold only once first", async () => {
	const { structuredContent: answer } = await ask(alice, { question: "slow_movers", limit: 1 });
	expect(answer?.rows).toEqual([{ product: "Sheer khurma mix 1 kg", category: "Seasonal", units: 5, revenue: 4750 }]);
});

it.each(["revenue_by_category", "revenue_by_city", "largest_orders", "inactive_customers"])("answers %s without an error", async (question) => {
	const result = await ask(alice, { question });
	expect(result.isError).toBeFalsy();
	expect(result.structuredContent?.rowCount).toBe(result.structuredContent?.rows.length);
});

it("says plainly when a year has no orders", async () => {
	const result = await ask(alice, { question: "top_products", year: 2025 });
	expect(result.structuredContent?.rows).toEqual([]);
	expect(result.content[0]?.text).toContain("no rows match");
});

// compare_designs --------------------------------------------------------------

const compare = (as: Connection, question: string) =>
	callTool<{ differences: string[]; anomaly: string; flatSheet: Row[]; normalized: Row[] }>(as, "compare_designs", { question });

it("finds the customer the flat sheet gives two cities, and names the update anomaly", async () => {
	const { structuredContent: result } = await compare(alice, "customer_cities");
	expect(result?.differences).toEqual([
		"Al-Madina Grocers: the flat sheet gives 2 cities (Islamabad, Rawalpindi); the customers table stores one, Islamabad.",
	]);
	expect(result?.anomaly).toMatch(/^Update anomaly/);
});

it("shows the flat sheet undercounting revenue for every customer with a crammed row", async () => {
	const { structuredContent: result } = await compare(alice, "revenue_by_customer");
	const crammed = await oracle(
		"SELECT DISTINCT customer_name FROM staging.flat_sales WHERE org_id = $1 AND product_name LIKE '%;%' ORDER BY 1",
	);
	expect(result?.differences).toHaveLength(crammed.length);
	for (const { customer_name } of crammed) expect(result?.differences.join("\n")).toContain(`${customer_name}: the flat sheet adds up to`);
});

it("counts 474 flat rows against 480 real order lines", async () => {
	const { structuredContent: result } = await compare(alice, "order_lines");
	expect(result?.differences).toEqual([
		"The flat sheet has 474 rows for 240 orders, but order_items has 480 lines for 240 orders: 4 flat row(s) each hold several products.",
	]);
});

it("finds the product names that are really lists, and the prices that changed", async () => {
	const { structuredContent: result } = await compare(alice, "product_catalogue");
	expect(result?.differences[0]).toBe("The flat sheet has 15 different product names; the products table has 11 products.");
	expect(result?.differences.filter((d) => d.includes("is a list of products"))).toHaveLength(4);
	expect(result?.differences.join("\n")).toContain("Basmati rice 5 kg: the flat sheet shows prices 1450.00, 1566.00");
});

// The company boundary and the inputs ---------------------------------------------

it("shows another company none of these sales: Bob's company is empty", async () => {
	const answer = await ask(bob, { question: "top_customers" });
	expect(answer.structuredContent?.rows).toEqual([]);
	expect(answer.content[0]?.text).toContain("This company has no sales data yet");

	const comparison = await compare(bob, "customer_cities");
	expect(comparison.structuredContent?.flatSheet).toEqual([]);

	const schema = await callTool<{ tables: { rowsInYourCompany: number }[] }>(bob, "describe_schema", {});
	expect(schema.structuredContent?.tables.map((t) => t.rowsInYourCompany)).toEqual([0, 0, 0, 0, 0, 0]);
});

it.each([
	["answer_business_question", { question: "SELECT * FROM orders" }],
	["answer_business_question", { question: "top_products", sql: "SELECT 1" }],
	["answer_business_question", { question: "top_products", limit: 51 }],
	["answer_business_question", { question: "top_products", year: "2026; DROP TABLE orders" }],
	["describe_schema", { table: "pg_user" }],
	["compare_designs", { question: "monthly_revenue" }],
	["compare_designs", { question: "customer_cities", company: "demo" }],
])("%s refuses input outside its fixed choices (case %#)", async (tool, args) => {
	expect((await callTool(alice, tool, args)).isError).toBe(true);
});
