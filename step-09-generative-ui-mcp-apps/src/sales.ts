import type { TenantContext } from "./tenant.ts";
import { forTenant } from "./db.ts";

// Every SQL statement the sales tools can run is written here (and in
// orders.ts, for list_orders and get_sales_summary), by us, and
// reviewed. The model chooses which one (a name from a fixed list) and fills
// in typed parameters; it never writes SQL. The caller's company is always $1.

/** A row of a result, as the tools return it. */
export type Row = Record<string, string | number | null>;

// describe_schema ---------------------------------------------------------

/** The tables a tool may describe, with what each is for (read by the model). */
export const TABLES = {
	customers: { qualified: "public.customers", purpose: "The shops the company sells to: one row per customer, with its one email and city." },
	categories: { qualified: "public.categories", purpose: "Product categories, such as Tea or Spices. Each name is stored once." },
	products: { qualified: "public.products", purpose: "The catalogue: each product's category and today's list price." },
	orders: { qualified: "public.orders", purpose: "One row per order: its invoice number (order_no), customer and date." },
	order_items: {
		qualified: "public.order_items",
		purpose: "The lines of each order: product, quantity and the unit_price actually paid, a copy kept on purpose so old sales keep their price.",
	},
	flat_sales: {
		qualified: "staging.flat_sales",
		purpose: "The client's original flat spreadsheet, kept for comparison only: one row per order line, customer and product details repeated, some cells holding several products.",
	},
} as const;

export type TableName = keyof typeof TABLES;
export const TABLE_NAMES = Object.keys(TABLES) as [TableName, ...TableName[]];

export interface TableDescription {
	table: string;
	purpose: string;
	rowsInYourCompany: number;
	columns: { name: string; type: string; nullable: boolean }[];
	primaryKey: string[];
	uniqueKeys: string[][];
	foreignKeys: { columns: string[]; referencesTable: string; referencesColumns: string[] }[];
	checks: string[];
}

const COLUMNS_SQL = `
	SELECT table_schema || '.' || table_name AS "table", column_name AS name, data_type AS type, is_nullable = 'YES' AS nullable
	FROM information_schema.columns
	WHERE table_schema || '.' || table_name = ANY($1::text[])
	ORDER BY "table", ordinal_position`;

// pg_constraint lists keys and checks with column numbers; the subqueries turn
// them into column names, in the key's own order.
const CONSTRAINTS_SQL = `
	SELECT
		n.nspname || '.' || t.relname AS "table",
		con.contype AS kind,
		array(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, position)
		      JOIN pg_attribute AS a ON a.attrelid = con.conrelid AND a.attnum = k.attnum ORDER BY k.position) AS columns,
		CASE WHEN con.contype = 'f' THEN rn.nspname || '.' || rt.relname END AS references_table,
		array(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, position)
		      JOIN pg_attribute AS a ON a.attrelid = con.confrelid AND a.attnum = k.attnum ORDER BY k.position) AS references_columns,
		pg_get_constraintdef(con.oid) AS definition
	FROM pg_constraint AS con
	JOIN pg_class AS t ON t.oid = con.conrelid
	JOIN pg_namespace AS n ON n.oid = t.relnamespace
	LEFT JOIN pg_class AS rt ON rt.oid = con.confrelid
	LEFT JOIN pg_namespace AS rn ON rn.oid = rt.relnamespace
	WHERE n.nspname || '.' || t.relname = ANY($1::text[]) AND con.contype IN ('p', 'u', 'f', 'c')
	ORDER BY "table", con.contype, con.conname`;

// One fixed count per table, all for the caller's company ($1).
const COUNTS_SQL = Object.entries(TABLES)
	.map(([, t]) => `SELECT '${t.qualified}' AS "table", count(*)::int AS rows FROM ${t.qualified} WHERE org_id = $1`)
	.join("\nUNION ALL\n");

interface ConstraintRow {
	table: string;
	kind: "p" | "u" | "f" | "c";
	columns: string[];
	references_table: string | null;
	references_columns: string[];
	definition: string;
}

