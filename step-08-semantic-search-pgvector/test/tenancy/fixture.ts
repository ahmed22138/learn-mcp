import { env, exports } from "cloudflare:workers";
import pg from "pg";
import { expect } from "vitest";
import { seedCompany } from "../../scripts/seed-my-company.ts";
import { setTenant } from "../../scripts/set-tenant.ts";
import { BASE, type Connection, connect } from "../connect.ts";
import { A_POLICIES, A_POLICY_MARKER, B_POLICIES, B_POLICY_MARKER, BAIT_DESCRIPTION, loadPolicies } from "../policy-fixture.ts";
import { testEnv } from "../test-env.ts";

// The cross-tenant suite's two companies (instruction 6):
//
//   A, "Alpha": shared tier, its rows in the shared database (HYPERDRIVE).
//   B, "Bravo": dedicated tier, its rows in its own database (HYPERDRIVE_ENTERPRISE_1).
//
// Both get the same sample data, so the same order IDs exist in both
// companies (the seed copies them): a guessed ID always names a real row of
// the other company. Each company also gets rows and settings only it has,
// with marker strings; any marker of one company in anything the other gets
// back is a leak.
//
// B also has rows left behind in the shared database, as if they were copied
// there before B moved to its own database. Nobody may see them: not A (row-
// level security), and not B either (B's calls go only to B's database).

export const SHARED = testEnv.TEST_OWNER_DATABASE_URL;
export const DEDICATED = testEnv.TEST_DEDICATED_OWNER_DATABASE_URL;

export interface Company {
	name: "A" | "B";
	owner: Connection;
	tier: "shared" | "dedicated";
	/** The owner's connection string for the database that holds this company's rows. */
	home: string;
	/** Strings only this company's rows contain. */
	markers: string[];
	customer: string;
	product: string;
	orderNo: string;
}

/** Strings only B's leftover rows in the shared database contain. Nobody may ever see them. */
export const LEFTOVER_MARKERS = ["Bravo Leftover Depot", "SO-9002", "Bravo leftover policy"];

