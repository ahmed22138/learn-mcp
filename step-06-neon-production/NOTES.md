# Step 06 notes: Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security

Live server: https://learn-mcp-step-06.devmcp.workers.dev/mcp
Route: Semester edition / On my own / FDE Hackathon   (keep one)
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

<in your own words>

## My decisions

<in your own words: the choices you made, and anything Claude proposed that you changed, refused or fixed>

## Which check catches which bug

The server has two guards against one company seeing another's rows: each tool query's own `org_id = $1`, and row-level security on every business table (`db/migrations/0006`), with the company set per transaction by `forTenant` (`src/db.ts`). Each check below tests a different guard, so each catches different bugs. To prove it, each bug was planted on purpose, the two checks were run, and the bug was removed (29 December 2026).

| Planted bug | Data matrix (`test/data-matrix.test.ts`) | Query check (`test/query-check.test.ts`) |
| --- | --- | --- |
| 1. The `orders` policy's `WITH CHECK` set to `true` | **Caught.** Writing an order for company B while A was set went through, and the catalog check found the policy no longer matched its rule. | Missed. No tool tries to write another company's row, so every tool still answered correctly. |
| 2. `get_sales_summary`'s totals query run on its own connection, outside `forTenant` | **Caught.** With no company set, row-level security showed that query nothing, so A's totals came back as 0 orders instead of 240 (by month, product and customer). | Missed. As the owner, the query sees every row, and its own `org_id = $1` still picks A's: the right answer. |
| 3. `list_orders` joining `orders` with no company condition (`ON true`) | Missed. Row-level security still hid every other company's orders, so A saw exactly its own 240. | **Caught.** With the policies bypassed, A's list counted 1,202 orders (every company's in the test database), and B's order SO-9001 appeared in a search for "Bravo". |

How each check works:

- **The data matrix** acts as company A, through the connector role the Worker uses, against every business table and every tool. It checks that A sees none of B's rows, can't write or move a row into B, sees nothing with no company set, and gets exactly its own numbers back from every tool. It tests row-level security and `forTenant`, so it misses a query that forgets `org_id`: the policies cover for it.
- **The query check** calls every tool again as A, but with the Worker connected as the owner, which has `BYPASSRLS` and skips every policy. Now only each query's own `org_id` filter keeps B out, so a query without one leaks. It tests the queries, so it can't see policy or transaction bugs: the owner skips those anyway.

Why this matters: neither guard is enough alone. Bug 3 would ship silently with only the matrix, and the day a policy was dropped or the Worker connected as the wrong role, every company would see every order. Bugs 1 and 2 would ship with only the query check. The checklist item needs both to pass.

Other checks from lesson 19.10 that run with the matrix:

- every table that has `org_id` has row-level security enabled and forced, with one policy whose `USING` and `WITH CHECK` are both `org_id = current_setting('app.tenant_id', true)`
- the connector can reach no `SECURITY DEFINER` function, no view that isn't `security_invoker` and no materialized view
- neither the owner nor the connector may `TRUNCATE` a business table (TRUNCATE ignores row-level security)
- `test/roles.test.ts`: the connector has no `BYPASSRLS` and isn't in `neon_superuser`
- `test/logs.test.ts`: a failed tool logs only company, tool, outcome, error code and time, never the row from a Postgres error
- `test/create-order.test.ts`: another company's customer gets the same "not found" words as a customer that doesn't exist

## Practice

Practice:its real good for pratice for mcp work

## Reflection

- What I learned:the mcp bootcamp 
- What was hard, and how I got past it:the heard is mcp build the step 06 is diffcult but i completed 
- What I will learn next on my own:how the mcp build and work 