/** The tables, their columns, keys and checks, and how many rows the caller's company has in each. */
export function describeSchema(caller: TenantContext, only?: TableName): Promise<TableDescription[]> {
	const wanted = (only ? [TABLES[only]] : Object.values(TABLES)).map((t) => t.qualified);
	return forTenant(caller, async (db) => {
		const columns = await db.catalog<{ table: string; name: string; type: string; nullable: boolean }>(COLUMNS_SQL, [wanted]);
		const constraints = await db.catalog<ConstraintRow>(CONSTRAINTS_SQL, [wanted]);
		const counts = await db.query<{ table: string; rows: number }>(COUNTS_SQL);

		return Object.values(TABLES)
			.filter((t) => wanted.includes(t.qualified))
			.map((t) => {
				const mine = constraints.filter((c) => c.table === t.qualified);
				return {
					table: t.qualified,
					purpose: t.purpose,
					rowsInYourCompany: counts.find((c) => c.table === t.qualified)?.rows ?? 0,
					columns: columns.filter((c) => c.table === t.qualified).map(({ name, type, nullable }) => ({ name, type, nullable })),
					primaryKey: mine.find((c) => c.kind === "p")?.columns ?? [],
					uniqueKeys: mine.filter((c) => c.kind === "u").map((c) => c.columns),
					foreignKeys: mine
						.filter((c) => c.kind === "f")
						.map((c) => ({ columns: c.columns, referencesTable: c.references_table ?? "", referencesColumns: c.references_columns })),
					checks: mine.filter((c) => c.kind === "c").map((c) => c.definition),
				};
			});
	});
}

// answer_business_question -------------------------------------------------

/**
 * The CTE every sales report starts from: every order line of the company
 * (p.org_id, which is always $1) that passes `orderFilter`, with its amount.
 * answer_business_question filters by year, get_sales_summary by a date
 * range; the rest of the SQL is shared.
 */
export const soldCte = (orderFilter: string) => `
	sold AS (
		SELECT o.org_id, o.order_id, o.order_no, o.order_date, o.customer_id,
		       i.product_id, i.quantity, i.unit_price, i.quantity * i.unit_price AS amount
		FROM p
		JOIN orders AS o ON o.org_id = p.org_id
		JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
		WHERE ${orderFilter}
	)`;

// Every question starts with these two CTEs. p holds the parameters, so each
// query can use any of them: $1 the company, $2 the year (or NULL for all
// years) and $3 the most rows to return. sold is every order line of the
// company in that year, with its amount.
const BASE = `
	WITH p AS (SELECT $1::text AS org_id, $2::int AS year, $3::int AS max_rows),
	${soldCte("p.year IS NULL OR extract(year FROM o.order_date) = p.year")}`;

/** Rupee amounts come back as numeric; round them and send them as numbers. */
export const money = (sql: string) => `round(${sql}, 2)::float8`;

