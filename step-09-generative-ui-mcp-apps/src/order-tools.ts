import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant.ts";
import { createOrder, listOrders, type OrderFilters, orderFormChoices, SUMMARY_GROUP_NAMES, salesSummary } from "./orders.ts";
import { asTable, NO_SALES, READ_ONLY, rowSchema } from "./sales-tools.ts";
import { toolError, withAdvice } from "./tool-results.ts";
import { WIDGETS } from "./widgets.ts";

// list_orders and get_sales_summary: the company's orders, a page at a time,
// and totals by month, product or customer. Both only read, both run fixed
// queries from orders.ts for the caller's company, and both keep each answer
// small: at most 50 orders or 50 groups, with a short text table.
//
// create_order is the one write: a new order and its lines, in one
// transaction, for the caller's company only.

const day = z.iso.date().describe("A date as YYYY-MM-DD, such as 2026-03-31.");
const dateRange = {
	from: day.optional().describe("First order date to include, YYYY-MM-DD. Leave out to start from the first order."),
	to: day.optional().describe("Last order date to include, YYYY-MM-DD (inclusive). Leave out to go up to the latest order."),
};

/** The same check for both tools, as advice the model can act on. */
const rangeProblem = (from: string | undefined, to: string | undefined) =>
	from !== undefined && to !== undefined && from > to
		? toolError(`The date range is backwards: from (${from}) is after to (${to}). Swap them, or ask the user which dates they meant.`)
		: null;

/** "from 2026-01-01 to 2026-03-31", or "" for all dates. */
function describeRange(from: string | undefined, to: string | undefined): string {
	if (from && to) return ` from ${from} to ${to}`;
	if (from) return ` from ${from} on`;
	if (to) return ` up to ${to}`;
	return "";
}

const orderSchema = z.object({
	orderNo: z.string().describe("The invoice number people quote, such as SO-1042."),
	orderDate: z.string(),
	customer: z.string(),
	city: z.string(),
	lines: z.number().int(),
	units: z.number().int(),
	value: z.number().describe("Rupees: quantity × the unit price actually paid, summed over the lines."),
});

/** Adds a row: not read-only, but it changes or removes nothing (not destructive), and calling it twice makes two orders (not idempotent). */
const CREATES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

/** The most customers and products the order form lists. */
const FORM_LIMIT = 500;

/** Today in UTC, YYYY-MM-DD: the Worker has no time zone of its own. */
const todayUtc = () => new Date().toISOString().slice(0, 10);

const lineSchema = z
	.object({
		product: z.string().trim().min(1, "A line needs a product name.").max(100).describe("The product's exact catalogue name, any case, such as \"Basmati rice 5 kg\"."),
		quantity: z
			.number()
			.int("quantity must be a whole number of units.")
			.min(1, "quantity must be at least 1.")
			.max(10_000, "quantity can't be more than 10,000 units on one line.")
			.describe("How many units, from 1 to 10,000."),
	})
	// Strict, so a line with a price (or anything else) is refused rather than
	// silently dropped: the model must learn that prices aren't an input.
	.strict();

const createdSchema = z.object({
	orderNo: z.string(),
	orderDate: z.string(),
	customer: z.string(),
	city: z.string(),
	lines: z.array(
		z.object({ lineNo: z.number().int(), product: z.string(), quantity: z.number().int(), unitPrice: z.number(), amount: z.number() }),
	),
	total: z.number().describe("Rupees."),
});