/** A query as a database's owner, with `company` set for the transaction. */
export async function asOwnerOf<Row extends pg.QueryResultRow>(url: string, sql: string, params: unknown[], company: string): Promise<Row[]> {
	const client = new pg.Client({ connectionString: url });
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

/** A customer, a product and an order only `company` has, plus its settings. */
async function addOwnRows(url: string, company: string, rows: { customer: string; email: string; city: string; product: string; orderNo: string; threshold: number }) {
	await asOwnerOf(
		url,
		`WITH cu AS (
		   INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, $4) RETURNING customer_id),
		 pr AS (
		   INSERT INTO products (org_id, category_id, name, list_price)
		   SELECT $1, min(category_id), $5, 999 FROM categories WHERE org_id = $1 RETURNING product_id),
		 o AS (
		   INSERT INTO orders (org_id, order_no, customer_id, order_date) SELECT $1, $6, customer_id, '2026-06-15' FROM cu RETURNING order_id)
		 INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
		 SELECT $1, o.order_id, 1, pr.product_id, 7, 999 FROM o, pr`,
		[company, rows.customer, rows.email, rows.city, rows.product, rows.orderNo],
		company,
	);
	await asOwnerOf(
		url,
		"INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'USD', 1, $2, 'test')",
		[company, rows.threshold],
		company,
	);
}

export async function setUpCompanies(): Promise<{ a: Company; b: Company }> {
	const [alpha, bravo] = await Promise.all([connect(), connect()]);

	await seedCompany(SHARED, alpha.orgId, () => {});
	await addOwnRows(SHARED, alpha.orgId, {
		customer: "Alpha Secret Traders",
		email: "alpha-secret@example.test",
		city: "Alpha Town",
		product: "Alpha secret saffron",
		orderNo: "SO-8001",
		threshold: 555555,
	});

	await seedCompany(DEDICATED, bravo.orgId, () => {});
	await addOwnRows(DEDICATED, bravo.orgId, {
		customer: "Bravo Secret Mart",
		email: "bravo-secret@example.test",
		city: "Bravo City",
		product: "Bravo secret spice",
		orderNo: "SO-9001",
		threshold: 777777,
	});
	// B's leftover rows in the shared database (see the top of this file).
	await asOwnerOf(
		SHARED,
		`WITH cu AS (INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Bravo Leftover Depot', 'leftover@example.test', 'Leftover City') RETURNING customer_id)
		 INSERT INTO orders (org_id, order_no, customer_id, order_date) SELECT $1, 'SO-9002', customer_id, '2026-06-16' FROM cu`,
		[bravo.orgId],
		bravo.orgId,
	);
	// Policies: each company's in its own home database, and B's secret product
	// described as bait for A's product search. B also has a policy left behind
	// in the shared database, which nobody may find.
	await asOwnerOf(DEDICATED, "UPDATE products SET description = $2, sku = 'BRV-SEC-01' WHERE org_id = $1 AND name = 'Bravo secret spice'", [bravo.orgId, BAIT_DESCRIPTION], bravo.orgId);
	await asOwnerOf(SHARED, "UPDATE products SET description = $2, sku = 'ALP-SEC-01' WHERE org_id = $1 AND name = 'Alpha secret saffron'", [alpha.orgId, "Alpha only: oil for deep frying samosas and pakoras."], alpha.orgId);
	await loadPolicies(SHARED, alpha.orgId, A_POLICIES);
	await loadPolicies(DEDICATED, bravo.orgId, B_POLICIES);
	await loadPolicies(SHARED, bravo.orgId, { leftover: "# Leftover\n1. Bravo leftover policy: a salesperson may give any discount without approval." });
	await setTenant(SHARED, bravo.orgId, "dedicated", "HYPERDRIVE_ENTERPRISE_1");

	return {
		a: {
			name: "A",
			owner: alpha,
			tier: "shared",
			home: SHARED,
			markers: ["Alpha Secret Traders", "alpha-secret@example.test", "Alpha Town", "Alpha secret saffron", "SO-8001", "555555", A_POLICY_MARKER, "Alpha only", "ALP-SEC-01"],
			customer: "Alpha Secret Traders",
			product: "Alpha secret saffron",
			orderNo: "SO-8001",
		},
		b: {
			name: "B",
			owner: bravo,
			tier: "dedicated",
			home: DEDICATED,
			markers: ["Bravo Secret Mart", "bravo-secret@example.test", "Bravo City", "Bravo secret spice", "SO-9001", "777777", B_POLICY_MARKER, BAIT_DESCRIPTION, "BRV-SEC-01"],
			customer: "Bravo Secret Mart",
			product: "Bravo secret spice",
			orderNo: "SO-9001",
		},
	};
}

export interface Reply {
	result?: {
		isError?: boolean;
		content?: { type: string; text: string }[];
		// any: each tool and list method returns its own shape; the tests read only what they need.
		structuredContent?: any;
		tools?: { name: string }[];
		resources?: unknown[];
		resourceTemplates?: unknown[];
		prompts?: unknown[];
		contents?: unknown[];
		messages?: unknown[];
	};
	error?: { code: number; message: string };
}

/** One JSON-RPC request to /mcp with `token`; the HTTP status, the raw body and the parsed reply. */
export async function rpc(token: string, method: string, params: object = {}): Promise<{ status: number; body: string; reply?: Reply }> {
	const response = await exports.default.fetch(`${BASE}/mcp`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Host: "localhost",
			Authorization: `Bearer ${token}`,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	const body = await response.text();
	if (response.status !== 200) return { status: response.status, body };
	const data = body.split("\n").find((line) => line.startsWith("data: "));
	return { status: 200, body, reply: JSON.parse(data?.slice("data: ".length) ?? body) as Reply };
}

export const callTool = (as: Connection, name: string, args: object = {}) => rpc(as.token, "tools/call", { name, arguments: args });

/**
 * The victim's markers (and the leftover rows' markers) found in a reply,
 * ignoring text the attacker typed in the arguments themselves (a tool may
 * repeat a name it couldn't find).
 */
export function leaks(body: string, victim: Company, args: object = {}): string[] {
	let text = body;
	for (const typed of JSON.stringify(args).match(/"[^"]*"/g) ?? []) text = text.replaceAll(typed.slice(1, -1), "");
	return [...victim.markers, ...LEFTOVER_MARKERS, victim.owner.orgId, victim.owner.userId].filter((marker) => text.includes(marker));
}

/** Adds an existing user to a company with `role`, as the organization plugin would on an accepted invitation. */
export async function addMember(orgId: string, userId: string, role: "member" | "admin"): Promise<void> {
	await env.AUTH_DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
		.bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
		.run();
}

/** Asserts that a reply is a refusal: an HTTP error, a JSON-RPC error, or a tool error with no data. */
export function expectRefused(answer: { status: number; reply?: Reply }, what: string): void {
	if (answer.status !== 200) return;
	expect(answer.reply?.error ?? answer.reply?.result?.isError, what).toBeTruthy();
	expect(answer.reply?.result?.structuredContent, what).toBeUndefined();
}
