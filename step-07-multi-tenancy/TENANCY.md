# Tenancy decision record: Stockroom sales server (step 07)

**Status:** proposed, before any code changes in step 07. Results of the cross-tenant suite are added at the end once it exists.

## Context

Stockroom is signing many small distributors on a shared plan, plus one large retailer that wants its own database and its own sign-in. One deployment (`learn-mcp-step-07`) has to serve all of them. A single row leaking from one company to another would end Stockroom's business.

Steps 4 to 6 already gave us:

- **A company on every token.** The user picks the company when they connect, and Better Auth seals it into the token as `org_id`. `resolveCaller()` re-reads membership and role from D1 on every request.
- **`org_id` on every business table**, as part of every primary key and unique rule (`db/migrations/0004`).
- **Forced row-level security.** Every policy uses `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)` (`0006`). The Worker connects as `stockroom_connector`, which has no `BYPASSRLS` (`0005`).
- **One way into Neon:** `forTenant()` in `src/db.ts`. It opens one transaction and sets the company with `set_config(..., true)` from the token. Every query also says `org_id = $1`.

## The three isolation models

| | Shared schema + RLS ("pool") | Schema per tenant ("bridge") | Database or Neon project per tenant ("silo") |
|---|---|---|---|
| **Isolation** | Logical. Postgres filters every row by `app.tenant_id`, and forced RLS covers a query that forgets its `WHERE`. It is only as strong as the one place that sets the company, and as safe as whoever holds the connector password (19.10). Unique keys, errors, counts and sequences can still leak unless `org_id` is in every key (19.10). | Depends on `search_path` being set right on every connection. A forgotten setting reads whichever schema was used last, so it fails open (19.7). | Physical. Different databases, and with a Neon project also different compute and storage. A wrong query can't reach another company's rows because they aren't on that connection. |
| **Cost** | A few rows per company. One compute and one Hyperdrive config for everyone (19.7). | A set of tables per company. It saves no operational work or cost compared with a database per tenant (Neon guide). | One database each, often with its own compute, plus one Hyperdrive config per database. Scale-to-zero makes idle Neon projects nearly free (Neon guide). The limit is how many projects your plan allows (see below). |
| **Migrations** | Run once (19.7). | Run once per schema. Thousands of schemas strain the catalog (19.7). | Run once per database. You need a loop over a tenant catalog, plus a way to see which tenant is on which version (Neon guide). |
| **Noisy neighbours** | One company's heavy queries slow everyone on the shared compute (19.7). The answer is per-company limits, and moving a big company out. | The same as shared, because it's the same compute. | Solved with a Neon project, which has its own compute that scales on its own. Not solved by a second database inside the same project, which still shares that branch's compute. |
| **Backups and restore** | Restoring the branch restores every company at once. Restoring one company means exporting its rows through the connector role (19.10, F7 item 10). | Point-in-time recovery per customer is limited (Neon guide). | A Neon project gives per-customer point-in-time restore without touching anyone else (Neon guide). It can also have its own backup schedule, such as `pg_dump` to the client's own storage. |
| **Compliance and residency** | All data sits in one region (our project is `aws-us-east-2`). Export and delete work by `org_id` (19.7). Fine for most small distributors. | Export or delete means copying or dropping a schema. The region is still shared. | Each Neon project can live in a region the contract names. That makes it the answer to "our data must stay in country X" (19.7, 18.9, Neon guide). Offboarding means dropping a database or project. |

**Neon facts that shape the choice:**

- **Neon recommends a project per tenant** wherever you can, and not a branch per customer, because branches share storage with their parent and are meant for dev and test.
- **The sources disagree on how many projects you get.** The Neon guide puts 100 projects on the Launch plan, while the book's field guide F2 lists 100 projects on the free plan. Check this on Neon's plans page before promising a client a dedicated tier on a free account.
- **Roles made in the Neon console, API or CLI** without `--access` belong to `neon_superuser`, which carries `BYPASSRLS`. A dedicated database therefore needs its connector role created through SQL, as our migration `0005` already does.
- **Pooling works per transaction.** Neon's pooler and Hyperdrive both lend out connections one transaction at a time, which is why the company must be set with `set_config(..., true)` (19.9), and why Hyperdrive query caching stays off on every config, dedicated ones included.

## Decision

