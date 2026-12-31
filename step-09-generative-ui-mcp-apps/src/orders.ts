import { z } from "zod";
import type { TenantContext } from "./tenant.ts";
import { forTenant } from "./db.ts";
import { money, type Row, soldCte } from "./sales.ts";

// The SQL behind list_orders, get_sales_summary and create_order. As in sales.ts, every
// statement is fixed and reviewed: the model only fills in typed filters, and
// the caller's company is always $1, from the verified token.

// Shared filters ----------------------------------------------------------------

export interface OrderFilters {
	/** First day to include, YYYY-MM-DD. */
	from?: string;
	/** Last day to include, YYYY-MM-DD. */
	to?: string;
	/** Part of a customer's name, any case. */
	customer?: string;
	/** Part of a product's name, any case: orders with at least one such line. */
	product?: string;
}

/**
 * The user's text, matched literally inside ILIKE. Without this, a customer
 * called "50% Off Store" or a search for "_" would act as a wildcard.
 */
const likeText = (text: string | undefined) => (text === undefined ? null : text.replace(/[\\%_]/g, (c) => `\\${c}`));

// list_orders ---------------------------------------------------------------------

/**
 * Where a page ends, so the next page starts right after it. Orders are listed
 * newest first by (order_date, order_id): a date alone isn't unique, and the
 * ID breaks ties, so no order is skipped or shown twice between pages.
 *
 * This is keyset pagination, not OFFSET: page 50 costs the same as page 1, and
 * an order added while the user pages can't shift the pages under them.
 */
const cursorSchema = z.object({
	v: z.literal(1),
	date: z.iso.date(),
	id: z.string().regex(/^[0-9]{1,19}$/),
	/** Which filters the cursor was made for. */
	filters: z.string(),
});

/** A short fingerprint of the filters, so a cursor can't be reused with other filters. */
async function filtersKey(filters: OrderFilters): Promise<string> {
	const canonical = JSON.stringify([filters.from ?? null, filters.to ?? null, filters.customer ?? null, filters.product ?? null]);
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
	return Buffer.from(digest).subarray(0, 8).toString("base64url");
}

async function encodeCursor(date: string, id: string, filters: OrderFilters): Promise<string> {
	return Buffer.from(JSON.stringify({ v: 1, date, id, filters: await filtersKey(filters) })).toString("base64url");
}

/**
 * The position in a cursor, or null if it is damaged or was made for other
 * filters. The cursor is opaque to the model but not secret: it holds only an
 * order date and ID, and the query still runs for the caller's company alone,
 * so an edited cursor can at most skip some of the caller's own orders.
 */
async function decodeCursor(cursor: string, filters: OrderFilters): Promise<{ date: string; id: string } | null> {
	try {
		const parsed = cursorSchema.safeParse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
		if (!parsed.success || parsed.data.filters !== (await filtersKey(filters))) return null;
		return { date: parsed.data.date, id: parsed.data.id };
	} catch {
		return null;
	}
}

/** The company's orders that pass the filters. $1 company, $2 to $5 the filters. */
const MATCHING = `
	p AS (SELECT $1::text AS org_id, $2::date AS date_from, $3::date AS date_to, $4::text AS customer, $5::text AS product),
	matching AS (
		SELECT o.org_id, o.order_id, o.order_no, o.order_date, o.customer_id
		FROM p
		JOIN orders AS o ON o.org_id = p.org_id
		JOIN customers AS cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
		WHERE (p.date_from IS NULL OR o.order_date >= p.date_from)
		  AND (p.date_to IS NULL OR o.order_date <= p.date_to)
		  AND (p.customer IS NULL OR cu.name ILIKE '%' || p.customer || '%')
		  AND (p.product IS NULL OR EXISTS (
		        SELECT 1 FROM order_items AS i
		        JOIN products AS pr ON pr.org_id = i.org_id AND pr.product_id = i.product_id
		        WHERE i.org_id = o.org_id AND i.order_id = o.order_id AND pr.name ILIKE '%' || p.product || '%'))
	)`;

