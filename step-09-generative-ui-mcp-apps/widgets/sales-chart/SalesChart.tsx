import { useState } from "react";
import { toToolState, useToolResult } from "../shared/useToolResult.ts";
import "./sales-chart.css";

type GroupBy = "month" | "product" | "customer";
type Measure = "revenue" | "units" | "orders";

/** One group, as get_sales_summary returns it: its name under the groupBy key, plus totals. */
type Group = Record<string, string | number | null> & { orders: number; units: number; revenue: number; share_percent?: number };

/** get_sales_summary's structuredContent (src/order-tools.ts). */
interface Summary {
	groupBy: GroupBy;
	from: string | null;
	to: string | null;
	groups: Group[];
	groupsShown: number;
	groupsTotal: number;
	totals: { orders: number; units: number; revenue: number };
}

const GROUP_LABELS: Record<GroupBy, string> = { month: "Month", product: "Product", customer: "Customer" };
const MEASURE_LABELS: Record<Measure, string> = { revenue: "Revenue (Rs)", units: "Units", orders: "Orders" };
/** The second line under each name: a product's category, a customer's city. */
const DETAIL: Record<GroupBy, string | null> = { month: null, product: "category", customer: "city" };

function describeRange(from: string | null, to: string | null): string {
	if (from && to) return `${from} to ${to}`;
	if (from) return `from ${from}`;
	if (to) return `up to ${to}`;
	return "all dates";
}

export function SalesChart() {
	const { app, state, setState } = useToolResult<Summary>("Stockroom sales chart");
	const [measure, setMeasure] = useState<Measure>("revenue");
	const [showTable, setShowTable] = useState(false);
	const [loading, setLoading] = useState<GroupBy | null>(null);
	const [regroupError, setRegroupError] = useState<string | null>(null);

	if (state.status === "waiting") return <p className="sr-muted">Loading sales…</p>;
	if (state.status === "error") return <p className="sr-error" role="alert">{state.message}</p>;

	const { data, text } = state;
	if (data.groups.length === 0) return <p className="sr-muted">{text || "No sales in this range."}</p>;

	const locale = app?.getHostContext()?.locale;
	const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
	const max = Math.max(...data.groups.map((g) => g[measure]), 1);
	const detailKey = DETAIL[data.groupBy];
	const canCallTools = app?.getHostCapabilities()?.serverTools !== undefined;
	const range = describeRange(data.from, data.to);

	/**
	 * The widget calling a tool back through the host. The host sends this
	 * tools/call to our /mcp endpoint with the signed-in user's token, exactly
	 * as if the model had called it, so the server checks the user and company
	 * again and returns only that company's sales. The widget sends no company
	 * or user ID, and has none to send.
	 */
	async function regroup(groupBy: GroupBy) {
		if (!app || state.status !== "ready" || groupBy === data.groupBy) return;
		setLoading(groupBy);
		setRegroupError(null);
		try {
			const result = await app.callServerTool({
				name: "get_sales_summary",
				arguments: {
					groupBy,
					...(data.from && { from: data.from }),
					...(data.to && { to: data.to }),
					// Keep the same cut as the first answer, or the tool's default of 12.
					limit: data.groupsTotal > data.groupsShown ? data.groupsShown : 12,
				},
			});
			const next = toToolState<Summary>(result);
			if (next.status === "ready") setState(next);
			else setRegroupError(next.status === "error" ? next.message : "The chart didn't change.");
		} catch (error) {
			setRegroupError(`The chart didn't change: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			setLoading(null);
		}
	}

	const title = `Sales by ${data.groupBy}, ${range}`;
	const cut = data.groupsTotal > data.groupsShown ? ` Showing ${data.groupsShown} of ${data.groupsTotal}.` : "";

	return (
		<figure className="chart">
			<figcaption>
				<strong>{title}</strong>
				<span className="sr-muted">
					{" "}
					· {number.format(data.totals.revenue)} Rs, {number.format(data.totals.orders)} orders, {number.format(data.totals.units)} units.{cut}
				</span>
			</figcaption>

			<div className="controls">
				{canCallTools && (
					<div role="group" aria-label="Group by">
						{(Object.keys(GROUP_LABELS) as GroupBy[]).map((g) => (
							<button key={g} type="button" aria-pressed={g === data.groupBy} disabled={loading !== null} onClick={() => regroup(g)}>
								{loading === g ? "Loading…" : GROUP_LABELS[g]}
							</button>
						))}
					</div>
				)}
				<div role="group" aria-label="Measure">
					{(Object.keys(MEASURE_LABELS) as Measure[]).map((m) => (
						<button key={m} type="button" aria-pressed={m === measure} onClick={() => setMeasure(m)}>
							{MEASURE_LABELS[m]}
						</button>
					))}
				</div>
			</div>

			{showTable ? (
				<table>
					<caption className="visually-hidden">{title}</caption>
					<thead>
						<tr>
							<th scope="col">{GROUP_LABELS[data.groupBy]}</th>
							<th scope="col" className="num">Revenue (Rs)</th>
							<th scope="col" className="num">Units</th>
							<th scope="col" className="num">Orders</th>
							<th scope="col" className="num">Share</th>
						</tr>
					</thead>
					<tbody>
						{data.groups.map((g) => (
							<tr key={String(g[data.groupBy])}>
								<th scope="row">{String(g[data.groupBy])}</th>
								<td className="num">{number.format(g.revenue)}</td>
								<td className="num">{number.format(g.units)}</td>
								<td className="num">{number.format(g.orders)}</td>
								<td className="num">{g.share_percent ?? "–"}%</td>
							</tr>
						))}
					</tbody>
				</table>
			) : (
				// The bars are drawing only: screen readers get the same numbers
				// from each row's label, and from the table view.
				<ol className="bars">
					{data.groups.map((g) => {
						const name = String(g[data.groupBy]);
						const detail = detailKey ? g[detailKey] : null;
						return (
							<li key={name} aria-label={`${name}: ${number.format(g[measure])} ${MEASURE_LABELS[measure]}`}>
								<span className="label">
									{name}
									{detail && <span className="sr-muted detail">{String(detail)}</span>}
								</span>
								<span className="track" aria-hidden="true">
									<span className="bar" style={{ width: `${(g[measure] / max) * 100}%` }} />
								</span>
								<span className="value" aria-hidden="true">
									{number.format(g[measure])}
								</span>
							</li>
						);
					})}
				</ol>
			)}

			<button type="button" className="link" onClick={() => setShowTable(!showTable)}>
				{showTable ? "Show as chart" : "Show as table"}
			</button>
			{regroupError && (
				<p className="sr-error" role="alert">
					{regroupError}
				</p>
			)}
		</figure>
	);
}