export const QUESTIONS = {
	monthly_revenue: {
		title: "Revenue and orders by month",
		sql: `${BASE}
			SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS month,
			       count(DISTINCT order_id)::int AS orders, ${money("sum(amount)")} AS revenue
			FROM sold GROUP BY 1 ORDER BY 1`,
	},
	top_products: {
		title: "Best-selling products by revenue",
		sql: `${BASE}
			SELECT pr.name AS product, c.name AS category, sum(s.quantity)::int AS units, ${money("sum(s.amount)")} AS revenue
			FROM sold AS s
			JOIN products AS pr ON pr.org_id = s.org_id AND pr.product_id = s.product_id
			JOIN categories AS c ON c.org_id = pr.org_id AND c.category_id = pr.category_id
			GROUP BY pr.name, c.name ORDER BY revenue DESC, product LIMIT (SELECT max_rows FROM p)`,
	},
	top_customers: {
		title: "Best customers by revenue",
		sql: `${BASE}
			SELECT cu.name AS customer, cu.city, count(DISTINCT s.order_id)::int AS orders, ${money("sum(s.amount)")} AS revenue
			FROM sold AS s JOIN customers AS cu ON cu.org_id = s.org_id AND cu.customer_id = s.customer_id
			GROUP BY cu.name, cu.city ORDER BY revenue DESC, customer LIMIT (SELECT max_rows FROM p)`,
	},
	revenue_by_category: {
		title: "Revenue by product category",
		sql: `${BASE}
			SELECT c.name AS category, sum(s.quantity)::int AS units, ${money("sum(s.amount)")} AS revenue,
			       round(100 * sum(s.amount) / sum(sum(s.amount)) OVER (), 1)::float8 AS share_percent
			FROM sold AS s
			JOIN products AS pr ON pr.org_id = s.org_id AND pr.product_id = s.product_id
			JOIN categories AS c ON c.org_id = pr.org_id AND c.category_id = pr.category_id
			GROUP BY c.name ORDER BY revenue DESC, category`,
	},
	revenue_by_city: {
		title: "Revenue by customer city",
		sql: `${BASE}
			SELECT cu.city, count(DISTINCT cu.customer_id)::int AS customers, count(DISTINCT s.order_id)::int AS orders,
			       ${money("sum(s.amount)")} AS revenue
			FROM sold AS s JOIN customers AS cu ON cu.org_id = s.org_id AND cu.customer_id = s.customer_id
			GROUP BY cu.city ORDER BY revenue DESC, city`,
	},
	average_order_value: {
		title: "Average order value",
		sql: `${BASE}
			SELECT count(*)::int AS orders, ${money("coalesce(sum(value), 0)")} AS revenue,
			       ${money("coalesce(avg(value), 0)")} AS average_order_value, round(coalesce(avg(lines), 0), 2)::float8 AS average_lines_per_order
			FROM (SELECT order_id, sum(amount) AS value, count(*) AS lines FROM sold GROUP BY order_id) AS per_order`,
	},
	largest_orders: {
		title: "Largest orders by value",
		sql: `${BASE}
			SELECT s.order_no, to_char(s.order_date, 'YYYY-MM-DD') AS order_date, cu.name AS customer,
			       count(*)::int AS lines, ${money("sum(s.amount)")} AS value
			FROM sold AS s JOIN customers AS cu ON cu.org_id = s.org_id AND cu.customer_id = s.customer_id
			GROUP BY s.order_no, s.order_date, cu.name ORDER BY value DESC, order_no LIMIT (SELECT max_rows FROM p)`,
	},
	price_changes: {
		title: "Products sold at more than one price",
		sql: `${BASE}
			SELECT pr.name AS product, pr.list_price::float8 AS list_price_today,
			       min(s.unit_price)::float8 AS lowest_price_paid, max(s.unit_price)::float8 AS highest_price_paid,
			       to_char(min(s.order_date), 'YYYY-MM-DD') AS first_sale, to_char(max(s.order_date), 'YYYY-MM-DD') AS last_sale
			FROM sold AS s JOIN products AS pr ON pr.org_id = s.org_id AND pr.product_id = s.product_id
			GROUP BY pr.name, pr.list_price HAVING min(s.unit_price) <> max(s.unit_price) ORDER BY product`,
	},
	inactive_customers: {
		// Measured from the company's latest order, not from today, so the
		// answer stays meaningful for sample data from a past year.
		title: "Customers with no order in the 30 days before the latest order",
		sql: `${BASE}, latest AS (SELECT max(order_date) AS day FROM sold)
			SELECT cu.name AS customer, cu.city, to_char(max(s.order_date), 'YYYY-MM-DD') AS last_order,
			       ((SELECT day FROM latest) - max(s.order_date))::int AS days_before_latest_order
			FROM p JOIN customers AS cu ON cu.org_id = p.org_id
			LEFT JOIN sold AS s ON s.org_id = cu.org_id AND s.customer_id = cu.customer_id
			GROUP BY cu.name, cu.city
			HAVING max(s.order_date) IS NULL OR max(s.order_date) < (SELECT day FROM latest) - 30
			ORDER BY last_order NULLS FIRST, customer LIMIT (SELECT max_rows FROM p)`,
	},
	slow_movers: {
		title: "Products that sold least, including any that never sold",
		sql: `${BASE}
			SELECT pr.name AS product, c.name AS category, coalesce(sum(s.quantity), 0)::int AS units,
			       ${money("coalesce(sum(s.amount), 0)")} AS revenue
			FROM p JOIN products AS pr ON pr.org_id = p.org_id
			JOIN categories AS c ON c.org_id = pr.org_id AND c.category_id = pr.category_id
			LEFT JOIN sold AS s ON s.org_id = pr.org_id AND s.product_id = pr.product_id
			GROUP BY pr.name, c.name ORDER BY units, product LIMIT (SELECT max_rows FROM p)`,
	},
} as const;

