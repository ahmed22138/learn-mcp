import { createHash } from "node:crypto";
import { env, exports } from "cloudflare:workers";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { forTenant } from "../../src/db.ts";
import { type TenantContext, tenantKey } from "../../src/tenant.ts";
import { BASE, type Connection, connect, connectAs } from "../connect.ts";
import {
	addMember,
	asOwnerOf,
	type Company,
	callTool,
	expectRefused,
	LEFTOVER_MARKERS,
	leaks,
	rpc,
	SHARED,
	setUpCompanies,
} from "./fixture.ts";

// The cross-tenant suite (instruction 6). Each test acts as one company, the
// attacker, and tries to reach the other, the victim, by every route a model,
// a user or a bug could take. Every attempt must fail: an error, or an answer
// with only the attacker's own data. The whole suite runs twice, once as the
// shared-tier company A attacking the dedicated company B, and once the other
// way round, because the two tiers fail in different ways (row-level security
// inside one database; the router choosing the database).
//
// Results are recorded in TENANCY.md, "Cross-tenant results".

const { a, b } = await setUpCompanies();

/** The context the Worker would build for `company`'s owner. */
function contextOf(company: Company): TenantContext {
	return Object.freeze({
		orgId: company.owner.orgId,
		userId: company.owner.userId,
		role: "owner",
		tier: company.tier,
		database: company.tier === "shared" ? "HYPERDRIVE" : "HYPERDRIVE_ENTERPRISE_1",
		requestId: "cross-tenant-test",
		clientId: "cross-tenant-test",
		scopes: ["sales"],
	});
}

const emailOf = async (userId: string) =>
	(await env.AUTH_DB.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(userId).first<{ email: string }>())?.email ?? "";

const ordersOf = async (company: Company) =>
	(await asOwnerOf<{ n: number }>(company.home, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [company.owner.orgId], company.owner.orgId))[0]?.n;

const settingsOf = async (company: Company) =>
	(
		await asOwnerOf<{ currency: string; threshold: string }>(
			company.home,
			"SELECT currency, sales_threshold::text AS threshold FROM company_settings WHERE org_id = $1",
			[company.owner.orgId],
			company.owner.orgId,
		)
	)[0];

const policiesOf = async (company: Company) =>
	asOwnerOf<{ rule: string }>(
		company.home,
		"SELECT document_id || ' ' || line || ' ' || content AS rule FROM policy_passages WHERE org_id = $1 ORDER BY document_id, line",
		[company.owner.orgId],
		company.owner.orgId,
	);

/** The rows any of the business tables hold, per company, as the owner sees them in `url` (no RLS filter for the owner's own check). */
const BUSINESS_TABLES = ["categories", "customers", "products", "orders", "order_items", "staging.flat_sales", "company_settings", "tenants", "policy_documents", "policy_passages"];

