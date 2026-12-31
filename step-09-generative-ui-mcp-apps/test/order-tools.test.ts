import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company.ts";
import type { TenantContext } from "../src/tenant.ts";
import { companyQuery } from "../src/db.ts";
import { type Connection, connect } from "./connect.ts";
import { testEnv } from "./test-env.ts";

// list_orders and get_sales_summary, called through /mcp as Claude or ChatGPT
// would. Alice's company gets the sample data (240 orders in 2026); Bob's is
// empty. As in sales-tools.test.ts, expected answers come from the 1NF lines
// (staging.order_lines_1nf), not the tables the tools read.

const alice = await connect();
const bob = await connect();
await seedCompany(testEnv.TEST_OWNER_DATABASE_URL, alice.orgId, () => {});

interface ToolResult<T> {
	isError?: boolean;
	content: { type: string; text: string }[];
	structuredContent?: T;
}
type Row = Record<string, string | number | null>;
interface OrdersPage {
	orders: { orderNo: string; orderDate: string; customer: string; city: string; lines: number; units: number; value: number }[];
	totalMatching: number;
	nextCursor: string | null;
}
interface Summary {
	groups: Row[];
	groupsShown: number;
	groupsTotal: number;
	totals: { orders: number; units: number; revenue: number };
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

const list = (as: Connection, args: object) => callTool<OrdersPage>(as, "list_orders", args);
const summarise = (as: Connection, args: object) => callTool<Summary>(as, "get_sales_summary", args);

/** Every page, following nextCursor, as the model would. */
async function allPages(args: object): Promise<OrdersPage["orders"][]> {
	const pages: OrdersPage["orders"][] = [];
	let cursor: string | undefined;
	do {
		const result = await list(alice, { ...args, ...(cursor && { cursor }) });
		expect(result.isError).toBeFalsy();
		pages.push(result.structuredContent?.orders ?? []);
		cursor = result.structuredContent?.nextCursor ?? undefined;
	} while (cursor);
	return pages;
}

/** The oracle: the demo company's 1NF lines. Alice's company is an exact copy. */
const oracle = (sql: string, params: unknown[] = []) =>
	companyQuery<Row>({ userId: "oracle", orgId: "demo", role: "owner", clientId: "oracle", scopes: [], tier: "shared", database: "HYPERDRIVE", requestId: "test-request" } satisfies TenantContext, sql, params);

// list_orders --------------------------------------------------------------------

it("pages through all 240 orders, newest first, with none skipped or repeated", async () => {
	const pages = await allPages({ pageSize: 50 });
	expect(pages.map((page) => page.length)).toEqual([50, 50, 50, 50, 40]);
	const orders = pages.flat();
	expect(new Set(orders.map((o) => o.orderNo)).size).toBe(240);
	const dates = orders.map((o) => o.orderDate);
	expect(dates).toEqual([...dates].sort().reverse());
});

it("gives each order the value and lines the oracle does", async () => {
	const first = await list(alice, { pageSize: 5 });
	expect(first.structuredContent?.totalMatching).toBe(240);
	const page = first.structuredContent?.orders ?? [];
	const expected = await oracle(
		`SELECT order_no AS "orderNo", count(*)::int AS lines, sum(quantity)::int AS units, round(sum(unit_price * quantity), 2)::float8 AS value
		 FROM staging.order_lines_1nf WHERE org_id = $1 AND order_no = ANY($2::text[]) GROUP BY order_no`,
		[page.map((o) => o.orderNo)],
	);
	expect(page.map(({ orderNo, lines, units, value }) => ({ orderNo, lines, units, value }))).toEqual(
		page.map((o) => expected.find((row) => row.orderNo === o.orderNo)),
	);
	expect(first.content[0]?.text).toContain("240 orders, newest first");
	expect(first.content[0]?.text).toContain(first.structuredContent?.nextCursor ?? "missing cursor");
});

it("filters by part of a customer's name, in any case", async () => {
	const orders = (await allPages({ customer: "KARACHI foods", pageSize: 50 })).flat();
	const [expected] = await oracle(
		"SELECT count(DISTINCT order_no)::int AS n FROM staging.order_lines_1nf WHERE org_id = $1 AND customer_name = 'Karachi Foods'",
	);
	expect(orders.length).toBe(expected?.n);
	expect(new Set(orders.map((o) => o.customer))).toEqual(new Set(["Karachi Foods"]));
});

it("filters by product: orders with at least one matching line", async () => {
	const result = await list(alice, { product: "rice", pageSize: 1 });
	const [expected] = await oracle(
		"SELECT count(DISTINCT order_no)::int AS n FROM staging.order_lines_1nf WHERE org_id = $1 AND product_name ILIKE '%rice%'",
	);
	expect(result.structuredContent?.totalMatching).toBe(expected?.n);
	expect(result.structuredContent?.totalMatching).toBeLessThan(240);
});

it("filters by an inclusive date range, and combines filters", async () => {
	const march = (await allPages({ from: "2026-03-01", to: "2026-03-31" })).flat();
	const [expected] = await oracle(
		"SELECT count(DISTINCT order_no)::int AS n FROM staging.order_lines_1nf WHERE org_id = $1 AND order_date BETWEEN '2026-03-01' AND '2026-03-31'",
	);
	expect(march.length).toBe(expected?.n);
	expect(march.every((o) => o.orderDate >= "2026-03-01" && o.orderDate <= "2026-03-31")).toBe(true);

	const both = await list(alice, { from: "2026-03-01", to: "2026-03-31", product: "tea" });
	expect(both.structuredContent?.totalMatching).toBeLessThanOrEqual(march.length);
});

it("takes % and _ literally, not as wildcards", async () => {
	for (const customer of ["%", "_"]) {
		const result = await list(alice, { customer });
		expect(result.structuredContent?.totalMatching).toBe(0);
		expect(result.content[0]?.text).toContain("No orders for customers matching");
	}
});

it("refuses a cursor made for other filters, or a damaged one, with advice to start again", async () => {
	const first = await list(alice, { pageSize: 10 });
	const cursor = first.structuredContent?.nextCursor ?? "";
	for (const args of [{ cursor, customer: "mart" }, { cursor: "not-a-cursor" }, { cursor: `${cursor}x` }]) {
		const result = await list(alice, args);
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("no cursor to start from the first page");
	}
});

it("refuses a backwards date range with advice", async () => {
	const range = { from: "2026-06-01", to: "2026-01-01" };
	for (const [tool, args] of [["list_orders", range], ["get_sales_summary", { groupBy: "month", ...range }]] as const) {
		const result = await callTool(alice, tool, args);
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("backwards");
	}
});

it("keeps a full page small enough for the model's context", async () => {
	const result = await list(alice, { pageSize: 50 });
	// 50 orders as a text table plus the same as JSON: a few thousand tokens at most.
	expect(result.content[0]?.text.length).toBeLessThan(6_000);
	expect(JSON.stringify(result.structuredContent).length).toBeLessThan(10_000);
});

it("keeps the largest page far below the hosts' cap, so the orders table always gets real data", async () => {
	// Claude cuts a tool result at about 150,000 characters and swaps in a
	// pointer instead, and the widget would then get no data. The skill's rule:
	// stay under 130,000. pageSize can't go above 50, so this is the worst case.
	const result = await list(alice, { pageSize: 50 });
	expect(result.structuredContent?.orders).toHaveLength(50);
	expect(JSON.stringify(result).length).toBeLessThan(130_000);
});

// get_sales_summary ------------------------------------------------------------

it("totals sales by month, adding up to the year's revenue", async () => {
	const { structuredContent: summary, content } = await summarise(alice, { groupBy: "month" });
	const [expected] = await oracle(
		"SELECT count(DISTINCT order_no)::int AS orders, round(sum(unit_price * quantity), 2)::float8 AS revenue FROM staging.order_lines_1nf WHERE org_id = $1",
	);
	expect(summary?.groupsShown).toBe(12);
	expect(summary?.groups.map((g) => g.month)).toEqual(Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`));
	expect(summary?.totals.orders).toBe(expected?.orders);
	expect(summary?.totals.revenue).toBe(expected?.revenue);
	const months = (summary?.groups ?? []).reduce((sum, g) => sum + Number(g.revenue), 0);
	expect(Math.round(months * 100) / 100).toBe(expected?.revenue);
	expect(content[0]?.text).toContain("| month | orders | units | revenue | share_percent |");
});

it("keeps the latest months when there are more than the limit, and says so", async () => {
	const { structuredContent: summary, content } = await summarise(alice, { groupBy: "month", limit: 3 });
	expect(summary?.groups.map((g) => g.month)).toEqual(["2026-10", "2026-11", "2026-12"]);
	expect(summary?.groupsTotal).toBe(12);
	expect(content[0]?.text).toContain("Showing 3 of 12 months (the latest)");
	// The range totals still count every order, not only the months shown.
	expect(summary?.totals.orders).toBe(240);
});

it("ranks products the way answer_business_question's top_products does", async () => {
	const { structuredContent: summary } = await summarise(alice, { groupBy: "product", limit: 3 });
	const expected = await oracle(
		`SELECT product_name AS product, category, sum(quantity)::int AS units, round(sum(unit_price * quantity), 2)::float8 AS revenue
		 FROM staging.order_lines_1nf WHERE org_id = $1 GROUP BY product_name, category ORDER BY revenue DESC, product LIMIT 3`,
	);
	expect(summary?.groups.map(({ product, category, units, revenue }) => ({ product, category, units, revenue }))).toEqual(expected);
	const [products] = await oracle("SELECT count(DISTINCT product_name)::int AS n FROM staging.order_lines_1nf WHERE org_id = $1");
	expect(summary?.groupsTotal).toBe(products?.n);
});

it("totals customers over a date range, with shares of that range's revenue", async () => {
	const { structuredContent: summary } = await summarise(alice, { groupBy: "customer", from: "2026-04-01", to: "2026-06-30", limit: 50 });
	const expected = await oracle(
		`SELECT customer_name AS customer, count(DISTINCT order_no)::int AS orders, round(sum(unit_price * quantity), 2)::float8 AS revenue
		 FROM staging.order_lines_1nf WHERE org_id = $1 AND order_date BETWEEN '2026-04-01' AND '2026-06-30'
		 GROUP BY customer_name ORDER BY revenue DESC, customer`,
	);
	expect(summary?.groups.map(({ customer, orders, revenue }) => ({ customer, orders, revenue }))).toEqual(expected);
	const shares = (summary?.groups ?? []).reduce((sum, g) => sum + Number(g.share_percent), 0);
	expect(shares).toBeGreaterThan(99.5);
	expect(shares).toBeLessThan(100.5);
});

it("says plainly when a range has no orders", async () => {
	const { structuredContent: summary, content } = await summarise(alice, { groupBy: "product", from: "2025-01-01", to: "2025-12-31" });
	expect(summary?.groups).toEqual([]);
	expect(content[0]?.text).toContain("No orders from 2025-01-01 to 2025-12-31");
});

// The company boundary ---------------------------------------------------------

it("shows Bob's empty company none of Alice's orders, even with Alice's cursor", async () => {
	const listed = await list(bob, {});
	expect(listed.structuredContent?.orders).toEqual([]);
	expect(listed.structuredContent?.totalMatching).toBe(0);
	expect(listed.content[0]?.text).toContain("This company has no sales data yet");

	// A cursor holds only a date and an order ID; the query still runs for Bob's company.
	const aliceCursor = (await list(alice, { pageSize: 5 })).structuredContent?.nextCursor;
	const withCursor = await list(bob, { cursor: aliceCursor });
	expect(withCursor.structuredContent?.orders ?? []).toEqual([]);

	const summary = await summarise(bob, { groupBy: "customer" });
	expect(summary.structuredContent?.groups).toEqual([]);
	expect(summary.content[0]?.text).toContain("This company has no sales data yet");
});

it.each([
	["list_orders", { pageSize: 51 }],
	["list_orders", { pageSize: 0 }],
	["list_orders", { from: "March 2026" }],
	["list_orders", { customer: "" }],
	["list_orders", { orgId: "demo" }],
	["get_sales_summary", { groupBy: "city" }],
	["get_sales_summary", { groupBy: "month", limit: 51 }],
	["get_sales_summary", { groupBy: "month", sql: "SELECT 1" }],
])("%s refuses input outside its schema (case %#)", async (tool, args) => {
	expect((await callTool(alice, tool, args)).isError).toBe(true);
});