export type QuestionName = keyof typeof QUESTIONS;
export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

export interface Answer {
	title: string;
	rows: Row[];
	/** False when the company has no orders at all, which needs a different answer from "no rows". */
	companyHasSales: boolean;
}

export function answerQuestion(caller: TenantContext, question: QuestionName, year: number | undefined, maxRows: number): Promise<Answer> {
	return forTenant(caller, async (db) => {
		const rows = await db.query<Row>(QUESTIONS[question].sql, [year ?? null, maxRows]);
		const [has] = await db.query<{ any: boolean }>("SELECT EXISTS (SELECT 1 FROM orders WHERE org_id = $1) AS any");
		return { title: QUESTIONS[question].title, rows, companyHasSales: has?.any ?? false };
	});
}

// compare_designs -----------------------------------------------------------

// Each comparison asks the same thing of the flat sheet and of the normalized
// tables. On the flat side, a cell holding several values ("10; 7; 4") can't
// be read as a number, so those rows are counted as skipped, not guessed at.

/** A flat-sheet cell that holds exactly one number. */
const ONE_NUMBER = (column: string) => `${column} ~ '^[0-9]+(\\.[0-9]+)?$'`;

export const COMPARISONS = {
	customer_cities: {
		title: "Each customer's city",
		anomaly:
			"Update anomaly: the flat sheet repeats a customer's city on every order line, so when someone typed it differently on some rows the customer ended up with two cities, and nothing can say which is right. The customers table stores the city once, so it can only ever have one.",
		flat: `SELECT customer_name AS customer, string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS cities,
		              count(DISTINCT customer_city)::int AS city_count, count(*)::int AS rows
		       FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_name ORDER BY customer`,
		normalized: `SELECT name AS customer, city FROM customers WHERE org_id = $1 ORDER BY customer`,
	},
	revenue_by_customer: {
		title: "Revenue by customer",
		anomaly:
			"First normal form: some flat rows hold several products in one cell, such as quantity '10; 7; 4'. Those cells aren't numbers, so a sum over the flat sheet has to skip them and understates the revenue. The normalized order_items table has one product per line, so every sale is counted.",
		flat: `SELECT customer_name AS customer,
		              ${money(`sum(CASE WHEN ${ONE_NUMBER("unit_price")} AND ${ONE_NUMBER("quantity")} THEN unit_price::numeric * quantity::numeric END)`)} AS revenue,
		              count(*) FILTER (WHERE NOT (${ONE_NUMBER("unit_price")} AND ${ONE_NUMBER("quantity")}))::int AS skipped_rows
		       FROM staging.flat_sales WHERE org_id = $1 GROUP BY customer_name ORDER BY customer`,
		normalized: `SELECT cu.name AS customer, ${money("sum(i.quantity * i.unit_price)")} AS revenue
		             FROM customers AS cu
		             JOIN orders AS o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
		             JOIN order_items AS i ON i.org_id = o.org_id AND i.order_id = o.order_id
		             WHERE cu.org_id = $1 GROUP BY cu.name ORDER BY customer`,
	},
	product_catalogue: {
		title: "The product catalogue",
		anomaly:
			"First normal form, and a copy kept on purpose: the flat sheet has 'products' that are really lists of products, and shows each product at every price it was ever sold for, so it can't say what the price is today. The normalized design stores each product once with today's list_price, and keeps the price paid on each order line (order_items.unit_price) on purpose, so old sales keep their price.",
		flat: `SELECT product_name AS product, string_agg(DISTINCT category, ', ' ORDER BY category) AS categories,
		              string_agg(DISTINCT unit_price, ', ' ORDER BY unit_price) AS prices_typed, count(*)::int AS rows
		       FROM staging.flat_sales WHERE org_id = $1 GROUP BY product_name ORDER BY product`,
		normalized: `SELECT pr.name AS product, c.name AS category, pr.list_price::float8 AS list_price
		             FROM products AS pr JOIN categories AS c ON c.org_id = pr.org_id AND c.category_id = pr.category_id
		             WHERE pr.org_id = $1 ORDER BY product`,
	},
	order_lines: {
		title: "How many orders and order lines there are",
		anomaly:
			"First normal form: in the flat sheet a row is supposed to be one order line, but a crammed row holds a whole order, so counting rows undercounts the lines. In order_items every row is exactly one line.",
		flat: `SELECT count(*)::int AS rows, count(DISTINCT order_no)::int AS orders,
		              count(*) FILTER (WHERE product_name LIKE '%;%')::int AS rows_holding_several_products
		       FROM staging.flat_sales WHERE org_id = $1`,
		normalized: `SELECT count(*)::int AS lines, count(DISTINCT order_id)::int AS orders FROM order_items WHERE org_id = $1`,
	},
} as const;

