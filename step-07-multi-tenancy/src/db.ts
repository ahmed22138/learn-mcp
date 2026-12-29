import { env } from "cloudflare:workers";
import { Client, type QueryResultRow } from "pg";
import type { TenantContext, Tier } from "./tenant.ts";

// The only file that talks to Neon, and the tenant router: the one place that
// turns a tenant context into a database connection. Tools call the functions
// in sales.ts and orders.ts, which run every query through forTenant(); they
// never import pg, open a connection, choose a company or know which tier the
// company is on (TENANCY.md).
//
// Shared-tier companies go through env.HYPERDRIVE to the shared database. A
// dedicated company goes through its own Hyperdrive binding to its own Neon
// database, named in the tenants table (db/migrations/0007). Either way the
// transaction is the same: the company is set for that transaction only, and
// row-level security applies, because every tenant database runs the same
// migrations.
//
// A Worker keeps nothing between requests, so each call opens its own
// connection and closes it when done. That is cheap because the connection
// goes to Hyperdrive, which runs next to the Worker and keeps a pool of warm
// connections to Neon: opening one costs no TLS or login round trips to
// Neon. Never create a client at module level, where it would outlive the
// request.
//
// Hyperdrive pools in transaction mode: a Neon connection is ours only for
// one transaction (or one statement outside a transaction), then it is reset
// and lent to another request, perhaps another company's. So anything a call
// sets on the connection must be set inside its own transaction, with
// set_config(..., true), and never with a plain SET. The Worker connects as
// stockroom_connector (db/migrations/0005), which can't change the schema
// and can't skip row-level security (db/migrations/0006).

/** The binding every shared-tier company uses. */
export const SHARED_BINDING = "HYPERDRIVE";
/** The names a dedicated company's binding may have; the same rule as the CHECK in 0007. */
const DEDICATED_BINDING = /^HYPERDRIVE_[A-Z0-9_]+$/;

/** A Postgres error's code (such as 23514, a CHECK failed), never its message, which can hold row values. */
export function errorCode(error: unknown): string {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" ? code : error instanceof Error ? error.name : "unknown";
}

/**
 * Opens a connection, runs `work` with it and always closes it. Not exported:
 * the only way to the database is forTenant(), so no query can run without
 * a company set.
 *
 * pg emits an "error" event when an open connection drops (Neon restarting,
 * a network blip). With no listener, Node-style emitters throw that as an
 * unhandled error, which crashes the request with no useful log. The listener
 * logs it instead, and the query that was running rejects as normal, so the
 * tool's withAdvice() turns it into advice for the model.
 */
async function withClient<T>(connectionString: string, work: (client: Client) => Promise<T>): Promise<T> {
	const client = new Client({ connectionString });
	client.on("error", (error) => {
		// The code only: a message can name a host, and logs are for outcomes.
		console.error(JSON.stringify({ event: "db_connection_error", code: errorCode(error) }));
	});

	await client.connect();
	try {
		return await work(client);
	} finally {
		// end() can itself fail on a dropped connection; that must not hide
		// the result or the real error.
		await client.end().catch(() => {});
	}
}

/** Where one company's business data lives, as the tenants table says. */
export interface TenantDatabase {
	tier: Tier;
	/** The name of the Hyperdrive binding to connect through. */
	binding: string;
}

/**
 * Looks up the company's row in the tenants table, in the shared database,
 * with the company set so row-level security shows only that row. No row
 * means the shared tier, which is where every new company starts.
 * Called once per request, by resolveTenant() in tenant.ts.
 */
export async function lookupTenantDatabase(orgId: string): Promise<TenantDatabase> {
	const rows = await withClient(env.HYPERDRIVE.connectionString, async (client) => {
		await client.query("BEGIN READ ONLY");
		try {
			await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
			const result = await client.query<{ tier: Tier; db_binding: string }>(
				"SELECT tier, db_binding FROM tenants WHERE org_id = $1",
				[orgId],
			);
			await client.query("COMMIT");
			return result.rows;
		} catch (error) {
			await client.query("ROLLBACK").catch(() => {});
			throw error;
		}
	});
	const row = rows[0];
	return row ? { tier: row.tier, binding: row.db_binding } : { tier: "shared", binding: SHARED_BINDING };
}

/**
 * The tenant router: the connection string for the tenant's own database.
 *
 * It refuses, and never falls back to the shared database, when a dedicated
 * company's binding is missing (not in cloudflare.config.ts yet) or a tier
 * and binding don't match. Falling back would show the company an empty
 * shared database, and worse, would save its new orders there.
 */