/** One page, newest first, starting after ($6, $7). Fetches one row more than asked, to know if there is a next page. */
const ORDERS_PAGE = `
	WITH ${MATCHING},
	page AS (
		SELECT m.* FROM matching AS m
		WHERE $6::date IS NULL OR (m.order_date, m.order_id) < ($6::date, $7::bigint)
		ORDER BY m.order_date DESC, m.order_id DESC
		LIMIT $8::int + 1
	)
	SELECT pg.order_id::text AS order_id, pg.order_no, to_char(pg.order_date, 'YYYY-MM-DD') AS order_date,
	       cu.name AS customer, cu.city,
	       count(i.line_no)::int AS lines, coalesce(sum(i.quantity), 0)::int AS units,
	       ${money("coalesce(sum(i.quantity * i.unit_price), 0)")} AS value
	FROM page AS pg
	JOIN customers AS cu ON cu.org_id = pg.org_id AND cu.customer_id = pg.customer_id
	LEFT JOIN order_items AS i ON i.org_id = pg.org_id AND i.order_id = pg.order_id
	GROUP BY pg.order_id, pg.order_no, pg.order_date, cu.name, cu.city
	ORDER BY pg.order_date DESC, pg.order_id DESC`;

const MATCHING_COUNT = `WITH ${MATCHING} SELECT count(*)::int AS total FROM matching`;
const HAS_ORDERS = "SELECT EXISTS (SELECT 1 FROM orders WHERE org_id = $1) AS any";

export interface OrderSummary {
	orderNo: string;
	orderDate: string;
	customer: string;
	city: string;
	lines: number;
	units: number;
	/** Rupees: the sum of quantity × the unit price actually paid. */
	value: number;
}

export type OrdersPage =
	| { ok: true; orders: OrderSummary[]; totalMatching: number; nextCursor: string | null; companyHasOrders: boolean }
	| { ok: false; reason: "bad_cursor" };

export async function listOrders(caller: TenantContext, filters: OrderFilters, pageSize: number, cursor: string | undefined): Promise<OrdersPage> {
	const after = cursor === undefined ? null : await decodeCursor(cursor, filters);
	if (cursor !== undefined && after === null) return { ok: false, reason: "bad_cursor" };

	const filterParams = [filters.from ?? null, filters.to ?? null, likeText(filters.customer), likeText(filters.product)];
	const { rows, total, any } = await forTenant(caller, async (db) => {
		const rows = await db.query<{ order_id: string; order_no: string; order_date: string; customer: string; city: string; lines: number; units: number; value: number }>(
			ORDERS_PAGE,
			[...filterParams, after?.date ?? null, after?.id ?? null, pageSize],
		);
		const [count] = await db.query<{ total: number }>(MATCHING_COUNT, filterParams);
		const total = count?.total ?? 0;
		// Only when nothing matched: "no such orders" and "no orders at all" need different answers.
		const any = total > 0 || ((await db.query<{ any: boolean }>(HAS_ORDERS))[0]?.any ?? false);
		return { rows, total, any };
	});

	const page = rows.slice(0, pageSize);
	const last = page.at(-1);
	const nextCursor = rows.length > pageSize && last ? await encodeCursor(last.order_date, last.order_id, filters) : null;
	return {
		ok: true,
		orders: page.map((r) => ({
			orderNo: r.order_no,
			orderDate: r.order_date,
			customer: r.customer,
			city: r.city,
			lines: r.lines,
			units: r.units,
			value: r.value,
		})),
		totalMatching: total,
		nextCursor,
		companyHasOrders: any,
	};
}

// get_sales_summary ---------------------------------------------------------------

