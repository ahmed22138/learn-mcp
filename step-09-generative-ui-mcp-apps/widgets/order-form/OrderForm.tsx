import type { App } from "@modelcontextprotocol/ext-apps";
import { useEffect, useRef, useState } from "react";
import { toToolState, useToolResult } from "../shared/useToolResult.ts";
import "./order-form.css";

/** open_order_form's structuredContent (src/order-tools.ts). */
interface FormChoices {
	customers: { name: string; email: string; city: string }[];
	products: { name: string; sku: string | null; listPrice: number }[];
	customersTotal: number;
	productsTotal: number;
	today: string;
	prefill: { customer: string | null; items: { product: string; quantity: number }[] };
}

/** create_order's structuredContent. */
interface CreatedOrder {
	orderNo: string;
	orderDate: string;
	customer: string;
	city: string;
	lines: { lineNo: number; product: string; quantity: number; unitPrice: number; amount: number }[];
	total: number;
}

interface Line {
	key: number;
	product: string;
	quantity: string;
}

/** The form's starting point: today, and whatever the model filled in, matched to the catalogue. */
function initialForm(choices: FormChoices) {
	const want = choices.prefill.customer?.toLowerCase();
	const matches = want ? choices.customers.filter((c) => c.name.toLowerCase() === want || c.email.toLowerCase() === want) : [];
	const byName = new Map(choices.products.map((p) => [p.name.toLowerCase(), p.name]));
	const lines = choices.prefill.items.map((item, i) => ({
		key: i,
		product: byName.get(item.product.toLowerCase()) ?? "",
		quantity: String(item.quantity),
	}));
	const unmatched = choices.prefill.items.filter((item) => !byName.has(item.product.toLowerCase())).map((item) => item.product);
	return {
		// Only one exact match is safe to preselect: two customers may share a name.
		customer: matches.length === 1 ? matches[0]!.email : "",
		lines: lines.length > 0 ? lines : [{ key: 0, product: "", quantity: "1" }],
		notes: [
			...(want && matches.length !== 1 ? [`Pick the customer: “${choices.prefill.customer}” ${matches.length > 1 ? "matches more than one" : "wasn't found"}.`] : []),
			...(unmatched.length > 0 ? [`Not in the catalogue, so left blank: ${unmatched.map((p) => `“${p}”`).join(", ")}.`] : []),
		],
	};
}

export function OrderForm() {
	const { app, state } = useToolResult<FormChoices>("Stockroom order form");
	if (state.status === "waiting") return <p className="sr-muted">Opening the order form…</p>;
	if (state.status === "error") return <p className="sr-error" role="alert">{state.message}</p>;
	if (state.data.customers.length === 0 || state.data.products.length === 0) return <p className="sr-muted">{state.text}</p>;
	// key: a new tool result starts a fresh form.
	return <Form key={JSON.stringify(state.data.prefill)} app={app} choices={state.data} />;
}

