import { exports } from "cloudflare:workers";
import pg from "pg";
import { expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { type Connection, connect } from "./connect.ts";
import { testEnv } from "./test-env.ts";

// open_order_form, and the create_order call the order form makes when the
// user presses Create order. Erin's company gets the sample data. Expected
// values are read as the owner, outside the Worker.

const erin = await connect();
await seedCompany(testEnv.TEST_OWNER_DATABASE_URL, erin.orgId, () => {});

interface ToolResult<T> {
	isError?: boolean;
	content: { type: string; text: string }[];
	structuredContent?: T;
}
interface FormChoices {
	customers: { name: string; email: string; city: string }[];
	products: { name: string; sku: string | null; listPrice: number }[];
	customersTotal: number;
	productsTotal: number;
	today: string;
	prefill: { customer: string | null; items: { product: string; quantity: number }[] };
}
interface Created {
	orderNo: string;
	customer: string;
	lines: { product: string; quantity: number; unitPrice: number; amount: number }[];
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

const orderCount = async () => (await owner<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [erin.orgId]))[0]?.n;

it("lists the company's whole catalogue at its list prices, and creates nothing", async () => {
	const before = await orderCount();
	const { structuredContent: form, content, isError } = await callTool<FormChoices>(erin, "open_order_form", {});
	expect(isError).toBeFalsy();

	const products = await owner<{ name: string; list_price: string }>("SELECT name, list_price FROM products WHERE org_id = $1 ORDER BY name", [erin.orgId]);
	expect(form?.products.map((p) => [p.name, p.listPrice])).toEqual(products.map((p) => [p.name, Number(p.list_price)]));
	expect(form?.customers).toHaveLength(12);
	expect(form?.customersTotal).toBe(12);
	expect(form?.today).toBe(new Date().toISOString().slice(0, 10));
	expect(content[0]?.text).toContain("Nothing is created until the user presses Create order");
	// Opening the form is read-only.
	expect(await orderCount()).toBe(before);
});

it("passes what the user already said through to the form, as said", async () => {
	const prefill = { customer: "karachi foods", items: [{ product: "basmati RICE 5 kg", quantity: 3 }] };
	const { structuredContent: form } = await callTool<FormChoices>(erin, "open_order_form", prefill);
	// The form matches names to the catalogue itself (any case), so the tool echoes them unchanged.
	expect(form?.prefill).toEqual(prefill);
});

it("creates the order the form sends, at the prices the form showed", async () => {
	const { structuredContent: form } = await callTool<FormChoices>(erin, "open_order_form", {});
	const customer = form!.customers[0]!;
	const [first, second] = form!.products;
	const before = await orderCount();

	// Exactly what OrderForm.tsx sends: the customer's email, today's date, product names.
	const { structuredContent: order, isError } = await callTool<Created>(erin, "create_order", {
		customer: customer.email,
		orderDate: form!.today,
		items: [
			{ product: first!.name, quantity: 2 },
			{ product: second!.name, quantity: 5 },
		],
	});
	expect(isError).toBeFalsy();
	expect(order?.customer).toBe(customer.name);
	expect(order?.lines.map((l) => l.unitPrice)).toEqual([first!.listPrice, second!.listPrice]);
	// The total the user saw before pressing the button is the total saved.
	expect(order?.total).toBeCloseTo(2 * first!.listPrice + 5 * second!.listPrice, 2);
	expect(await orderCount()).toBe(before! + 1);
});