/** $1 company, $2 and $3 the date range (either may be NULL), $4 the most groups to return. */
const SUMMARY_BASE = `
	WITH p AS (SELECT $1::text AS org_id, $2::date AS date_from, $3::date AS date_to, $4::int AS max_rows),
	${soldCte("(p.date_from IS NULL OR o.order_date >= p.date_from) AND (p.date_to IS NULL OR o.order_date <= p.date_to)")}`;

/**
 * Each grouping: how to group sold, and which groups to keep when there are
 * more than max_rows. groups_total counts every group and share_percent is of
 * all revenue in the range, both before the cut, so the model knows when it
 * sees only the top of the list.
 */
const groupSql = (grouped: string, keep: string, show: string) => `${SUMMARY_BASE},
	grouped AS (${grouped}),
	ranked AS (
		SELECT g.*, count(*) OVER ()::int AS groups_total,
		       round((100 * g.revenue / nullif(sum(g.revenue) OVER (), 0))::numeric, 1)::float8 AS share_percent
		FROM grouped AS g
	),
	kept AS (SELECT * FROM ranked ORDER BY ${keep} LIMIT (SELECT max_rows FROM p))
	SELECT * FROM kept ORDER BY ${show}`;

const TOTALS = `count(DISTINCT s.order_id)::int AS orders, sum(s.quantity)::int AS units, ${money("sum(s.amount)")} AS revenue`;

export const SUMMARY_GROUPS = {
	month: {
		// The latest months when the range is longer than max_rows, shown in calendar order.
		sql: groupSql(
			`SELECT to_char(date_trunc('month', s.order_date), 'YYYY-MM') AS month, ${TOTALS} FROM sold AS s GROUP BY 1`,
			"month DESC",
			"month",
		),
	},
	product: {
		sql: groupSql(
			`SELECT pr.name AS product, c.name AS category, ${TOTALS}
			 FROM sold AS s
			 JOIN products AS pr ON pr.org_id = s.org_id AND pr.product_id = s.product_id
			 JOIN categories AS c ON c.org_id = pr.org_id AND c.category_id = pr.category_id
			 GROUP BY pr.name, c.name`,
			"revenue DESC, product",
			"revenue DESC, product",
		),
	},
	customer: {
		sql: groupSql(
			`SELECT cu.name AS customer, cu.city, ${TOTALS}
			 FROM sold AS s JOIN customers AS cu ON cu.org_id = s.org_id AND cu.customer_id = s.customer_id
			 GROUP BY cu.name, cu.city`,
			"revenue DESC, customer",
			"revenue DESC, customer",
		),
	},
} as const;

export type SummaryGroup = keyof typeof SUMMARY_GROUPS;
export const SUMMARY_GROUP_NAMES = Object.keys(SUMMARY_GROUPS) as [SummaryGroup, ...SummaryGroup[]];

const RANGE_TOTALS = `${SUMMARY_BASE}
	SELECT count(DISTINCT order_id)::int AS orders, coalesce(sum(quantity), 0)::int AS units,
	       ${money("coalesce(sum(amount), 0)")} AS revenue
	FROM sold`;

export interface SalesSummary {
	groups: Row[];
	/** How many groups there are in the range, before the cut to max_rows. */
	groupsTotal: number;
	/** Every order in the range, not only the groups shown. */
	totals: { orders: number; units: number; revenue: number };
	companyHasOrders: boolean;
}

export function salesSummary(caller: TenantContext, groupBy: SummaryGroup, from: string | undefined, to: string | undefined, maxRows: number): Promise<SalesSummary> {
	return forTenant(caller, async (db) => {
		const params = [from ?? null, to ?? null, maxRows];
		const rows = await db.query<Row & { groups_total: number }>(SUMMARY_GROUPS[groupBy].sql, params);
		const [totals] = await db.query<{ orders: number; units: number; revenue: number }>(RANGE_TOTALS, params);
		const orders = totals?.orders ?? 0;
		const any = orders > 0 || ((await db.query<{ any: boolean }>(HAS_ORDERS))[0]?.any ?? false);
		return {
			groups: rows.map(({ groups_total: _, ...group }) => group),
			groupsTotal: rows[0]?.groups_total ?? 0,
			totals: { orders, units: totals?.units ?? 0, revenue: totals?.revenue ?? 0 },
			companyHasOrders: any,
		};
	});
}