export type ComparisonName = keyof typeof COMPARISONS;
export const COMPARISON_NAMES = Object.keys(COMPARISONS) as [ComparisonName, ...ComparisonName[]];

export interface Comparison {
	title: string;
	flatSheet: Row[];
	normalized: Row[];
	differences: string[];
	anomaly: string;
}

const rupees = (value: unknown) => `Rs ${Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

/** Turns the two results into plain sentences about where they disagree. */
function differencesFor(name: ComparisonName, flat: Row[], normalized: Row[]): string[] {
	switch (name) {
		case "customer_cities":
			return flat
				.filter((row) => Number(row.city_count) > 1)
				.map((row) => {
					const stored = normalized.find((n) => n.customer === row.customer)?.city ?? "nothing";
					return `${row.customer}: the flat sheet gives ${row.city_count} cities (${row.cities}); the customers table stores one, ${stored}.`;
				});
		case "revenue_by_customer":
			return normalized.flatMap((n) => {
				const f = flat.find((row) => row.customer === n.customer);
				if (!f || Number(f.revenue) === Number(n.revenue)) return [];
				return [
					`${n.customer}: the flat sheet adds up to ${rupees(f.revenue)} because it had to skip ${f.skipped_rows} row(s) holding several products; the normalized tables give ${rupees(n.revenue)}.`,
				];
			});
		case "product_catalogue": {
			const lists = flat.filter((row) => String(row.product).includes(";"));
			const manyPrices = flat.filter((row) => !String(row.product).includes(";") && String(row.prices_typed).includes(","));
			return [
				`The flat sheet has ${flat.length} different product names; the products table has ${normalized.length} products.`,
				...lists.map((row) => `"${row.product}" in the flat sheet is a list of products in one cell, not a product.`),
				...manyPrices.map((row) => {
					const today = normalized.find((n) => n.product === row.product)?.list_price;
					return `${row.product}: the flat sheet shows prices ${row.prices_typed}; the products table stores today's list price, ${rupees(today)}, and each order line keeps the price actually paid.`;
				}),
			];
		}
		case "order_lines": {
			const f = flat[0];
			const n = normalized[0];
			if (!f || !n || Number(f.rows) === Number(n.lines)) return [];
			return [
				`The flat sheet has ${f.rows} rows for ${f.orders} orders, but order_items has ${n.lines} lines for ${n.orders} orders: ${f.rows_holding_several_products} flat row(s) each hold several products.`,
			];
		}
	}
}

export function compareDesigns(caller: TenantContext, name: ComparisonName): Promise<Comparison> {
	const comparison = COMPARISONS[name];
	return forTenant(caller, async (db) => {
		const flat = await db.query<Row>(comparison.flat);
		const normalized = await db.query<Row>(comparison.normalized);
		return { title: comparison.title, flatSheet: flat, normalized, differences: differencesFor(name, flat, normalized), anomaly: comparison.anomaly };
	});
}
