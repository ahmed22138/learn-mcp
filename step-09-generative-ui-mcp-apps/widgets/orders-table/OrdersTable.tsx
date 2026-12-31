import type { App } from "@modelcontextprotocol/ext-apps";
import { useState } from "react";
import { toToolState, type ToolState, useToolResult } from "../shared/useToolResult.ts";
import "./orders-table.css";

/** One order, as list_orders' outputSchema describes it (src/order-tools.ts). */
interface Order {
	orderNo: string;
	orderDate: string;
	customer: string;
	city: string;
	lines: number;
	units: number;
	value: number;
}

/** list_orders' structuredContent. */
interface OrdersResult {
	orders: Order[];
	totalMatching: number;
	nextCursor: string | null;
	filters: { from: string | null; to: string | null; customer: string | null; product: string | null };
}

/** "Basmati" for customers, 1 Jan to 31 Mar, or "All orders". */
function describeFilters({ from, to, customer, product }: OrdersResult["filters"]): string {
	const parts = [
		customer && `customers matching “${customer}”`,
		product && `products matching “${product}”`,
		from && to ? `${from} to ${to}` : from ? `from ${from}` : to ? `up to ${to}` : null,
	].filter(Boolean);
	return parts.length ? `Orders for ${parts.join(", ")}` : "All orders";
}

/** The same filters, as list_orders arguments (nulls left out). */
function filterArguments(filters: OrdersResult["filters"]): Record<string, string> {
	return Object.fromEntries(Object.entries(filters).filter((entry): entry is [string, string] => entry[1] !== null));
}

export function OrdersTable() {
	const { app, state, setState } = useToolResult<OrdersResult>("Stockroom orders table");
	// The cursor that fetched each page we've seen: [first page, page 2, ...].
	const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
	const [pageSize, setPageSize] = useState<number | null>(null);
	const [loading, setLoading] = useState(false);
	const [pageError, setPageError] = useState<string | null>(null);

	if (state.status === "waiting") return <p className="sr-muted">Loading orders…</p>;
	if (state.status === "error") return <p className="sr-error" role="alert">{state.message}</p>;

	const { data, text } = state;
	const page = cursors.length - 1;
	// The first page is a full one whenever there is a next page, so its length is the page size.
	const size = pageSize ?? data.orders.length;
	const firstRow = page * size + 1;
	const locale = app?.getHostContext()?.locale;
	const rupees = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
	// Only hosts that pass a widget's tool calls on to the server can page here.
	const canCallTools = app?.getHostCapabilities()?.serverTools !== undefined;

	/** Fetches another page through the host, with the same filters as the table. */
	async function load(cursor: string | undefined, nextCursors: (string | undefined)[]) {
		if (!app || state.status !== "ready") return;
		setLoading(true);
		setPageError(null);
		try {
			const result = await app.callServerTool({
				name: "list_orders",
				arguments: { ...filterArguments(data.filters), pageSize: size, ...(cursor && { cursor }) },
			});
			const next: ToolState<OrdersResult> = toToolState<OrdersResult>(result);
			if (next.status !== "ready") {
				// Keep the rows on screen, and say why the page didn't change.
				setPageError(next.status === "error" ? next.message : "The page didn't load.");
				return;
			}
			setPageSize(size);
			setCursors(nextCursors);
			setState(next);
			await tellModel(app, next.data, nextCursors.length - 1, size);
		} catch (error) {
			setPageError(`The page didn't load: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			setLoading(false);
		}
	}

	if (data.orders.length === 0) {
		// The server's own sentence says why (no sales at all, or nothing matches).
		return <p className="sr-muted">{text || "No orders match."}</p>;
	}

	return (
		<div className="orders">
			<div className="orders-scroll">
				<table>
					<caption>
						{describeFilters(data.filters)}
						<span className="sr-muted">
							{" "}
							· {firstRow}–{firstRow + data.orders.length - 1} of {data.totalMatching}, newest first
						</span>
					</caption>
					<thead>
						<tr>
							<th scope="col">Order</th>
							<th scope="col">Date</th>
							<th scope="col">Customer</th>
							<th scope="col" className="num">
								Lines
							</th>
							<th scope="col" className="num">
								Units
							</th>
							<th scope="col" className="num">
								Value (Rs)
							</th>
						</tr>
					</thead>
					<tbody>
						{data.orders.map((order) => (
							<tr key={order.orderNo}>
								<th scope="row">{order.orderNo}</th>
								<td>{order.orderDate}</td>
								<td className="customer">
									{order.customer}
									<div className="sr-muted city">{order.city}</div>
								</td>
								<td className="num">{order.lines}</td>
								<td className="num">{rupees.format(order.units)}</td>
								<td className="num">{rupees.format(order.value)}</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>

			{(page > 0 || data.nextCursor) &&
				(canCallTools ? (
					<nav className="pager" aria-label="Pages of orders">
						<button type="button" disabled={loading || page === 0} onClick={() => load(cursors[page - 1], cursors.slice(0, -1))}>
							Previous
						</button>
						<button
							type="button"
							disabled={loading || !data.nextCursor}
							onClick={() => load(data.nextCursor ?? undefined, [...cursors, data.nextCursor ?? undefined])}
						>
							{loading ? "Loading…" : "Next"}
						</button>
					</nav>
				) : (
					<p className="sr-muted">More orders follow: ask in the chat for the next page.</p>
				))}
			{pageError && (
				<p className="sr-error" role="alert">
					{pageError}
				</p>
			)}
		</div>
	);
}

/**
 * Tells the model, quietly, which page the user is now looking at, so "the
 * third one" in the user's next message means the right order. Nothing shows
 * in the chat. Hosts that don't support it are simply skipped.
 */
async function tellModel(app: App, data: OrdersResult, page: number, size: number) {
	if (!app.getHostCapabilities()?.updateModelContext) return;
	const first = page * size + 1;
	const shown = data.orders.map((o) => `${o.orderNo} (${o.customer}, ${o.orderDate})`).join("; ");
	try {
		await app.updateModelContext({
			content: [
				{
					type: "text",
					text: `In the orders table the user is now looking at orders ${first} to ${first + data.orders.length - 1} of ${data.totalMatching}: ${shown}.`,
				},
			],
		});
	} catch {
		// Only a convenience for the model; the table itself already changed.
	}
}
