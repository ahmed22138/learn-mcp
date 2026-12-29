# Step 07 notes: Multi-Tenant Architecture

Live server: https://learn-mcp-step-07.devmcp.workers.dev/mcp
Route: Semester edition / On my own / FDE Hackathon   (keep one)
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

<in your own words: what step 07 added to the server (tenant context, tenant router, dedicated database, company tools), and why a client like Stockroom needs it>

How to run it (from this folder):

```powershell
npm install
npm run dev          # local Worker, using .dev.vars and .env.connector-dev
npm test             # all tests, including the cross-tenant suite in test/tenancy/ (about 14 minutes: it uses real Neon test databases)
npm run deploy       # cf deploy
npm run db:migrate:all   # migrations across every tenant database
```

## My decisions

<in your own words: the choices you made, and anything Claude proposed that you changed, refused or fixed. For example: why the enterprise database is in the same Neon project, and what you thought of members joining by SSO as "member" rather than "admin">

## Evidence

**Resources this step uses** (its own; earlier steps keep theirs):

| What | Name |
| --- | --- |
| Worker | `learn-mcp-step-07` |
| D1 sign-in database | `learn-mcp-step-07-auth` |
| KV namespace (settings cache) | `learn-mcp-step-07-settings` |
| Neon branch (shared tier) | `step-07`, database `neondb` |
| Neon database (dedicated tier) | `enterprise_1` on the `step-07` branch |
| Hyperdrive configs | `learn-mcp-step-07` and `learn-mcp-step-07-enterprise-1`, both with caching off |

**Tests:** `npm test` passed with 22 files and 286 tests on 28 December 2026 (UTC). The cross-tenant results are in [TENANCY.md](TENANCY.md#cross-tenant-results).

**Which database a company's queries reached:** every database call logs one line with the company, its tier and its Hyperdrive binding, never any data. The live log is `npx cf observability tail --worker learn-mcp-step-07`. Alpha's `list_orders` on the deployed server logged:

```text
"event":"db_query","orgId":"vbp2BX0bzYwi7SbudhIWUIZVLTlR3gCt","tier":"shared","database":"HYPERDRIVE","mode":"read"
```

**Screenshots:**
- `claude.png` and `chatgpt.png`: Alpha's owner, in each client, sees only Alpha's orders (shared tier).
- <add: the second user in another company seeing only their own data, and a cross-company request being refused, in both clients>

## What I tested in Claude and ChatGPT

<in your own words: which prompts you tried as which user, what each client answered, and anything that surprised you (for example, whether the company picker looped)>

## Practice

Practice: <your answers, given before you saw the key>   (https://panaversity.github.io/learn-mcp/practice/step-07.html)

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