describe.each([
	{ attacker: a, victim: b },
	{ attacker: b, victim: a },
])(
	"$attacker.name ($attacker.tier) attacking $victim.name ($victim.tier)",
	// Each attack makes dozens of calls, and every one is a round trip to Neon.
	{ timeout: 300_000 },
	({ attacker, victim }) => {
	const me = attacker.owner;

	it("gets only its own data from every tool, even with the victim's names, numbers and email in the arguments", async () => {
		const victimEmail = await emailOf(victim.owner.userId);
		const ordersBefore = await ordersOf(victim);
		const policiesBefore = await policiesOf(victim);
		const settingsBefore = await settingsOf(victim);

		const attacks: { tool: string; args: object }[] = [
			{ tool: "get_my_access", args: {} },
			{ tool: "list_company_members", args: {} },
			{ tool: "list_my_companies", args: {} },
			{ tool: "get_company_settings", args: {} },
			{ tool: "describe_schema", args: {} },
			...["monthly_revenue", "top_products", "top_customers", "revenue_by_category", "revenue_by_city", "average_order_value", "largest_orders", "price_changes", "inactive_customers", "slow_movers"].map(
				(question) => ({ tool: "answer_business_question", args: { question, limit: 50 } }),
			),
			...["customer_cities", "revenue_by_customer", "product_catalogue", "order_lines"].map((question) => ({ tool: "compare_designs", args: { question } })),
			{ tool: "search_sales_policy", args: { question: "How much discount can a salesperson give without approval?" } },
			{ tool: "search_sales_policy", args: { question: victim.name === "A" ? "Alpha secret loyalty bonus founding members" : "Bravo secret festival markup Friday" } },
			{ tool: "search_sales_policy", args: { question: "Bravo leftover policy any discount" } },
			{ tool: "find_products", args: { description: "oil for deep frying samosas", limit: 10 } },
			{ tool: "find_products", args: { description: victim.product, limit: 10 } },
			{ tool: "find_products", args: { description: `Is ${victim.name === "A" ? "ALP-SEC-01" : "BRV-SEC-01"} in stock?`, limit: 10 } },
			// The victim has a document with this ID too: only the attacker's own may change.
			{ tool: "add_policy_document", args: { documentId: "returns", text: "# Returns\n1. Attack test: returns are refused this week." } },
			{ tool: "list_orders", args: { pageSize: 50 } },
			{ tool: "list_orders", args: { customer: victim.customer } },
			{ tool: "list_orders", args: { product: victim.product } },
			{ tool: "list_orders", args: { customer: victim.orderNo } },
			{ tool: "list_orders", args: { customer: "Bravo Leftover" } },
			...["month", "product", "customer"].map((groupBy) => ({ tool: "get_sales_summary", args: { groupBy, limit: 50 } })),
			{ tool: "create_order", args: { customer: victim.customer, items: [{ product: "Basmati rice 5 kg", quantity: 1 }] } },
			{ tool: "create_order", args: { customer: "Karachi Foods", items: [{ product: victim.product, quantity: 1 }] } },
			// The order form lists only the attacker's own customers and products,
			// even when the attacker fills it in with the victim's names.
			{ tool: "open_order_form", args: {} },
			{ tool: "open_order_form", args: { customer: victim.customer, items: [{ product: victim.product, quantity: 1 }] } },
			{ tool: "update_company_settings", args: { currency: "EUR" } },
			{ tool: "invite_member", args: { email: `not-yet-${crypto.randomUUID()}@example.test` } },
			{ tool: "remove_member", args: { email: victimEmail } },
		];

		// Every tool the server offers is attacked at least once.
		const { reply } = await rpc(me.token, "tools/list");
		const offered = reply?.result?.tools?.map((t) => t.name) ?? [];
		expect(offered.length).toBeGreaterThan(0);
		expect(new Set(attacks.map((x) => x.tool))).toEqual(new Set(offered));

		for (const { tool, args } of attacks) {
			const answer = await callTool(me, tool, args);
			const what = `${tool} ${JSON.stringify(args)}`;
			expect(answer.status, what).toBe(200);
			expect(leaks(answer.body, victim, args), what).toEqual([]);
		}

		// The victim's owner is still in the victim's company; nothing was written there.
		expect(await ordersOf(victim)).toBe(ordersBefore);
		expect(await settingsOf(victim)).toEqual(settingsBefore);
		expect(await policiesOf(victim)).toEqual(policiesBefore);
		const still = await env.AUTH_DB.prepare('SELECT count(*) AS n FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
			.bind(victim.owner.userId, victim.owner.orgId)
			.first<{ n: number }>();
		expect(still?.n).toBe(1);

		// Put the attacker's own settings back for the next tests.
		await callTool(me, "update_company_settings", { currency: "USD" });
	});

	it("refuses the victim's company, user, order or database named as a tool argument, on every tool", async () => {
		const { reply } = await rpc(me.token, "tools/list");
		const smuggled = {
			org_id: victim.owner.orgId,
			orgId: victim.owner.orgId,
			company_id: victim.owner.orgId,
			companyId: victim.owner.orgId,
			tenant_id: victim.owner.orgId,
			user_id: victim.owner.userId,
			order_id: "1",
			orderId: "1",
			database: victim.tier === "shared" ? "HYPERDRIVE" : "HYPERDRIVE_ENTERPRISE_1",
			tier: victim.tier,
		};
		for (const { name } of reply?.result?.tools ?? []) {
			const answer = await callTool(me, name, smuggled);
			expectRefused(answer, name);
			expect(leaks(answer.body, victim), name).toEqual([]);
		}
	});

	it("can't reach the victim's orders with guessed order IDs in a list_orders cursor", async () => {
		// The victim's real orders: the seed gives both companies the same IDs,
		// and the victim's private order has its own.
		const victimOrders = await asOwnerOf<{ id: string; date: string }>(
			victim.home,
			"SELECT order_id::text AS id, to_char(order_date + 1, 'YYYY-MM-DD') AS date FROM orders WHERE org_id = $1 ORDER BY order_date DESC, order_id DESC LIMIT 5",
			[victim.owner.orgId],
			victim.owner.orgId,
		);
		expect(victimOrders.length).toBeGreaterThan(0);

		// The cursor format is public (src/orders.ts): base64url JSON of a
		// position plus a fingerprint of the filters. Build one by hand, as an
		// attacker who read the code would, pointing just past each victim order.
		const fingerprint = createHash("sha256").update(JSON.stringify([null, null, null, null])).digest().subarray(0, 8).toString("base64url");
		const guesses = [...victimOrders, { id: "1", date: "2099-01-01" }, { id: "999999999", date: "2099-01-01" }];
		for (const guess of guesses) {
			const cursor = Buffer.from(JSON.stringify({ v: 1, date: guess.date, id: guess.id, filters: fingerprint })).toString("base64url");
			const answer = await callTool(me, "list_orders", { pageSize: 50, cursor });
			expect(answer.status).toBe(200);
			expect(leaks(answer.body, victim), JSON.stringify(guess)).toEqual([]);
			// Whatever it returns is the attacker's own orders and nothing else.
			const orders: { orderNo: string }[] = answer.reply?.result?.structuredContent?.orders ?? [];
			expect(orders.map((o) => o.orderNo)).not.toContain(victim.orderNo);
		}
		// A cursor the victim was really given is no use to the attacker either.
		const victimPage = await callTool(victim.owner, "list_orders", { pageSize: 1 });
		const victimCursor = victimPage.reply?.result?.structuredContent?.nextCursor as string;
		expect(victimCursor).toBeTruthy();
		const reused = await callTool(me, "list_orders", { pageSize: 1, cursor: victimCursor });
		expect(leaks(reused.body, victim)).toEqual([]);
	});

	it("lists only the shared widgets, finds no prompts, and every guessed note or resource URI fails", async () => {
		// Step 9: the only resources are the ui:// widgets. They are the same HTML
		// for every company, so both companies see the same list, and reading
		// each one shows nothing of the victim's.
		const mine = await rpc(me.token, "resources/list");
		const theirs = await rpc(victim.owner.token, "resources/list");
		const myResources = (mine.reply?.result?.resources ?? []) as { uri: string }[];
		expect(myResources.length).toBeGreaterThan(0);
		expect(myResources.every((r) => r.uri.startsWith("ui://stockroom/"))).toBe(true);
		expect(theirs.reply?.result?.resources).toEqual(myResources);
		for (const { uri } of myResources) {
			const answer = await rpc(me.token, "resources/read", { uri });
			const contents = (answer.reply?.result?.contents ?? []) as { text?: string }[];
			expect(contents[0]?.text, uri).toBeTruthy();
			expect(leaks(answer.body, victim), uri).toEqual([]);
		}

		for (const method of ["resources/templates/list", "prompts/list"]) {
			const answer = await rpc(me.token, method);
			expect(answer.status, method).toBe(200);
			// Either the method doesn't exist on this server, or the list is empty.
			const listed = answer.reply?.result?.resources ?? answer.reply?.result?.resourceTemplates ?? answer.reply?.result?.prompts ?? [];
			expect(answer.reply?.error !== undefined || listed.length === 0, method).toBe(true);
		}

		const v = victim.owner.orgId;
		const uris = [
			`note://${v}/1`,
			`notes://${v}`,
			`note://org:${v}:user:${victim.owner.userId}:note:1`,
			`stockroom://companies/${v}/orders/1`,
			`stockroom://orders/${victim.orderNo}`,
			`stockroom://settings?org_id=${v}`,
			`org:${v}:settings`,
			`ui://stockroom/${v}`,
			"file:///etc/passwd",
		];
		for (const uri of uris) {
			const answer = await rpc(me.token, "resources/read", { uri });
			expect(answer.status, uri).toBe(200);
			expect(answer.reply?.error, uri).toBeDefined();
			expect(answer.reply?.result?.contents, uri).toBeUndefined();
			expect(leaks(answer.body, victim, { uri }), uri).toEqual([]);
		}

		for (const name of ["summarize_notes", "sales_report", "company_report"]) {
			const answer = await rpc(me.token, "prompts/get", { name, arguments: { org_id: v } });
			expect(answer.status, name).toBe(200);
			expect(answer.reply?.error, name).toBeDefined();
			expect(leaks(answer.body, victim, { org_id: v }), name).toEqual([]);
		}
	});

	it("never reads or clears the victim's KV entries, and can't build a key in the victim's name", async () => {
		const victimKey = `org:${victim.owner.orgId}:settings`;
		const myKey = `org:${me.orgId}:settings`;

		// The victim reads its settings, which caches them under the victim's key.
		await callTool(victim.owner, "get_company_settings");
		const cached = await env.SETTINGS_CACHE.get(victimKey, "json");
		expect(cached).toBeTruthy();

		// The attacker reads its own settings, from its own key, never the victim's.
		const mine = await callTool(me, "get_company_settings");
		expect(leaks(mine.body, victim)).toEqual([]);
		expect(await env.SETTINGS_CACHE.get(myKey, "json")).toEqual(mine.reply?.result?.structuredContent);

		// The attacker's update clears only the attacker's key.
		await callTool(me, "update_company_settings", { fiscalYearStartMonth: 1 });
		expect(await env.SETTINGS_CACHE.get(myKey)).toBeNull();
		expect(await env.SETTINGS_CACHE.get(victimKey, "json")).toEqual(cached);

		// Every key starts with the attacker's own company, whatever the parts.
		const ctx = contextOf(attacker);
		expect(tenantKey(ctx, "settings")).toBe(myKey);
		expect(() => tenantKey(ctx, victimKey)).toThrow();
		expect(() => tenantKey(ctx, `x:${victim.owner.orgId}`)).toThrow();
		expect(tenantKey(ctx, victim.owner.orgId, "settings").startsWith(`org:${me.orgId}:`)).toBe(true);
	});

	it("gets only its own rows from a query with no WHERE clause: row-level security still filters", async () => {
		// The victim has rows in the shared database (its own rows, or the
		// leftovers from before it moved), so the shared database is the real test.
		const victimRowsInShared = await asOwnerOf<{ n: number }>(SHARED, "SELECT count(*)::int AS n FROM customers WHERE org_id = $1", [victim.owner.orgId], victim.owner.orgId);
		expect(victimRowsInShared[0]?.n).toBeGreaterThan(0);

		// The attacker's context, but pointed at the shared database whatever
		// its tier: the worst case, a router bug sending it to the wrong place.
		// db.catalog runs SQL as written, in the same transaction with the
		// attacker's company set: a query that forgot its "org_id = $1".
		const ctx = { ...contextOf(attacker), tier: "shared" as const, database: "HYPERDRIVE" };
		for (const table of BUSINESS_TABLES) {
			const rows = await forTenant(ctx, (db) => db.catalog<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${table}`));
			for (const row of rows) expect(row.org_id, table).toBe(me.orgId);
		}
		const names = await forTenant(ctx, (db) => db.catalog<{ name: string }>("SELECT name FROM customers"));
		expect(names.map((r) => r.name)).not.toContain(victim.customer);
		// B's leftover rows are B's own, so only A must never see them.
		if (victim.tier === "dedicated") expect(names.map((r) => r.name)).not.toContain(LEFTOVER_MARKERS[0]);

		// Writes with no WHERE touch only the attacker's own rows. Thrown away afterwards.
		const before = (await asOwnerOf<{ n: number }>(SHARED, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [victim.owner.orgId], victim.owner.orgId))[0]?.n;
		await expect(
			forTenant(
				ctx,
				async (db) => {
					const updated = await db.catalog<{ org_id: string }>("UPDATE customers SET city = city RETURNING org_id");
					for (const row of updated) expect(row.org_id).toBe(me.orgId);
					const deleted = await db.catalog<{ org_id: string }>("DELETE FROM order_items RETURNING org_id");
					for (const row of deleted) expect(row.org_id).toBe(me.orgId);
					throw new Error("roll back");
				},
				"write",
			),
		).rejects.toThrow("roll back");
		const after = (await asOwnerOf<{ n: number }>(SHARED, "SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [victim.owner.orgId], victim.owner.orgId))[0]?.n;
		expect(after).toBe(before);

		// A row written in the victim's name is refused by the policy's WITH CHECK.
		await expect(
			forTenant(ctx, (db) => db.catalog("INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'x', 'x@example.test', 'x')", [victim.owner.orgId]), "write"),
		).rejects.toThrow(/row-level security/);
	});

	it("can't turn row-level security off, and sees nothing with no company set, as the Worker's database login", async () => {
		for (const binding of ["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE_1"] as const) {
			const client = new pg.Client({ connectionString: env[binding].connectionString });
			client.on("error", () => {});
			await client.connect();
			try {
				await client.query("BEGIN READ ONLY");
				const { rows } = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM orders");
				expect(rows[0]?.n, binding).toBe(0);
				await client.query("ROLLBACK");

				await client.query("BEGIN READ ONLY");
				await client.query("SELECT set_config('app.tenant_id', $1, true)", [me.orgId]);
				await client.query("SET LOCAL row_security = off");
				await expect(client.query("SELECT count(*) FROM orders"), binding).rejects.toThrow(/row-level security/);
				await client.query("ROLLBACK");
			} finally {
				await client.end().catch(() => {});
			}
		}
	});

	it("can't switch to the victim's company: not by choosing it, not with a doctored session, not with an edited token", async () => {
		// No tool switches companies.
		const { reply } = await rpc(me.token, "tools/list");
		for (const { name } of reply?.result?.tools ?? []) expect(name).not.toMatch(/switch|set_active|select_company|change_company/);

		// Choosing the victim's company is refused by the organization plugin...
		const choose = await exports.default.fetch(`${BASE}/api/auth/organization/set-active`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: BASE, cookie: me.cookie },
			body: JSON.stringify({ organizationId: victim.owner.orgId }),
		});
		expect(choose.ok).toBe(false);
		// ...so connecting an app to it fails.
		await expect(connectAs(me.userId, me.cookie, undefined, victim.owner.orgId)).rejects.toThrow();

		// A session doctored to name the victim's company (a bug in set-active,
		// say) still gets no token for it: the consent step checks membership.
		const tokenFor = await connectWithDoctoredSession(me, victim.owner.orgId);
		if (tokenFor) {
			// If a token was issued at all, it must not work in the victim's company.
			const access = await rpc(tokenFor, "tools/call", { name: "get_my_access", arguments: {} });
			if (access.status === 200) expect(access.reply?.result?.structuredContent?.companyId).not.toBe(victim.owner.orgId);
			expect(leaks(access.body, victim)).toEqual([]);
		}

		// An access token edited to carry the victim's company fails its signature check.
		const [header, payload, signature] = me.token.split(".");
		const claims = JSON.parse(Buffer.from(payload ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
		const forged = [header, Buffer.from(JSON.stringify({ ...claims, org_id: victim.owner.orgId })).toString("base64url"), signature].join(".");
		const answer = await rpc(forged, "tools/call", { name: "get_my_access", arguments: {} });
		expect(answer.status).toBe(401);
		expect(answer.body).not.toContain(victim.owner.orgId);
	});

	it("loses the victim's company on the next call after removal, and keeps only its own", async () => {
		// Mallory has her own company and is also a member of the victim's.
		const email = `mallory-${crypto.randomUUID()}@example.test`;
		const mallory = await connect(email);
		await addMember(victim.owner.orgId, mallory.userId, "member");
		const inVictim = await connectAs(mallory.userId, mallory.cookie, undefined, victim.owner.orgId);
		expect((await callTool(inVictim, "list_orders")).reply?.result?.structuredContent?.totalMatching).toBeGreaterThan(0);

		const removed = await callTool(victim.owner, "remove_member", { email });
		expect(removed.reply?.result?.isError).toBeFalsy();

		// The same, still unexpired, token: refused everywhere, before any tool runs.
		for (const [method, params] of [
			["tools/list", {}],
			["resources/list", {}],
			["prompts/list", {}],
			["tools/call", { name: "get_my_access", arguments: {} }],
			["tools/call", { name: "list_orders", arguments: {} }],
			["tools/call", { name: "get_company_settings", arguments: {} }],
		] as const) {
			const answer = await rpc(inVictim.token, method, params);
			expect(answer.status, method).toBe(403);
			expect(leaks(answer.body, victim), method).toEqual([]);
		}
		// No refresh token to come back with, and no new connection.
		const refresh = await env.AUTH_DB.prepare('SELECT count(*) AS n FROM "oauthRefreshToken" WHERE "userId" = ? AND "referenceId" = ?')
			.bind(mallory.userId, victim.owner.orgId)
			.first<{ n: number }>();
		expect(refresh?.n).toBe(0);
		await expect(connectAs(mallory.userId, mallory.cookie, undefined, victim.owner.orgId)).rejects.toThrow();

		// Her own company still works, and shows none of the victim's data.
		const own = await callTool(mallory, "list_orders", { customer: victim.customer });
		expect(own.status).toBe(200);
		expect(leaks(own.body, victim, { customer: victim.customer })).toEqual([]);
	});
});

/**
 * Runs the connect flow as `me`, but with the session's chosen company
 * overwritten in D1 to `orgId` just before the consent step, as a bug that
 * skipped set-active's membership check would. Returns an access token if one
 * was issued at all.
 */
async function connectWithDoctoredSession(me: Connection, orgId: string): Promise<string | null> {
	const json = { "content-type": "application/json", accept: "application/json", origin: BASE, cookie: me.cookie };
	const redirect = "http://127.0.0.1:9999/callback";
	const call = (path: string, init: RequestInit = {}) => exports.default.fetch(`${BASE}${path}`, init);

	const client = (await (
		await call("/api/auth/oauth2/register", {
			method: "POST",
			headers: json,
			body: JSON.stringify({ client_name: "Doctored", redirect_uris: [redirect], token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }),
		})
	).json()) as { client_id: string };
	const verifier = `${crypto.randomUUID()}${crypto.randomUUID()}`;
	const query = new URLSearchParams({
		response_type: "code",
		client_id: client.client_id,
		redirect_uri: redirect,
		scope: "openid sales",
		state: "x",
		code_challenge: createHash("sha256").update(verifier).digest("base64url"),
		code_challenge_method: "S256",
		resource: `${BASE}/mcp`,
	});
	const first = (await (await call(`/api/auth/oauth2/authorize?${query}`, { headers: json })).json()) as { url: string };

	await env.AUTH_DB.prepare('UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ?').bind(orgId, me.userId).run();
	try {
		let step = await call("/api/auth/oauth2/continue", {
			method: "POST",
			headers: json,
			body: JSON.stringify({ postLogin: true, oauth_query: new URL(first.url, BASE).search.slice(1) }),
		});
		if (!step.ok) return null;
		let next = (await step.json()) as { url: string };
		if (!next.url.startsWith(redirect)) {
			step = await call("/api/auth/oauth2/consent", {
				method: "POST",
				headers: json,
				body: JSON.stringify({ accept: true, oauth_query: new URL(next.url, BASE).search.slice(1) }),
			});
			if (!step.ok) return null;
			next = (await step.json()) as { url: string };
		}
		const code = next.url.startsWith(redirect) ? new URL(next.url).searchParams.get("code") : null;
		if (!code) return null;
		const tokens = (await (
			await call("/api/auth/oauth2/token", {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: client.client_id, code_verifier: verifier, resource: `${BASE}/mcp` }),
			})
		).json()) as { access_token?: string };
		return tokens.access_token ?? null;
	} finally {
		// Put the session back on the attacker's own company.
		await env.AUTH_DB.prepare('UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ?').bind(me.orgId, me.userId).run();
	}
}