export function connectionStringFor(tenant: Pick<TenantContext, "tier" | "database">): string {
	const binding = tenant.database;
	const allowed = tenant.tier === "shared" ? binding === SHARED_BINDING : DEDICATED_BINDING.test(binding);
	if (!allowed) throw new Error(`The ${tenant.tier} tier can't use the binding ${binding}.`);

	// env is typed with the bindings in cloudflare.config.ts; a dedicated
	// binding is looked up by the name the tenants table gives, so it is read
	// as unknown and checked before use.
	const hyperdrive = (env as unknown as Record<string, unknown>)[binding] as { connectionString?: unknown } | undefined;
	if (typeof hyperdrive?.connectionString !== "string") {
		throw new Error(`No Hyperdrive binding named ${binding}. Add it to cloudflare.config.ts and deploy.`);
	}
	return hyperdrive.connectionString;
}

/** What a tool's queries can do, for one caller, inside its transaction. */
export interface CompanyDb {
	/**
	 * A fixed, parameterized query about the caller's company. The company is
	 * always $1, taken from the verified token (tenant.ts); write your SQL with
	 * `org_id = $1`, and your own parameters from $2 on.
	 *
	 * Keep that WHERE clause even though row-level security filters too: it is
	 * the first of two guards, the query check (test/query-check.test.ts)
	 * fails without it, and it keeps two companies' queries from ever being
	 * the same text.
	 */
	query<Row extends QueryResultRow>(sql: string, params?: unknown[]): Promise<Row[]>;
	/**
	 * A query about the database's structure (pg_catalog, information_schema),
	 * which holds no company's data, so it takes no company.
	 */
	catalog<Row extends QueryResultRow>(sql: string, params?: unknown[]): Promise<Row[]>;
}

/**
 * Runs `work` for the caller's company, in one transaction on that company's
 * own database (shared or dedicated, chosen by connectionStringFor):
 *
 *   BEGIN (READ ONLY unless mode is "write")
 *   SELECT set_config('app.tenant_id', <company from the token>, true)
 *   ...the tool's queries...
 *   COMMIT, or ROLLBACK if anything failed
 *
 * The third argument of set_config, true, makes the setting last only until
 * the transaction ends, so the pooled connection goes back to Hyperdrive with
 * no company on it (lesson 19.9). The company is a bound parameter, never
 * pasted into the SQL, and it only ever comes from the verified token:
 * no tool takes a company as input.
 *
 * Every row-level security policy compares org_id with this setting, so
 * Postgres itself refuses another company's rows even if a query has a bug.
 * A read-only transaction also refuses any write a read tool might attempt.
 * Keep `work` short: under Hyperdrive a transaction holds one Neon connection
 * until it ends.
 */
export function forTenant<T>(caller: TenantContext, work: (db: CompanyDb) => Promise<T>, mode: "read" | "write" = "read"): Promise<T> {
	// An empty company would match no rows anyway; fail loudly instead.
	if (!caller.orgId) throw new Error("forTenant needs the caller's company.");
	const connectionString = connectionStringFor(caller);
	// Which database this request reached, so you can check the router in the
	// live log (npx cf workers tail). Names only: the company and binding,
	// never a query, parameter or row.
	console.log(
		JSON.stringify({ event: "db_query", orgId: caller.orgId, tier: caller.tier, database: caller.database, mode, requestId: caller.requestId }),
	);
	return withClient(connectionString, async (client) => {
		await client.query(mode === "write" ? "BEGIN" : "BEGIN READ ONLY");
		try {
			await client.query("SELECT set_config('app.tenant_id', $1, true)", [caller.orgId]);
			const result = await work({
				async query<Row extends QueryResultRow>(sql: string, params: unknown[] = []) {
					return (await client.query<Row>(sql, [caller.orgId, ...params])).rows;
				},
				async catalog<Row extends QueryResultRow>(sql: string, params: unknown[] = []) {
					return (await client.query<Row>(sql, params)).rows;
				},
			});
			await client.query("COMMIT");
			return result;
		} catch (error) {
			// A failed ROLLBACK (the connection dropped) changes nothing: Postgres
			// throws away an unfinished transaction when its connection closes.
			await client.query("ROLLBACK").catch(() => {});
			throw error;
		}
	});
}

/** One read query for the caller's company, in its own forTenant transaction. See CompanyDb.query. */
export function companyQuery<Row extends QueryResultRow>(caller: TenantContext, sql: string, params: unknown[] = []): Promise<Row[]> {
	return forTenant(caller, (db) => db.query<Row>(sql, params));
}
