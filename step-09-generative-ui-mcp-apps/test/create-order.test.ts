import { exports } from "cloudflare:workers";
import pg from "pg";
import { expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company.ts";
import type { TenantContext } from "../src/tenant.ts";
import { createOrder } from "../src/orders.ts";
import { type Connection, connect } from "./connect.ts";
import { testEnv } from "./test-env.ts";

// create_order, called through /mcp as Claude or ChatGPT would. Carol's and
// Dave's companies each get the sample data (240 orders, SO-1001 to SO-1240).
// The checks read the database as the owner, not through the tools, so a
// tool can't mark its own homework.

const carol = await connect();
const dave = await connect();
await seedCompany(testEnv.TEST_OWNER_DATABASE_URL, carol.orgId, () => {});
await seedCompany(testEnv.TEST_OWNER_DATABASE_URL, dave.orgId, () => {});

interface ToolResult<T> {
	isError?: boolean;
	content: { type: string; text: string }[];
	structuredContent?: T;
}
interface Created {
	orderNo: string;
	orderDate: string;
	customer: string;
	lines: { lineNo: number; product: string; quantity: number; unitPrice: number; amount: number }[];
	total: number;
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

const create = (as: Connection, args: object) => callTool<Created>(as, "create_order", args);

/** A query as the owner, outside the Worker. */
async function owner<Row extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<Row[]> {
	const client = new pg.Client({ connectionString: testEnv.TEST_OWNER_DATABASE_URL });
	client.on("error", () => {});
	await client.connect();
	try {
		return (await client.query<Row>(sql, params)).rows;
	} finally {
		await client.end().catch(() => {});
	}
}

const orderCount = async (orgId: string) =>
	(await owner<{ orders: number; items: number }>(
		"SELECT (SELECT count(*) FROM orders WHERE org_id = $1)::int AS orders, (SELECT count(*) FROM order_items WHERE org_id = $1)::int AS items",
		[orgId],
	))[0];

const today = () => new Date().toISOString().slice(0, 10);

it("creates the order and every line, numbered after the company's last order, at today's list prices", async () => {
	const result = await create(carol, {
		customer: "Karachi Foods",
		items: [
			{ product: "Basmati rice 5 kg", quantity: 3 },
			{ product: "Black tea 950 g", quantity: 2 },
		],
	});
	expect(result.isError).toBeFalsy();
	const order = result.structuredContent;
	expect(order?.orderNo).toMatch(/^SO-\d+$/);
	expect(Number(order?.orderNo.slice(3))).toBeGreaterThan(1240);
	expect(order?.orderDate).toBe(today());
	expect(order?.customer).toBe("Karachi Foods");

	// What was saved, read as the owner: the price on each line is the product's list price.
	const saved = await owner<{ line_no: number; product: string; quantity: number; unit_price: string; list_price: string; customer: string }>(
		`SELECT i.line_no, pr.name AS product, i.quantity, i.unit_price::text, pr.list_price::text, cu.name AS customer
		 FROM orders AS o
		 JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
		 JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
		 JOIN products AS pr ON pr.org_id = i.org_id AND pr.product_id = i.product_id
		 WHERE o.org_id = $1 AND o.order_no = $2 ORDER BY i.line_no`,
		[carol.orgId, order?.orderNo],
	);
	expect(saved.map((l) => [l.line_no, l.product, l.quantity, l.customer])).toEqual([
		[1, "Basmati rice 5 kg", 3, "Karachi Foods"],
		[2, "Black tea 950 g", 2, "Karachi Foods"],
	]);
	expect(saved.every((l) => l.unit_price === l.list_price)).toBe(true);
	const total = saved.reduce((sum, l) => sum + l.quantity * Number(l.unit_price), 0);
	expect(order?.total).toBe(Math.round(total * 100) / 100);
	expect(result.content[0]?.text).toContain(`Created order ${order?.orderNo} for Karachi Foods`);

	// And list_orders finds it. (The sample data has orders dated later than
	// today, so it isn't simply the first order on the list.)
	const listed = await callTool<{ orders: { orderNo: string }[] }>(carol, "list_orders", { customer: "Karachi Foods", from: today(), to: today() });
	expect(listed.structuredContent?.orders.map((o) => o.orderNo)).toContain(order?.orderNo);
});

it("keeps the price paid when the catalogue price changes later", async () => {
	const { structuredContent: order } = await create(carol, { customer: "Quetta Traders", items: [{ product: "Desi ghee 1 kg", quantity: 1 }] });
	const paid = order?.lines[0]?.unitPrice;
	await owner("UPDATE products SET list_price = list_price * 2 WHERE org_id = $1 AND name = 'Desi ghee 1 kg'", [carol.orgId]);
	const [line] = await owner<{ unit_price: number }>(
		"SELECT i.unit_price::float8 AS unit_price FROM order_items i JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id WHERE o.org_id = $1 AND o.order_no = $2",
		[carol.orgId, order?.orderNo],
	);
	expect(line?.unit_price).toBe(paid);
});

it("matches the customer by name or email and products by name, in any case, and takes a past date", async () => {
	const [customer] = await owner<{ email: string }>("SELECT email FROM customers WHERE org_id = $1 AND name = 'Gulberg Organics'", [carol.orgId]);
	const byEmail = await create(carol, {
		customer: customer?.email.toUpperCase(),
		orderDate: "2026-06-15",
		items: [{ product: "GREEN TEA 25 BAGS", quantity: 4 }],
	});
	expect(byEmail.structuredContent?.customer).toBe("Gulberg Organics");
	expect(byEmail.structuredContent?.orderDate).toBe("2026-06-15");
	expect(byEmail.structuredContent?.lines[0]?.product).toBe("Green tea 25 bags");
});

it("gives every one of several orders created at once its own number", async () => {
	const results = await Promise.all(
		Array.from({ length: 5 }, () => create(carol, { customer: "Multan Daily Needs", items: [{ product: "Sella rice 10 kg", quantity: 1 }] })),
	);
	expect(results.every((r) => !r.isError)).toBe(true);
	const numbers = results.map((r) => Number(r.structuredContent?.orderNo.slice(3)));
	expect(new Set(numbers).size).toBe(5);
	// Consecutive: the lock made them take turns, so no number was skipped.
	const sorted = [...numbers].sort((a, b) => a - b);
	expect(sorted.at(-1)! - sorted[0]!).toBe(4);
});

// Errors the model can recover from, with nothing written --------------------------

it("refuses an unknown customer, writes nothing, and says what to do", async () => {
	const before = await orderCount(carol.orgId);
	const result = await create(carol, { customer: "Nobody Traders", items: [{ product: "Basmati rice 5 kg", quantity: 1 }] });
	expect(result.isError).toBe(true);
	expect(result.content[0]?.text).toContain('No customer named "Nobody Traders" was found in this company, so no order was created');
	expect(await orderCount(carol.orgId)).toEqual(before);
});

it("treats another company's customer exactly like one that doesn't exist", async () => {
	await owner("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Dave Only Store', 'dave-only@example.test', 'Lahore')", [dave.orgId]);
	const theirs = await create(carol, { customer: "Dave Only Store", items: [{ product: "Basmati rice 5 kg", quantity: 1 }] });
	const nobody = await create(carol, { customer: "Nowhere Store", items: [{ product: "Basmati rice 5 kg", quantity: 1 }] });
	expect(theirs.isError).toBe(true);
	// The same words, apart from the name the caller typed: nothing says the customer exists elsewhere.
	expect(theirs.content[0]?.text.replace("Dave Only Store", "X")).toBe(nobody.content[0]?.text.replace("Nowhere Store", "X"));
	// And it works for Dave, whose customer it is.
	expect((await create(dave, { customer: "Dave Only Store", items: [{ product: "Basmati rice 5 kg", quantity: 1 }] })).isError).toBeFalsy();
});

it("asks which customer when a name matches more than one, and accepts the email", async () => {
	await owner("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Twin Mart', 'twin-a@example.test', 'Lahore'), ($1, 'Twin Mart', 'twin-b@example.test', 'Multan')", [carol.orgId]);
	const ambiguous = await create(carol, { customer: "twin mart", items: [{ product: "Basmati rice 5 kg", quantity: 1 }] });
	expect(ambiguous.isError).toBe(true);
	expect(ambiguous.content[0]?.text).toContain("twin-a@example.test");
	expect(ambiguous.content[0]?.text).toContain("twin-b@example.test");
	const chosen = await create(carol, { customer: "twin-b@example.test", items: [{ product: "Basmati rice 5 kg", quantity: 1 }] });
	expect(chosen.structuredContent?.customer).toBe("Twin Mart");
});

it("names every unknown product, and writes nothing", async () => {
	const before = await orderCount(carol.orgId);
	const result = await create(carol, {
		customer: "Karachi Foods",
		items: [
			{ product: "Basmati rice 5 kg", quantity: 1 },
			{ product: "Moon cheese", quantity: 1 },
			{ product: "rice", quantity: 1 },
		],
	});
	expect(result.isError).toBe(true);
	expect(result.content[0]?.text).toContain('"Moon cheese", "rice"');
	expect(await orderCount(carol.orgId)).toEqual(before);
});

it.each([
	["a future date", { orderDate: "2099-01-01" }, "in the future"],
	["a product on two lines", { items: [{ product: "Basmati rice 5 kg", quantity: 1 }, { product: "basmati RICE 5 kg", quantity: 2 }] }, "more than one line"],
])("refuses %s with advice, and writes nothing", async (_what, change, advice) => {
	const before = await orderCount(carol.orgId);
	const result = await create(carol, { customer: "Karachi Foods", items: [{ product: "Basmati rice 5 kg", quantity: 1 }], ...change });
	expect(result.isError).toBe(true);
	expect(result.content[0]?.text).toContain(advice);
	expect(await orderCount(carol.orgId)).toEqual(before);
});

it.each([
	["no lines", { items: [] }],
	["51 lines", { items: Array.from({ length: 51 }, (_, i) => ({ product: `P${i}`, quantity: 1 })) }],
	["a quantity of 0", { items: [{ product: "Basmati rice 5 kg", quantity: 0 }] }],
	["a part unit", { items: [{ product: "Basmati rice 5 kg", quantity: 1.5 }] }],
	["a price from the model", { items: [{ product: "Basmati rice 5 kg", quantity: 1, unitPrice: 1 }] }],
	["a company ID", { orgId: "demo" }],
	["an empty customer", { customer: "  " }],
	["a date that isn't a date", { orderDate: "tomorrow" }],
])("refuses %s before touching the database", async (_what, change) => {
	const result = await create(carol, { customer: "Karachi Foods", items: [{ product: "Basmati rice 5 kg", quantity: 1 }], ...change });
	expect(result.isError).toBe(true);
});

// One transaction ---------------------------------------------------------------------

it("rolls back the whole order when a line fails after the order row was written", async () => {
	// Called directly, skipping the tool's schema, to force a failure that only
	// the database catches: quantity 0 breaks order_items' CHECK, after the
	// orders row is already inserted in the same transaction.
	const caller: TenantContext = { userId: carol.userId, orgId: carol.orgId, role: "owner", clientId: "test", scopes: ["sales"], tier: "shared", database: "HYPERDRIVE", requestId: "test-request" };
	const before = await orderCount(carol.orgId);
	const [{ next } = { next: "" }] = await owner<{ next: string }>(
		"SELECT 'SO-' || (max(substring(order_no FROM 4)::bigint) + 1) AS next FROM orders WHERE org_id = $1",
		[carol.orgId],
	);

	await expect(
		createOrder(caller, {
			customer: "Karachi Foods",
			orderDate: today(),
			items: [
				{ product: "Basmati rice 5 kg", quantity: 2 },
				{ product: "Black tea 950 g", quantity: 0 },
			],
		}),
	).rejects.toThrow(/check constraint/);

	expect(await orderCount(carol.orgId)).toEqual(before);
	expect(await owner("SELECT 1 FROM orders WHERE org_id = $1 AND order_no = $2", [carol.orgId, next])).toEqual([]);
});