// open_order_form ---------------------------------------------------------------------

/** What the order form offers to pick from: this company's customers and products. */
export interface OrderFormChoices {
	customers: { name: string; email: string; city: string }[];
	products: { name: string; sku: string | null; listPrice: number }[];
	/** How many each company has, so a cut list says so. */
	customersTotal: number;
	productsTotal: number;
}

// count(*) OVER () gives the full count beside each row, in the same query.
const FORM_CUSTOMERS = `
	SELECT name, email, city, count(*) OVER ()::int AS total
	FROM customers WHERE org_id = $1 ORDER BY name, email LIMIT $2`;
const FORM_PRODUCTS = `
	SELECT name, sku, ${money("list_price")} AS list_price, count(*) OVER ()::int AS total
	FROM products WHERE org_id = $1 ORDER BY name LIMIT $2`;

/** The caller's company's customers and products for the form, at most `max` of each. */
export function orderFormChoices(caller: TenantContext, max: number): Promise<OrderFormChoices> {
	return forTenant(caller, async (db) => {
		const customers = await db.query<{ name: string; email: string; city: string; total: number }>(FORM_CUSTOMERS, [max]);
		const products = await db.query<{ name: string; sku: string | null; list_price: number; total: number }>(FORM_PRODUCTS, [max]);
		return {
			customers: customers.map(({ name, email, city }) => ({ name, email, city })),
			products: products.map(({ name, sku, list_price }) => ({ name, sku, listPrice: list_price })),
			customersTotal: customers[0]?.total ?? 0,
			productsTotal: products[0]?.total ?? 0,
		};
	});
}

// create_order ----------------------------------------------------------------------

export interface NewOrder {
	/** The customer's exact name or email, any case. */
	customer: string;
	/** YYYY-MM-DD, already checked not to be in the future. */
	orderDate: string;
	/** Each product once, by exact name (any case), with a quantity of at least 1. */
	items: { product: string; quantity: number }[];
}

export interface CreatedOrder {
	orderNo: string;
	orderDate: string;
	customer: string;
	city: string;
	lines: { lineNo: number; product: string; quantity: number; unitPrice: number; amount: number }[];
	/** Rupees: the sum of the lines. */
	total: number;
}

export type CreateOrderResult =
	| { ok: true; order: CreatedOrder }
	| { ok: false; reason: "unknown_customer" }
	| { ok: false; reason: "ambiguous_customer"; matches: { name: string; email: string; city: string }[] }
	| { ok: false; reason: "unknown_products"; products: string[] };

/**
 * Two orders created at the same moment must not get the same number, so the
 * number is chosen under a lock. It is a transaction lock, held until COMMIT
 * or ROLLBACK, because Hyperdrive lends us the connection for one transaction
 * only. The two keys are "order numbers" and the company, so companies never
 * wait for each other. UNIQUE (org_id, order_no) stays as the last guard.
 */
const LOCK_ORDER_NUMBERS = "SELECT pg_advisory_xact_lock(hashtext('stockroom.order_no'), hashtext($1))";

/** By exact name or email, ignoring case. Names aren't unique, so there may be several. */
const FIND_CUSTOMER = `
	SELECT customer_id::text AS customer_id, name, email, city FROM customers
	WHERE org_id = $1 AND (lower(name) = lower($2) OR lower(email) = lower($2))
	ORDER BY name, email LIMIT 5`;

const FIND_PRODUCTS = `
	SELECT product_id::text AS product_id, name FROM products
	WHERE org_id = $1 AND lower(name) = ANY($2::text[])`;

