import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant.ts";
import {
	answerQuestion,
	COMPARISON_NAMES,
	compareDesigns,
	describeSchema,
	QUESTION_NAMES,
	type Row,
	TABLE_NAMES,
} from "./sales.ts";
import { withAdvice } from "./tool-results.ts";

// The three sales-data tools. All three only read, and every query they run
// is a fixed one from sales.ts, scoped to the caller's company. The model
// picks from fixed lists and fills in typed numbers; there is no input that
// could carry SQL, a table name of its choosing, or a company.

export const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const value = z.union([z.string(), z.number(), z.null()]);
export const rowSchema = z.record(z.string(), value);

/** Rows as a small text table, so the text alone is enough for the model. */
export function asTable(rows: Row[]): string {
	const first = rows[0];
	if (!first) return "(no rows)";
	const columns = Object.keys(first);
	const line = (cells: unknown[]) => `| ${cells.map((cell) => (cell === null ? "" : String(cell))).join(" | ")} |`;
	return [line(columns), line(columns.map(() => "---")), ...rows.map((row) => line(columns.map((c) => row[c])))].join("\n");
}

export const NO_SALES =
	"This company has no sales data yet. Tell the user their company's tables are empty; an admin can load the sample data with the project's seed script (npm run db:seed:step -- <companyId> for the deployed server, or db:seed:dev for local development).";

