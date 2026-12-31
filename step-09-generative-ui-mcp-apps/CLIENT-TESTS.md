# Step 09: client test checklist

Test the deployed server in **Claude (web)**, **Claude Desktop** and **ChatGPT**. Tick each box per client, and write what you saw in the "Differences" table at the end. The [MCP extension support matrix](https://modelcontextprotocol.io/extensions/client-matrix) (read 2026-12-31) lists MCP Apps as supported in all three, and not in Claude Code, which makes Claude Code a good place to check the text-only fallback (section 7).

Server: `https://learn-mcp-step-09.devmcp.workers.dev/mcp` (after the deploy)

Use a fresh chat for each prompt, so an earlier answer doesn't steer the model.

## 0. Before you start

- [ ] Signed in as a test user whose company has the sample data (240 orders), seeded with `npm run db:seed:step -- <company ID>`
- [ ] A second test user in a **second** company, for section 6
- [ ] The connector added in each client (each client's own connector settings, "add a custom connector", with the `/mcp` URL), signed in, and the company chosen
- [ ] The client lists `open_order_form` among the tools (proof it read the step 9 tool list, not an old cached one)

## 1. Rendering: the right screen appears

| # | Prompt | Expected | Claude web | Desktop | ChatGPT |
|---|---|---|---|---|---|
| 1 | Show me Karachi Foods' orders from March. | `list_orders`, orders table | [ ] | [ ] | [ ] |
| 2 | How did sales go month by month this year? | `get_sales_summary` (month), bar chart | [ ] | [ ] | [ ] |
| 3 | Which products sold best in the second quarter? | `get_sales_summary` (product, Q2 dates), chart | [ ] | [ ] | [ ] |
| 4 | I want to take a new order. | `open_order_form`, empty form | [ ] | [ ] | [ ] |
| 5 | New order for Margalla Mart: 10 bags of basmati rice and 4 tins of cooking oil. | form opens **filled in**; no order created yet | [ ] | [ ] | [ ] |
| 6 | What's our average order value? | `answer_business_question`, text, **no** screen | [ ] | [ ] | [ ] |
| 7 | Show me sales in March. | table or chart: note which | | | |

For each screen that appears:

- [ ] It loads in a second or two and doesn't stay on "Loading…"
- [ ] Its height fits its content: no inner scroll bar on a short result, no blank space below
- [ ] At a normal desktop width the orders table shows Units and Value without scrolling sideways
- [ ] The model's reply doesn't repeat every row or number the screen already shows
- [ ] Narrow the window (or use the client's phone app): names wrap, the form's product picker gets its own row, nothing is cut off

## 2. Theming

Switch the client between light and dark in its own settings, with a screen on view.

- [ ] Text is readable in both themes, and the bars, buttons and form fields are visible
- [ ] No black or white box behind the widget: it sits in the client's own card
- [ ] The widget follows the switch without a reload (if it only changes after a reload, note it)
- [ ] The font looks like the client's own (if it's a plain system font instead, note it)
- [ ] Press Tab through the order form: every field and button shows a focus ring

## 3. Tool callbacks: the widget calls the server through the client

- [ ] Orders table, **Next** and then **Previous**: the rows change, and "21–40 of …" is right
- [ ] Sales chart, **Product** then **Customer**: the chart regroups over the same dates; **Units** and **Orders** switch with no wait
- [ ] Order form, **Create order** (prompt 5, after removing anything you don't want): a receipt with an SO number appears
- [ ] Then ask in the same chat **"What was the total?"**: the model knows, and doesn't create another order
- [ ] Then ask **"Show me today's orders"**: the new order is there, once
- [ ] Double-click **Create order** on a new form: still only **one** new order (check with "show me today's orders")
- [ ] If the client asks you to approve a tool call before the widget's call runs, note it (section 8)
- [ ] If a screen shows **"ask in the chat for the next page"** or a **Send to chat** button instead, this client doesn't let widgets call tools: note it, and try **Send to chat**, which should hand the order to the model to confirm

## 4. Error states

- [ ] **Nothing matches:** "Show me orders for a customer called Zebra Traders": the server's own sentence, not an empty table
- [ ] **Empty company:** as the second user, before seeding, "Sales by month": "no sales" in words, no empty chart
- [ ] **Form checks:** leave a product line empty and press **Create order**: the message appears in the form, and **no** tool call is made. Fix it: the message goes away
- [ ] **Lost connection:** open the orders table, turn your network off, press **Next**: "The page didn't load", and the old rows stay. Turn the network back on and press **Next** again
- [ ] **Removed member, so the server refuses (also a tenant test):** user B is a member of A's company and has both the orders table and a filled-in order form open. An admin removes B with `remove_member`. B presses **Next**: an error, and **no** new rows. B presses **Create order**: an error in the form, entries kept, and **no** order in A's company (check as the admin)

## 5. Reloading after a change

- [ ] After a redeploy that changes a widget, the client shows the new version. Claude Desktop caches widgets: fully quit it (not just close the window) and reopen. If a client keeps the old one, the fix is to bump the version in the widget's `ui://` address (`-v1` to `-v2` in `src/widgets.ts`)

## 6. Tenant isolation (submission checklist)

- [ ] As the second company's user, prompts 1, 2 and 4 show only that company's orders, sales, customers and products
- [ ] The order form's customer and product lists contain nothing from the first company
- [ ] An order created in the second company's form doesn't appear for the first company

## 7. No screens: the text fallback (Claude Code or MCP Inspector)

- [ ] Prompts 1 and 2 answer with the text table the tool returns, with nothing missing
- [ ] Prompt 5 doesn't create an order by itself: the model reads it back and asks for a yes, then uses `create_order`

## 8. Differences between clients

Fill in what you actually saw. Anything marked "?" is not documented anywhere I could check: your observation is the evidence.

| What | Claude web | Claude Desktop | ChatGPT |
|---|---|---|---|
| Screens render at all | | | |
| Which screen for prompt 7 ("sales in March") | | | |
| Card and border around the widget | | | |
| Follows a light/dark switch without reload | | | |
| Uses the client's font | | | |
| Widget can call tools (Next, regroup, Create order work) ? | | | |
| Model knows about a form order ("What was the total?") ? | | | |
| Asks you to approve a widget's tool call ? | | | |
| Keeps an old widget after a redeploy | | | |
| Phone app layout | | | |

Save one screenshot per client as `claude.png` and `chatgpt.png` in this folder, each showing a widget in the chat, with anything private cropped out.