export function registerOrderTools(server: McpServer, caller: TenantContext): void {
	// An app tool: the same tool as before, plus _meta.ui.resourceUri, which
	// tells a host that can show screens to render the orders table with the
	// result. A host that can't ignores it and shows the text below instead.
	// The widget reads structuredContent; the model reads the text.
	registerAppTool(
		server,
		"list_orders",
		{
			title: "List orders",
			description:
				"Show this user's company's individual orders, newest first, as a table: invoice number, date, customer and city, number of lines, units and value in Pakistani rupees. Use it when the user wants to see, find or look through orders themselves, such as \"show me Karachi Foods' orders in March\", \"recent orders with rice\" or \"what did we sell yesterday?\". Filter by a date range, part of a customer's name, and part of a product's name (orders with at least one line of that product). For totals, trends, rankings or comparisons (\"how much\", \"which sold best\", \"by month\") use get_sales_summary instead, and to enter a new order use open_order_form. It returns one page at a time and says how many orders match in total; if there are more, it returns nextCursor, and the next page is list_orders with exactly the same filters and that cursor. Don't page through everything to add up totals. Where the app shows screens, the user sees an orders table they can page through themselves: then don't repeat its rows in your reply, only point out what matters.",
			inputSchema: z
				.object({
					...dateRange,
					customer: z
						.string()
						.trim()
						.min(1)
						.max(100)
						.optional()
						.describe("Part of the customer's name, any case, such as \"karachi foods\" or \"mart\". Not a city: customer names only."),
					product: z
						.string()
						.trim()
						.min(1)
						.max(100)
						.optional()
						.describe("Part of a product's name, any case, such as \"rice\" or \"basmati\". Keeps orders with at least one line of a matching product."),
					pageSize: z.number().int().min(1).max(50).default(20).describe("Orders per page, from 1 to 50. Defaults to 20."),
					cursor: z
						.string()
						.min(1)
						.max(500)
						.optional()
						.describe("The nextCursor from the previous page, to get the page after it. Leave out for the first page. Only valid with the same filters."),
				})
				.strict(),
			outputSchema: z.object({
				orders: z.array(orderSchema),
				totalMatching: z.number().int().describe("How many orders pass the filters, across all pages."),
				nextCursor: z.string().nullable().describe("Pass this as cursor, with the same filters, for the next page. Null on the last page."),
				filters: z.object({
					from: z.string().nullable(),
					to: z.string().nullable(),
					customer: z.string().nullable(),
					product: z.string().nullable(),
				}),
			}),
			annotations: READ_ONLY,
			_meta: { ui: { resourceUri: WIDGETS.ordersTable.uri } },
		},
		({ from, to, customer, product, pageSize, cursor }) =>
			withAdvice(
				"list_orders",
				caller,
				"The orders couldn't be listed because the sales database didn't respond. Try once more. If it still fails, tell the user the orders can't be reached right now.",
				async () => {
					const problem = rangeProblem(from, to);
					if (problem) return problem;
					const filters: OrderFilters = { from, to, customer, product };
					const result = await listOrders(caller, filters, pageSize, cursor);
					if (!result.ok) {
						return toolError(
							"That cursor doesn't belong to these filters, or it is damaged. Call list_orders again with the same filters and no cursor to start from the first page.",
						);
					}

					const echo = { from: from ?? null, to: to ?? null, customer: customer ?? null, product: product ?? null };
					const what = [
						customer ? ` for customers matching "${customer}"` : "",
						product ? ` with products matching "${product}"` : "",
						describeRange(from, to),
					].join("");
					let text: string;
					if (!result.companyHasOrders) text = NO_SALES;
					else if (result.totalMatching === 0) text = `No orders${what}. Check the spelling, or widen the dates.`;
					else if (result.orders.length === 0) text = `No more orders${what}: that was the last page.`;
					else {
						const rows = result.orders.map((o) => ({
							order: o.orderNo,
							date: o.orderDate,
							customer: o.customer,
							city: o.city,
							lines: o.lines,
							units: o.units,
							value: o.value,
						}));
						text = [
							`${result.totalMatching} orders${what}, newest first. This page has ${result.orders.length} (values in rupees):`,
							asTable(rows),
							result.nextCursor
								? `More orders follow. For the next page, call list_orders with the same filters and cursor "${result.nextCursor}".`
								: "That is the last page.",
						].join("\n\n");
					}
					return {
						content: [{ type: "text", text }],
						structuredContent: { orders: result.orders, totalMatching: result.totalMatching, nextCursor: result.nextCursor, filters: echo },
					};
				},
			),
	);

	// An app tool too: the sales chart shows the groups, and its Month /
	// Product / Customer buttons call this tool again through the host.
	registerAppTool(
		server,
		"get_sales_summary",
		{
			title: "Summarise sales",
			description:
				"Total this user's company's sales over a date range, grouped by month, product or customer, and show them as a bar chart: orders, units, revenue in Pakistani rupees and each group's share of revenue, plus the totals for the whole range. Use it whenever the user asks how much was sold, how sales went, or for a trend, comparison or ranking, such as \"sales by month this year\", \"how did Q2 go?\", \"which products sold best\", \"our top customers since June\" or \"chart our revenue\". Choose groupBy from the question: month for time and trends, product for what sold, customer for who bought. Products and customers come largest first; months come in calendar order. With more groups than limit, it returns the top ones (or the latest months) and says how many there are. To see individual orders use list_orders; for revenue by category or city, average order value, largest orders, price changes, inactive customers or slow movers use answer_business_question. Where the app shows screens, the user sees the chart and can regroup it themselves: then don't repeat every number in your reply, give the one or two points that answer the question.",
			inputSchema: z
				.object({
					groupBy: z.enum(SUMMARY_GROUP_NAMES).describe("month, product or customer."),
					...dateRange,
					limit: z
						.number()
						.int()
						.min(1)
						.max(50)
						.default(12)
						.describe("The most groups to return, from 1 to 50. Defaults to 12. The range totals always count every order."),
				})
				.strict(),
			outputSchema: z.object({
				groupBy: z.enum(SUMMARY_GROUP_NAMES),
				from: z.string().nullable(),
				to: z.string().nullable(),
				groups: z.array(rowSchema).describe("One row per group: its name, orders, units, revenue and share_percent of the range's revenue."),
				groupsShown: z.number().int(),
				groupsTotal: z.number().int().describe("How many groups the range has; more than groupsShown when the list was cut to limit."),
				totals: z.object({ orders: z.number().int(), units: z.number().int(), revenue: z.number() }),
			}),
			annotations: READ_ONLY,
			_meta: { ui: { resourceUri: WIDGETS.salesChart.uri } },
		},
		({ groupBy, from, to, limit }) =>
			withAdvice(
				"get_sales_summary",
				caller,
				"The summary couldn't be made because the sales database didn't respond. Try once more. If it still fails, tell the user the sales data can't be reached right now.",
				async () => {
					const problem = rangeProblem(from, to);
					if (problem) return problem;
					const summary = await salesSummary(caller, groupBy, from, to, limit);
					const range = describeRange(from, to);
					let text: string;
					if (!summary.companyHasOrders) text = NO_SALES;
					else if (summary.totals.orders === 0) text = `No orders${range}, so there is nothing to total.`;
					else {
						const cut =
							summary.groupsTotal > summary.groups.length
								? ` Showing ${summary.groups.length} of ${summary.groupsTotal} ${groupBy === "month" ? "months (the latest)" : `${groupBy}s (the largest)`}.`
								: "";
						text = [
							`Sales by ${groupBy}${range} (amounts in rupees).${cut}`,
							asTable(summary.groups),
							`Whole range: ${summary.totals.orders} orders, ${summary.totals.units} units, revenue ${summary.totals.revenue}.`,
						].join("\n\n");
					}
					return {
						content: [{ type: "text", text }],
						structuredContent: {
							groupBy,
							from: from ?? null,
							to: to ?? null,
							groups: summary.groups,
							groupsShown: summary.groups.length,
							groupsTotal: summary.groupsTotal,
							totals: summary.totals,
						},
					};
				},
			),
	);

	server.registerTool(
		"create_order",
		{
			title: "Create an order",
			description:
				"Record a new sales order for this user's company: one customer, one date and one or more lines of product and quantity. When the user starts a new order (\"new order for Karachi Foods\", \"take an order: 10 bags of basmati\"), use open_order_form instead, even when they have given every detail: the user checks the filled-in form and presses Create order, and the form calls this tool. Call this tool yourself only when the app can't show the form, or the user asks you to skip the form. Prices are not an input: each line is charged the product's current list price, which is copied onto the order so later price changes don't alter it. The order number (SO-...) is given by the server. Before calling, read the order back to the user (customer, date, each product and quantity) and get their clear yes: calling this twice creates two orders. Use exact customer and product names; if you aren't sure of one, check with list_orders or describe the problem to the user rather than guessing. If it returns an error, fix what it says and call again only after checking with the user.",
			inputSchema: z
				.object({
					customer: z
						.string()
						.trim()
						.min(1, "customer is empty: give the customer's exact name or email.")
						.max(200)
						.describe("The customer's exact name or email, any case, such as \"Karachi Foods\"."),
					orderDate: day
						.optional()
						.describe("The order's date, YYYY-MM-DD. Leave out for today (UTC). Can't be in the future."),
					items: z
						.array(lineSchema)
						.min(1, "An order needs at least one line.")
						.max(50, "An order can have at most 50 lines.")
						.describe("The order lines, in the order they should appear. Each product at most once."),
				})
				.strict(),
			outputSchema: createdSchema,
			annotations: CREATES,
		},
		({ customer, orderDate, items }) =>
			withAdvice(
				"create_order",
				caller,
				"The order was not created: the sales database didn't save it, and nothing was written. Tell the user, and offer to try again.",
				async () => {
					// Checks the schema can't express, each answered with what to do next.
					const today = todayUtc();
					const date = orderDate ?? today;
					if (date > today) {
						return toolError(`The order date ${date} is in the future (today is ${today} UTC). Ask the user for the date the order was actually placed.`);
					}
					if (date < "2000-01-01") return toolError(`The order date ${date} is too far in the past. Ask the user for the right date.`);
					const seen = new Set<string>();
					const repeated = new Set<string>();
					for (const item of items) {
						const name = item.product.toLowerCase();
						if (seen.has(name)) repeated.add(name);
						seen.add(name);
					}
					if (repeated.size > 0) {
						return toolError(
							`These products appear on more than one line: ${[...repeated].join(", ")}. Put each product on one line, adding up its quantities, and check the total with the user.`,
						);
					}

					const result = await createOrder(caller, { customer, orderDate: date, items });
					if (!result.ok) {
						switch (result.reason) {
							case "unknown_customer":
								return toolError(
									`No customer named "${customer}" was found in this company, so no order was created. Check the exact name with the user (list_orders shows customer names), then try again.`,
								);
							case "ambiguous_customer":
								return toolError(
									`More than one customer matches "${customer}", so no order was created: ${result.matches.map((m) => `${m.name} (${m.email}, ${m.city})`).join("; ")}. Ask the user which one, and pass that customer's email as customer.`,
								);
							case "unknown_products":
								return toolError(
									`These products aren't in this company's catalogue, so no order was created: ${result.products.map((p) => `"${p}"`).join(", ")}. Check the exact product names with the user (describe_schema or get_sales_summary by product lists them), then try again.`,
								);
						}
					}

					const { order } = result;
					const text = [
						`Created order ${order.orderNo} for ${order.customer} (${order.city}) dated ${order.orderDate}, ${order.lines.length} line(s), total ${order.total} rupees. Prices are today's list prices.`,
						asTable(order.lines.map((l) => ({ line: l.lineNo, product: l.product, quantity: l.quantity, unit_price: l.unitPrice, amount: l.amount }))),
					].join("\n\n");
					return { content: [{ type: "text", text }], structuredContent: order };
				},
			),
	);
	// The order form. It only reads: it fills the form's pickers with this
	// company's customers and products. The order is made by create_order,
	// which the form calls through the host when the user presses Create order,
	// the same tool, with the same checks, as when the model calls it.
	registerAppTool(
		server,
		"open_order_form",
		{
			title: "Open the order form",
			description:
				"Open an order form for this user's company, where the user picks the customer, date, products and quantities, sees the total at today's list prices, and presses Create order themselves. Use it whenever the user wants to enter, place, take or start a new order, such as \"new order for Karachi Foods\", \"I want to take an order\" or \"order 10 bags of basmati for Margalla Mart\", even when they have given every detail. Pass anything the user already said (customer, products, quantities) to fill the form in; the user checks and changes it there. This tool creates nothing: the form creates the order only when the user presses its button, so don't call create_order after it unless the user asks you to. To look at existing orders use list_orders. If the app can't show the form, take the order in the chat instead: read it back, get a clear yes, then call create_order.",
			inputSchema: z
				.object({
					customer: z.string().trim().min(1).max(200).optional().describe("The customer the user named, to preselect, such as \"Karachi Foods\"."),
					items: z
						.array(lineSchema)
						.max(50)
						.optional()
						.describe("Lines the user already named, to fill in. Product names as the user said them; the form matches them to the catalogue."),
				})
				.strict(),
			outputSchema: z.object({
				customers: z.array(z.object({ name: z.string(), email: z.string(), city: z.string() })),
				products: z.array(z.object({ name: z.string(), sku: z.string().nullable(), listPrice: z.number().describe("Rupees.") })),
				customersTotal: z.number().int(),
				productsTotal: z.number().int(),
				today: z.string().describe("Today in UTC, YYYY-MM-DD: the latest date an order can have."),
				prefill: z.object({
					customer: z.string().nullable(),
					items: z.array(z.object({ product: z.string(), quantity: z.number().int() })),
				}),
			}),
			annotations: READ_ONLY,
			_meta: { ui: { resourceUri: WIDGETS.orderForm.uri } },
		},
		({ customer, items }) =>
			withAdvice(
				"open_order_form",
				caller,
				"The order form couldn't be opened because the sales database didn't respond. Try once more, or take the order in the chat and use create_order.",
				async () => {
					const choices = await orderFormChoices(caller, FORM_LIMIT);
					const cut =
						choices.customersTotal > choices.customers.length || choices.productsTotal > choices.products.length
							? ` The form lists the first ${FORM_LIMIT} of each alphabetically.`
							: "";
					const text =
						choices.customersTotal === 0 || choices.productsTotal === 0
							? "This company has no customers or no products yet, so there is nothing to order. Add them first."
							: `Opened the order form with ${choices.customersTotal} customers and ${choices.productsTotal} products.${cut} Nothing is created until the user presses Create order in the form; if the form isn't shown, take the order in the chat and use create_order.`;
					return {
						content: [{ type: "text", text }],
						structuredContent: {
							...choices,
							today: todayUtc(),
							prefill: { customer: customer ?? null, items: items ?? [] },
						},
					};
				},
			),
	);
}