export function registerSalesTools(server: McpServer, caller: TenantContext): void {
	server.registerTool(
		"describe_schema",
		{
			title: "Describe the sales database",
			description:
				"Describe how the company's sales data is organised: each table and what it holds, its columns and types, its primary key, unique keys, foreign keys (which table each one points to) and checks, and how many rows this user's company has in it. Use this when the user asks what data there is, what a table or column means, how the tables relate, or why the design is normalized, for example to draw or explain the schema. Leave out table to describe all six. It describes structure only: to answer a question about the sales themselves, use answer_business_question.",
			inputSchema: z
				.object({
					table: z
						.enum(TABLE_NAMES)
						.optional()
						.describe(
							"One table to describe: customers, categories, products, orders, order_items, or flat_sales (the old spreadsheet, kept for comparison). Leave out for all of them.",
						),
				})
				.strict(),
			outputSchema: z.object({
				tables: z.array(
					z.object({
						table: z.string().describe("Schema and table name, such as public.orders."),
						purpose: z.string(),
						rowsInYourCompany: z.number().int(),
						columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
						primaryKey: z.array(z.string()),
						uniqueKeys: z.array(z.array(z.string())),
						foreignKeys: z.array(
							z.object({ columns: z.array(z.string()), referencesTable: z.string(), referencesColumns: z.array(z.string()) }),
						),
						checks: z.array(z.string()).describe("CHECK constraints, as Postgres prints them."),
					}),
				),
			}),
			annotations: READ_ONLY,
		},
		({ table }) =>
			withAdvice(
				"describe_schema",
				caller,
				"The database's structure couldn't be read. Try once more. If it still fails, tell the user the sales database can't be reached right now.",
				async () => {
					const tables = await describeSchema(caller, table);
					const key = (columns: string[]) => `(${columns.join(", ")})`;
					const text = tables
						.map((t) =>
							[
								`${t.table}: ${t.purpose} Rows in your company: ${t.rowsInYourCompany}.`,
								`  Columns: ${t.columns.map((c) => `${c.name} ${c.type}${c.nullable ? "" : " not null"}`).join(", ")}.`,
								`  Primary key: ${t.primaryKey.length ? key(t.primaryKey) : "none"}.`,
								...(t.uniqueKeys.length ? [`  Unique: ${t.uniqueKeys.map(key).join(", ")}.`] : []),
								...t.foreignKeys.map((f) => `  Foreign key: ${key(f.columns)} references ${f.referencesTable} ${key(f.referencesColumns)}.`),
								...(t.checks.length ? [`  Checks: ${t.checks.join("; ")}.`] : []),
							].join("\n"),
						)
						.join("\n\n");
					return { content: [{ type: "text", text }], structuredContent: { tables } };
				},
			),
	);

	server.registerTool(
		"answer_business_question",
		{
			title: "Answer a sales question",
			description:
				"Answer one of ten fixed questions about this user's company's sales, from the normalized tables, as text. For sales by month, product or customer, including best sellers and top customers, use get_sales_summary instead: it takes a date range and the app can show it as a chart. Use this tool for what get_sales_summary can't answer. Choose the question that matches what the user asked: monthly_revenue (revenue and orders per month), top_products (best sellers by revenue), top_customers (best customers by revenue), revenue_by_category, revenue_by_city, average_order_value (orders, revenue, average order value and lines per order), largest_orders (biggest single orders), price_changes (products sold at more than one price, and today's list price), inactive_customers (no order in the 30 days before the latest order) and slow_movers (products that sold least, including any never sold). Amounts are in Pakistani rupees. If none of the ten answers what the user asked, say so rather than choosing a near one: this tool can't run any other query.",
			inputSchema: z
				.object({
					question: z.enum(QUESTION_NAMES).describe("Which of the ten questions to answer."),
					year: z
						.number()
						.int()
						.min(2000)
						.max(2100)
						.optional()
						.describe("Only count orders from this calendar year, such as 2026. Leave out for every year."),
					limit: z
						.number()
						.int()
						.min(1)
						.max(50)
						.default(10)
						.describe(
							"For the ranked lists (top_products, top_customers, largest_orders, inactive_customers, slow_movers), how many rows to return, from 1 to 50. Defaults to 10. The other questions return every row.",
						),
				})
				.strict(),
			outputSchema: z.object({
				question: z.enum(QUESTION_NAMES),
				title: z.string(),
				year: z.number().int().nullable().describe("The year counted, or null for every year."),
				rows: z.array(rowSchema),
				rowCount: z.number().int(),
			}),
			annotations: READ_ONLY,
		},
		({ question, year, limit }) =>
			withAdvice(
				"answer_business_question",
				caller,
				"The question couldn't be answered because the sales database didn't respond. Try once more. If it still fails, tell the user the sales data can't be reached right now.",
				async () => {
					const answer = await answerQuestion(caller, question, year, limit);
					const scope = year ? ` in ${year}` : "";
					let text: string;
					if (!answer.companyHasSales) text = NO_SALES;
					else if (answer.rows.length === 0) text = `${answer.title}${scope}: no rows match, so the answer is none.`;
					else text = `${answer.title}${scope} (amounts in rupees):\n\n${asTable(answer.rows)}`;
					return {
						content: [{ type: "text", text }],
						structuredContent: { question, title: answer.title, year: year ?? null, rows: answer.rows, rowCount: answer.rows.length },
					};
				},
			),
	);

	server.registerTool(
		"compare_designs",
		{
			title: "Compare the old spreadsheet with the normalized tables",
			description:
				"Ask one question of both the company's old flat spreadsheet (staging.flat_sales) and the normalized tables, and report where the answers differ and which anomaly causes it. Use this when the user asks why the spreadsheet was a problem, why a customer's details or a total differ between the old sheet and now, or what normalization fixed. Questions: customer_cities (a customer with two cities: an update anomaly), revenue_by_customer (totals the sheet can't add up because of cells holding several products), product_catalogue (product names that are lists, and prices that changed), order_lines (rows versus real order lines). For real business answers use answer_business_question instead; the flat sheet is kept only for comparison.",
			inputSchema: z.object({ question: z.enum(COMPARISON_NAMES).describe("Which question to ask of both designs.") }).strict(),
			outputSchema: z.object({
				question: z.enum(COMPARISON_NAMES),
				title: z.string(),
				differences: z.array(z.string()).describe("Each place the two designs disagree, in a sentence."),
				anomaly: z.string().describe("Which anomaly or normal form explains the differences."),
				flatSheet: z.array(rowSchema),
				normalized: z.array(rowSchema),
			}),
			annotations: READ_ONLY,
		},
		({ question }) =>
			withAdvice(
				"compare_designs",
				caller,
				"The comparison couldn't be run because the sales database didn't respond. Try once more. If it still fails, tell the user the comparison can't be made right now.",
				async () => {
					const result = await compareDesigns(caller, question);
					let text: string;
					if (result.flatSheet.length === 0 && result.normalized.length === 0) text = NO_SALES;
					else {
						text = [
							`${result.title}: the old flat sheet against the normalized tables.`,
							result.differences.length
								? `Differences:\n${result.differences.map((d) => `- ${d}`).join("\n")}`
								: "The two designs give the same answer for this question.",
							`Why: ${result.anomaly}`,
							`Flat sheet:\n${asTable(result.flatSheet)}`,
							`Normalized tables:\n${asTable(result.normalized)}`,
						].join("\n\n");
					}
					return { content: [{ type: "text", text }], structuredContent: { question, ...result } };
				},
			),
	);
}