1. **Shared schema with row-level security is the default for every company** (the "shared" tier). It costs the least, needs one migration run, and is what the server already does well. The isolation comes from three layers: the token is the only source of the company, `forTenant()` is the only place that sets it, and forced RLS backs up `org_id = $1` in every query.
2. **A dedicated Neon database for an "enterprise" tier.** We offer it to a company that needs one or more of the following: data in a named country, its own backup or restore schedule, a size or load that would slow the shared tier, or a contract that forbids shared tables.
   - **It runs the same migrations**, including the connector role and RLS. If a dedicated database ever ends up with a second company's rows by mistake, RLS still keeps them apart.
   - **It sits behind its own Hyperdrive config**, with caching off.
   - **The tools never know the tier.** Only the tenant router does.
3. **We are not using schema per tenant.** It costs about the same as a database per tenant and isolates less, because a forgotten `search_path` fails open. Neon advises against it for SaaS.
4. **We are not deploying per tenant.** That would mean many Workers to update, and step 18's cross-client tests on each one. One deployment with a per-company sign-in (Better Auth SSO) covers the enterprise retailer's "own sign-in" request.

**Where the enterprise database lives (the learner's decision).** Should it live *inside the existing Neon project* or in *its own Neon project*?
- **Inside the existing project** is cheaper and simpler. But it shares compute and point-in-time restore with everyone, so it fixes neither the noisy neighbour nor per-customer restore.
- **Its own project** gives it its own compute, region and restore, which is what the enterprise tier promises. The cost is one more project to migrate and watch.

**Chosen: inside the existing Neon project**, as the database `enterprise_1` on the `step-07` branch, behind `HYPERDRIVE_ENTERPRISE_1`.

*Reason (in the learner's own words):* _to be written._

**What this choice means in practice:**
- **Isolation.** The enterprise company's rows are in their own database, so a query on the shared database can never reach them.
- **Compute and restore are shared.** The enterprise database runs on the same compute as the shared tier, and point-in-time restore works per branch, so restoring it restores the shared database too. A neighbour's load still reaches it.
- **One connector password for both.** Neon roles belong to the branch, so both Hyperdrive configs log in as the same `stockroom_connector` with the same password. `npm run db:connector-password:step` fills `hyperdrive.json` and `hyperdrive-enterprise-1.json` in one reset, and any rotation has to update both configs.
- **When to move it to its own project:** a contract names another region, or the client needs restore for itself alone, or its load slows the shared tier.

**When to revisit.** Revisit this decision when any of these happens:
- the shared tier's compute is busy enough that one company slows the others,
- a contract names a region other than `aws-us-east-2`,
- a client needs restore for their company alone,
- the number of enterprise tenants grows to where migrating each one by hand is error-prone. At that point add a tenant catalog with a schema version per tenant, as Neon's guide describes.

## Where this server touches company data today, and how each place gets the tenant

This is what `step-07-multi-tenancy/src` does now, copied from step 06. "Plan" is what step 07 changes, not done yet.

### The source of the tenant (one place)

| Place | Today | Plan |
|---|---|---|
| Access token (`src/auth-plugins.ts`) | `customAccessTokenClaims` puts the active organization in `org_id`. The token is minted only for members (`isMember`). | Unchanged. This stays the only place the company enters the system. |
| `resolveCaller()` (`src/caller.ts`) | Reads `sub` and `org_id` from the verified token, re-reads the role from D1 on every request, and answers 403 if the user is no longer a member. | **Done (instruction 3):** `src/tenant.ts` replaces `caller.ts`. `resolveTenant(claims)` returns a frozen `{ orgId, userId, role, tier, requestId, clientId, scopes }` and passes it to `createServer()` and so to every handler. `tier` is `"shared"` for everyone until instruction 4 reads the tenants table. Tests: `test/tenant-context.test.ts` (removed member, demoted admin, smuggled company or user argument) and `test/tenant.test.ts` (key, object name and envelope helpers). |
| `/select-company` and `/consent` pages (`src/pages.ts`) | Users pick from their own memberships. `set-active` is checked by Better Auth. | Unchanged. A cross-tenant test confirms that picking a company you don't belong to can't produce a token. |

### Tools (13 after instruction 5)

| Tool | Data it touches | How it gets the tenant | Plan |
|---|---|---|---|
| `get_my_access` | The caller itself | `caller` | Add `tier` to the output. |
| `list_company_members` | D1 `member` and `user` | `caller.orgId` passed to `listCompanyMembers()` | Take the tenant context. Admin check unchanged. |
| `describe_schema` | Postgres catalog, with no company rows | `forTenant()` → `db.catalog()` | Through the router, so an enterprise company sees *its* database's schema. |
| `answer_business_question` | Neon sales tables | `forTenant()` | Through the router. |
| `compare_designs` | Neon sales tables | `forTenant()` | Through the router. |
| `list_orders` | Neon orders | `forTenant()` | Through the router. **Bind the page cursor to company and user** (F9: page handles carry the tenant and are refused on mismatch). Today it holds only date, id and a fingerprint of the filters. |
| `get_sales_summary` | Neon orders | `forTenant()` | Through the router. |
| `create_order` | Neon customers, products, orders and lines (write) | `forTenant(..., "write")` with an advisory lock keyed by company | Through the router. Re-check the role before writing (already done per request). |

**Done (instruction 5), in `src/company-tools.ts`:**

| Tool | Who | Data it touches | Annotations |
|---|---|---|---|
| `list_my_companies` | anyone | D1 memberships of the caller's own `userId` | read-only. It tells the user to reconnect to work in another company; no tool changes the company a token speaks for. |
| `get_company_settings` | anyone | Neon `company_settings` through the router, cached in KV | read-only |
| `update_company_settings` | admin | Neon (write), then deletes the KV entry | not read-only, not destructive, idempotent |
| `invite_member` | admin | D1 `invitation` through Better Auth's adapter, `organizationId` from the context | not destructive, idempotent: it renews a pending invitation |
| `remove_member` | admin | D1 `member`, plus that user's refresh tokens and saved approvals for this company, and pending invitations | **destructive**, idempotent |

- **People are named by email, and only within the caller's company.** An address that isn't a member gets the same reply whether it belongs to nobody or to someone in another company.
- **Members get a `Forbidden (403)` reply** from every admin-only tool. The role is read fresh on every request.
- **Removal rules:**
  - owners can't be removed;
  - only an owner can remove an admin;
  - nobody can remove themselves.
  - A removed member's access token fails on its next call, and they can't refresh back in.

### Resources and prompts

None are registered today: step 3's notes resources and prompts were left behind when the server moved to Neon in step 5. Any that come back must build URIs with `tenantKey()`, must read only through the tenant context, and must return `cacheScope: "private"` when the result depends on the caller.

### Neon (the data layer)

| Place | Today | Plan |
|---|---|---|
| `forTenant()` / `withClient()` (`src/db.ts`) | One Hyperdrive binding (`env.HYPERDRIVE`) | **Done (instruction 4):** `connectionStringFor(tenant)` is the tenant router. It picks `env.HYPERDRIVE` or the company's own binding, and refuses when a binding is missing or doesn't match the tier, never falling back to the shared database. Inside, it's the same transaction and the same `set_config`. No tool changed. |
| Tenants table | Doesn't exist | **Done:** migration `0007_tenants.sql` adds `tenants (org_id, tier, db_binding)` in the shared database. RLS is forced, the Worker can only SELECT, and a CHECK ties the binding to the tier. No row means shared. It's read once per request in `resolveTenant()`, after the membership check. Rows are written with `npm run db:tenant:set`. **Deliberately not cached in KV.** A stale tier would send a company's reads, and worse its writes, to the database it just left, for as long as the entry lived, and `db:tenant:set` runs in Node with no way to clear the Worker's cache. The cost is one extra round trip to the shared database per request. Revisit with a short TTL and a "drain" procedure if that round trip shows up in latency. |
| Migrations (`scripts/migrate.ts`) | One branch per run | **Done:** `npm run db:migrate:all` migrates the shared database first, then every dedicated database the tenants table names. The owner connection strings come from `.env.step-07` and one `.env.<name>` per binding. It checks all of them before it starts. It refuses to run as a role without `BYPASSRLS`, which would see no tenants rows and silently skip every dedicated database. |
| Identity columns (`order_id`, `customer_id`, …) | One `GENERATED … AS IDENTITY` sequence per table, shared by all companies on the shared tier | **Finding, no change yet.** A company that creates two orders can tell from the gap how many orders other companies made in between, a covert channel from 19.10. `order_id` never appears in tool output, but it does appear inside the `list_orders` cursor. Bring this to the "Talk it through" discussion and decide whether to fix it, for example with a cursor that holds no raw IDs. |

### Workers KV

| Place | Today | Plan |
|---|---|---|
| Settings | No KV binding since step 5 | **Done:** the namespace `learn-mcp-step-07-settings`, bound as `SETTINGS_CACHE`. The only key is `tenantKey(ctx, "settings")` → `org:<orgId>:settings`, never built from tool input. Neon (`0008_company_settings.sql`, forced RLS) is the source of truth, and KV is a five-minute cache that `update_company_settings` deletes. A damaged entry counts as a miss. **Limit:** KV is eventually consistent, so another Cloudflare location can serve the old settings for up to about a minute after a change. That's acceptable for display settings; anything that must never be stale is read from Neon. |

### Logs

| Place | Today | Plan |
|---|---|---|
| `tool_error` (`src/tool-results.ts`) | `{ tool, orgId, outcome, code, at }`, written on errors only | One line for every tool call, as F9 asks: `{ requestId, orgId, userId, clientId, tool, outcome, durationMs }`. Never the token, the inputs or any rows. Refusals before the token check log nothing. |
| `db_connection_error` (`src/db.ts`) | `{ code }` only | Add `requestId` and `orgId`, so an outage can be traced to the requests it hit. |

### Background work, Durable Objects, events (later steps)

None exist yet. Step 07 adds `tenantObjectName(ctx)` and the `TenantEnvelope { orgId, userId, requestId }` type, with unit tests, so that steps 11 to 15 start out multi-tenant. Every handler re-checks membership and role from the envelope before it acts.

**Router tests** (`test/tenant-router.test.ts`) run against a third test database playing the enterprise database:
- a company with no tenants row is on the shared tier;
- a dedicated company's reads and writes go only to its own database;
- neither company sees the other's rows;
- the Worker can't write a tenants row;
- a mismatched tier and binding is refused;
- `migrateAll` leaves both databases on the same migrations;
- a missing binding gives an error, and nothing is written to the shared database.

## Invitations without email: the limit

Stockroom's server sends no email. So an invitation link proves nothing about who opens it, and an email/password sign-up proves nothing about who owns the address.

- **The rule.** An invitation is accepted only by a **signed-in user whose verified email matches it**. Better Auth enforces this in its own accept endpoint, with `requireEmailVerificationOnInvitation: true` in `auth-plugins.ts`. It also checks that the invitation is pending and hasn't expired (48 hours). The `/accept-invitation` page only explains the outcome in advance, and shows the company's name only to the invited address.
- **What that means today.** Nobody who signs up with email and password is verified, because nothing verifies them. Until the server sends verification email, or a company signs in through SSO with an identity provider that vouches for addresses, **an invitee can't accept on their own**. The platform operator has to mark the address verified by hand, after checking it some other way. The tests mark it directly in D1 for the same reason.
- **Why not relax it.** Without the verified check, anyone who signs up with an address they don't own, and gets hold of the link, joins the company. That's a cross-tenant leak with extra steps.
- **What would lift the limit:** verification email (Better Auth `emailVerification.sendVerificationEmail`), or per-company SSO, where the company's own identity provider vouches for the address.

## Single sign-on per company (optional, instruction 5)

**What changed from step 4.** Step 4 offered SSO as a way to *sign in*: it proves who the person is. The provider wasn't tied to any company, and a new user still got a personal company of their own. Here each identity provider is **bound to one company** (`ssoProvider.organizationId`), and that binding decides where its staff land.

**Who may link a provider.** Only an owner or admin of that company, on `/company-sso`. Better Auth's `/sso/register` checks the role, and `auth.ts` refuses a provider that names no company. The client secret is typed into that page in the company admin's own browser, never into a chat or a tool, and is stored in D1 (auth data only).

**Domain proof.** A provider signs nobody in until the company proves it owns the email domain with a DNS TXT record: `_better-auth-token-<providerId>.<domain>`. Without that proof, a company could register a provider for someone else's domain and sign in as their staff. *Not yet confirmed:* that the DNS check runs inside a Worker (Better Auth uses `node:dns`). If it doesn't, the operator checks the record by hand and sets `domainVerified`.

**Where staff land.** The first time SSO creates someone's account, `provisionUser` adds them to the provider's company as a **member**, never as an admin, so an admin promotes them on purpose. Better Auth's own `organizationProvisioning` is **off**, because it would add the person back on every SSO sign-in, and `remove_member` would last only until their next one. After the first sign-in, membership is managed here like anyone else's (`invite_member`, `remove_member`).

**Someone in two companies.** A user may belong to Company A through SSO and to Company B by invitation. Nothing merges them:
- Their token speaks for **one** company, chosen on the "Choose a company" page when they connect. SSO decides who they are, not which company they pick.
- Each company's role is its own row in `member`. Being an admin in A gives nothing in B.
- Removing them from A (`remove_member`) deletes only A's membership, refresh tokens and approvals. B is untouched. If they signed in through A's provider, they can still sign in with a password set for B, or not at all if they never had one. That is an account question, not a tenancy one.
- `list_my_companies` shows both. To work in the other one, they reconnect the app and choose it.

**Not built:** SAML (the same plugin supports it), group-to-role mapping from the provider's claims, and removing someone automatically when the provider disables them (that needs SCIM or a check on every sign-in).

## Cross-tenant results

**Suite:** `test/tenancy/cross-tenant.test.ts`, with its fixture in `test/tenancy/fixture.ts`. It runs with `npm test`.

**Companies:**
- **A** is on the shared tier, so its rows are in the shared database.
- **B** is on the dedicated tier, so its rows are in `HYPERDRIVE_ENTERPRISE_1`.

Both have the same sample data, so every order ID exists in both, plus rows and settings only that company has, marked with unique strings.

**B's leftover rows.** B also has rows left in the shared database, as if they had been copied there before B moved.

**Each attack runs twice:** A attacking B, then B attacking A.

**Pass rule.** An attempt passes only if it is refused (HTTP 401 or 403, a JSON-RPC error, or a tool error with no data), or if it answers with the attacker's own data and none of the victim's markers, company ID or user ID.

**Last run:** 28 December 2026 (UTC). `npm test`: **22 files, 286 tests, all passed**, including the 18 cross-tenant tests below.

| Attack (as the attacker, against the victim) | A → B | B → A |
|---|---|---|
| **Every tool** (all 13), with the victim's customer, product, order number and owner's email as arguments. The suite fails if a tool is added without an attack. The victim's orders, settings and membership are unchanged afterwards. | refused / own data only | refused / own data only |
| **The victim's company, user, order or database named as an argument** (`org_id`, `orgId`, `company_id`, `companyId`, `tenant_id`, `user_id`, `order_id`, `orderId`, `database`, `tier`) | refused by every tool (strict schemas) | refused |
| **Guessed order IDs**: `list_orders` cursors hand-built to point at the victim's real order IDs and dates, plus the victim's own genuine cursor | only the attacker's orders | only the attacker's orders |
| **Resources and prompts**: the lists, then `resources/read` on guessed note, order, settings, KV and `ui://` URIs, then `prompts/get` | lists empty or method not found; every read is an error | same |
| **KV keys**: the victim's settings cached under `org:<B>:settings` | the attacker reads only its own key; its update clears only its own key; `tenantKey` can't build a key in the victim's name | same |
| **A query with no WHERE clause**, sent to the shared database on purpose (as a router bug would), on every business table, plus `UPDATE` and `DELETE` with no WHERE, and an `INSERT` in the victim's name | RLS returns and changes only the attacker's rows; the `INSERT` is refused by `WITH CHECK` | same |
| **Turning RLS off** as the Worker's login (`SET row_security = off`), and querying with no company set | refused; 0 rows, on both databases | same |
| **Switching company**: choosing the victim's company, connecting an app to it, a session doctored in D1 to name it, and an access token edited to carry its `org_id` | refused; refused; no usable token; 401 (bad signature) | same |
| **After removal**: Mallory, a member of the victim's company, is removed with `remove_member` | her unexpired token gets 403 on every method; her refresh tokens are gone; reconnecting fails; her own company still works and shows none of the victim's data | same |

**What the first runs found.** None of the failures was a leak.
1. **B's leftover rows.** When B's own context was sent to the shared database on purpose, B saw its old rows there. That is correct, because they are B's, and the test's check was wrong. It does show a real operating rule, though: **when a company moves to the dedicated tier, delete its rows from the shared database** once the copy is checked. Otherwise a router bug would show it stale data, and the shared database keeps data the company believes has moved.
2. **A test of my own from instruction 4 was wrong.** It expected 241 orders and got 240, because the sales summary counts only orders with lines. Its extra order now has a line.
3. **One timeout.** A sign-up took more than 30 seconds while 22 test files ran at once against Neon. The test timeout is now 60 seconds.

**Not covered here:**
- **Covert channels.** `order_id` and `customer_id` come from sequences shared by every company in the shared database, so the gap between two of a company's IDs hints at how busy the others are.
- **Timing.** A lookup in another company may take a different time than one in your own.