/** The next number after the company's highest, from SO-1001 for its first order. */
const INSERT_ORDER = `
	INSERT INTO orders (org_id, order_no, customer_id, order_date)
	SELECT $1, 'SO-' || (coalesce(max(substring(order_no FROM 4)::bigint), 1000) + 1), $2::bigint, $3::date
	FROM orders WHERE org_id = $1
	RETURNING order_id::text AS order_id, order_no`;

/**
 * The lines, numbered in the order given. unit_price is copied from the
 * product's list_price here, in the same statement, as step 5 designed: the
 * price this customer pays today, kept on the line so a later price change
 * never rewrites this invoice. The model never sends a price.
 */
const INSERT_ITEMS = `
	INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
	SELECT $1, $2::bigint, x.line_no::int, pr.product_id, x.quantity, pr.list_price
	FROM unnest($3::bigint[], $4::int[]) WITH ORDINALITY AS x (product_id, quantity, line_no)
	JOIN products AS pr ON pr.org_id = $1 AND pr.product_id = x.product_id
	RETURNING line_no, product_id::text AS product_id, quantity, unit_price::float8 AS unit_price`;

/**
 * Creates one order and all its lines in a single transaction: either the
 * order and every line are saved, or nothing is. A business problem (an
 * unknown customer or product) is found before anything is written and comes
 * back as a reason the tool can explain; anything else throws, and
 * forTenant rolls the whole order back.
 */
export function createOrder(caller: TenantContext, order: NewOrder): Promise<CreateOrderResult> {
	return forTenant(caller, async (db) => {
		await db.query(LOCK_ORDER_NUMBERS);

		// Another company's customer is simply not found here: the same answer
		// as a customer that doesn't exist at all.
		const customers = await db.query<{ customer_id: string; name: string; email: string; city: string }>(FIND_CUSTOMER, [order.customer]);
		const customer = customers[0];
		if (!customer) return { ok: false, reason: "unknown_customer" };
		if (customers.length > 1) {
			return { ok: false, reason: "ambiguous_customer", matches: customers.map(({ name, email, city }) => ({ name, email, city })) };
		}

		const wanted = order.items.map((item) => item.product.toLowerCase());
		const found = await db.query<{ product_id: string; name: string }>(FIND_PRODUCTS, [wanted]);
		const byName = new Map(found.map((p) => [p.name.toLowerCase(), p]));
		const missing = order.items.filter((item) => !byName.has(item.product.toLowerCase())).map((item) => item.product);
		if (missing.length > 0) return { ok: false, reason: "unknown_products", products: missing };

		const [created] = await db.query<{ order_id: string; order_no: string }>(INSERT_ORDER, [customer.customer_id, order.orderDate]);
		if (!created) throw new Error("The order insert returned no row.");

		const productIds = order.items.map((item) => byName.get(item.product.toLowerCase())?.product_id);
		const lines = await db.query<{ line_no: number; product_id: string; quantity: number; unit_price: number }>(INSERT_ITEMS, [
			created.order_id,
			productIds,
			order.items.map((item) => item.quantity),
		]);
		// Every line must have been written; fewer means a product vanished
		// between the check and the insert, and the order would be incomplete.
		if (lines.length !== order.items.length) throw new Error("Not every order line was written.");

		const names = new Map(found.map((p) => [p.product_id, p.name]));
		const orderedLines = lines
			.sort((a, b) => a.line_no - b.line_no)
			.map((l) => ({
				lineNo: l.line_no,
				product: names.get(l.product_id) ?? "",
				quantity: l.quantity,
				unitPrice: l.unit_price,
				amount: Math.round(l.quantity * l.unit_price * 100) / 100,
			}));
		return {
			ok: true,
			order: {
				orderNo: created.order_no,
				orderDate: order.orderDate,
				customer: customer.name,
				city: customer.city,
				lines: orderedLines,
				total: Math.round(orderedLines.reduce((sum, l) => sum + l.quantity * l.unitPrice, 0) * 100) / 100,
			},
		};
		// The one write transaction: every other tool's is READ ONLY.
	}, "write");
}
