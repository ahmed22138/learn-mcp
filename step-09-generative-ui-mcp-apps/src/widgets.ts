import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built by npm run build:widgets (scripts/build-widgets.ts): one self-contained
// HTML file per widget, bundled into the Worker as text at build time.
import orderFormHtml from "../widgets/dist/order-form.html?raw";
import ordersTableHtml from "../widgets/dist/orders-table.html?raw";
import salesChartHtml from "../widgets/dist/sales-chart.html?raw";

/**
 * The widgets this server offers. Each is a fixed screen (book lesson 20.10):
 * the model picks one by calling the tool linked to it, and the widget fills
 * itself from that tool's result.
 *
 * The URI carries a version because hosts cache widgets, Claude Desktop
 * especially. Bump it (v1 -> v2) whenever a widget changes in a way an old
 * cached copy would get wrong.
 */
export const WIDGETS = {
	ordersTable: {
		uri: "ui://stockroom/orders-table-v1.html",
		title: "Orders table",
		description: "Orders table: the company's individual orders, newest first, with Previous and Next. Shown with list_orders when the user wants to look through orders.",
		html: ordersTableHtml,
	},
	salesChart: {
		uri: "ui://stockroom/sales-chart-v1.html",
		title: "Sales chart",
		description: "Sales chart: bars of revenue, units or orders by month, product or customer, which the user can regroup, with a table view. Shown with get_sales_summary for totals, trends and rankings.",
		html: salesChartHtml,
	},
	orderForm: {
		uri: "ui://stockroom/order-form-v1.html",
		title: "Order form",
		description: "Order form: the user picks customer, date, products and quantities, sees the total, and presses Create order, which calls create_order. Shown with open_order_form when the user starts a new order.",
		html: orderFormHtml,
	},
} as const;

/**
 * Registers every widget as a ui:// resource. The HTML is the same for every
 * company and holds no data at all: a widget gets its data only from the tool
 * result the host passes in, so there is nothing here to keep apart between
 * tenants and the result may be cached by anyone.
 */
export function registerWidgets(server: McpServer): void {
	for (const widget of Object.values(WIDGETS)) {
		registerAppResource(
			server,
			widget.title,
			widget.uri,
			{
				description: widget.description,
				mimeType: RESOURCE_MIME_TYPE,
				_meta: {
					ui: {
						// No csp: the host's default blocks every outside address,
						// and a widget loads nothing from outside (the build checks).
						// The widgets paint no background of their own (theme.css), so ask for the host's card.
						prefersBorder: true,
					},
				},
			},
			async () => ({
				contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html }],
			}),
		);
	}
}