function Form({ app, choices }: { app: App | null; choices: FormChoices }) {
	const [start] = useState(() => initialForm(choices));
	const [customer, setCustomer] = useState(start.customer);
	const [orderDate, setOrderDate] = useState(choices.today);
	const [lines, setLines] = useState<Line[]>(start.lines);
	const [nextKey, setNextKey] = useState(start.lines.length);
	const [error, setError] = useState<string | null>(null);
	const [sending, setSending] = useState(false);
	const [created, setCreated] = useState<CreatedOrder | null>(null);
	// A ref, not state: two quick clicks both see it at once, so one order only.
	const inFlight = useRef(false);
	// Any change answers the last problem, so the old message goes.
	useEffect(() => setError(null), [customer, orderDate, lines]);

	const locale = app?.getHostContext()?.locale;
	const rupees = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
	const price = new Map(choices.products.map((p) => [p.name, p.listPrice]));
	const chosen = new Set(lines.map((l) => l.product).filter(Boolean));
	const total = lines.reduce((sum, l) => sum + (price.get(l.product) ?? 0) * (Number(l.quantity) || 0), 0);
	const canCallTools = app?.getHostCapabilities()?.serverTools !== undefined;

	const update = (key: number, change: Partial<Line>) => setLines(lines.map((l) => (l.key === key ? { ...l, ...change } : l)));

	/** The same rules create_order enforces, checked here first so the user can fix them in place. */
	function problem(): string | null {
		if (!customer) return "Pick a customer.";
		if (!orderDate || orderDate > choices.today) return `Pick a date up to today (${choices.today}).`;
		if (lines.some((l) => !l.product)) return "Pick a product on every line, or remove the empty line.";
		if (lines.some((l) => !/^\d+$/.test(l.quantity) || Number(l.quantity) < 1 || Number(l.quantity) > 10_000)) {
			return "Each quantity must be a whole number from 1 to 10,000.";
		}
		return null;
	}

	const items = () => lines.map((l) => ({ product: l.product, quantity: Number(l.quantity) }));
	const customerLabel = () => {
		const c = choices.customers.find((x) => x.email === customer);
		return c ? `${c.name} (${c.email})` : customer;
	};

	/**
	 * Creates the order by calling create_order back through the host. The
	 * host sends this tools/call to /mcp with the signed-in user's token, so the
	 * server checks the user and company again and runs every create_order
	 * check, exactly as when the model calls the tool. Pressing the button is
	 * the user's yes; the widget sends no company or user ID.
	 */
	async function submit() {
		const why = problem();
		if (why) return setError(why);
		if (!app || inFlight.current) return;
		inFlight.current = true;
		setSending(true);
		setError(null);
		try {
			// The email, not the name: two customers may share a name, never an email.
			const result = await app.callServerTool({ name: "create_order", arguments: { customer, orderDate, items: items() } });
			const outcome = toToolState<CreatedOrder>(result);
			if (outcome.status !== "ready") {
				// The server's advice, such as a product that was just removed. The
				// form keeps everything the user entered, to fix and try again.
				setError(outcome.status === "error" ? outcome.message : "The order was not created.");
				return;
			}
			setCreated(outcome.data);
			await tellModel(app, outcome.data);
		} catch (cause) {
			// We don't know whether it reached the server, so don't invite a blind retry.
			setError(
				`No answer from the server (${cause instanceof Error ? cause.message : String(cause)}). The order may or may not have been created: check with list_orders before trying again.`,
			);
		} finally {
			inFlight.current = false;
			setSending(false);
		}
	}

	/** For hosts that can't pass a widget's tool calls on: hand the order to the model in the chat instead. */
	async function sendToChat() {
		const why = problem();
		if (why) return setError(why);
		const text = `Please create this order: customer ${customerLabel()}, date ${orderDate}, ${items()
			.map((i) => `${i.quantity} × ${i.product}`)
			.join(", ")}.`;
		try {
			await app?.sendMessage({ role: "user", content: [{ type: "text", text }] });
		} catch {
			setError(`This app can't take the order from the form. Copy it into the chat: ${text}`);
		}
	}

	if (created) {
		return (
			<section className="receipt" aria-live="polite">
				<h2>Order {created.orderNo} created</h2>
				<p className="sr-muted">
					{created.customer} ({created.city}), {created.orderDate}. Prices are today's list prices.
				</p>
				<table>
					<thead>
						<tr>
							<th scope="col">Product</th>
							<th scope="col" className="num">Qty</th>
							<th scope="col" className="num">Price</th>
							<th scope="col" className="num">Amount (Rs)</th>
						</tr>
					</thead>
					<tbody>
						{created.lines.map((l) => (
							<tr key={l.lineNo}>
								<td>{l.product}</td>
								<td className="num">{l.quantity}</td>
								<td className="num">{rupees.format(l.unitPrice)}</td>
								<td className="num">{rupees.format(l.amount)}</td>
							</tr>
						))}
					</tbody>
					<tfoot>
						<tr>
							<th scope="row" colSpan={3}>Total</th>
							<td className="num">{rupees.format(created.total)}</td>
						</tr>
					</tfoot>
				</table>
			</section>
		);
	}

	return (
		<form
			className="order-form"
			onSubmit={(event) => {
				event.preventDefault();
				void (canCallTools ? submit() : sendToChat());
			}}
		>
			<h2>New order</h2>
			{start.notes.map((note) => (
				<p key={note} className="sr-warning">
					{note}
				</p>
			))}

			<div className="row">
				<label>
					Customer
					<select value={customer} onChange={(e) => setCustomer(e.target.value)} required>
						<option value="">Pick a customer…</option>
						{choices.customers.map((c) => (
							<option key={c.email} value={c.email}>
								{c.name} · {c.city}
							</option>
						))}
					</select>
				</label>
				<label>
					Date
					<input type="date" value={orderDate} min="2000-01-01" max={choices.today} onChange={(e) => setOrderDate(e.target.value)} required />
				</label>
			</div>

			<fieldset>
				<legend>Lines</legend>
				{lines.map((line, i) => (
					<div className="line" key={line.key}>
						<label>
							<span className="visually-hidden">Product, line {i + 1}</span>
							<select value={line.product} onChange={(e) => update(line.key, { product: e.target.value })}>
								<option value="">Pick a product…</option>
								{choices.products.map((p) => (
									// Each product once per order, as create_order requires.
									<option key={p.name} value={p.name} disabled={chosen.has(p.name) && p.name !== line.product}>
										{p.name} · {rupees.format(p.listPrice)} Rs
									</option>
								))}
							</select>
						</label>
						<label>
							<span className="visually-hidden">Quantity, line {i + 1}</span>
							<input
								type="number"
								inputMode="numeric"
								min={1}
								max={10_000}
								step={1}
								value={line.quantity}
								onChange={(e) => update(line.key, { quantity: e.target.value })}
							/>
						</label>
						<span className="num amount">{rupees.format((price.get(line.product) ?? 0) * (Number(line.quantity) || 0))}</span>
						<button
							type="button"
							className="remove"
							aria-label={`Remove line ${i + 1}`}
							disabled={lines.length === 1}
							onClick={() => setLines(lines.filter((l) => l.key !== line.key))}
						>
							×
						</button>
					</div>
				))}
				<button
					type="button"
					disabled={lines.length >= Math.min(50, choices.products.length)}
					onClick={() => {
						setLines([...lines, { key: nextKey, product: "", quantity: "1" }]);
						setNextKey(nextKey + 1);
					}}
				>
					Add a line
				</button>
			</fieldset>

			<p className="total">
				Total at today's list prices: <strong>{rupees.format(total)} Rs</strong>
			</p>
			{error && (
				<p className="sr-error" role="alert">
					{error}
				</p>
			)}
			<button type="submit" className="primary" disabled={sending}>
				{sending ? "Creating…" : canCallTools ? "Create order" : "Send to chat"}
			</button>
			{!canCallTools && <p className="sr-muted">This app can't create orders from the form, so the order goes to the chat to be confirmed there.</p>}
		</form>
	);
}

/**
 * Tells the model, quietly, that the order now exists, so it won't offer to
 * create it again and can answer "what was the total?". Nothing is posted in
 * the chat: the receipt in the form is what the user sees.
 */
async function tellModel(app: App, order: CreatedOrder) {
	if (!app.getHostCapabilities()?.updateModelContext) return;
	try {
		await app.updateModelContext({
			content: [
				{
					type: "text",
					text: `The user created order ${order.orderNo} in the order form: ${order.customer}, ${order.orderDate}, ${order.lines
						.map((l) => `${l.quantity} × ${l.product}`)
						.join(", ")}, total ${order.total} rupees. It is already saved: don't create it again.`,
				},
			],
		});
	} catch {
		// The receipt is already on screen; this is only for the model.
	}
}
