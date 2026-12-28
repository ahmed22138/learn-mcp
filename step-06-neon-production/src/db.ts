import { env } from "cloudflare:workers";
import { Client, type QueryResultRow } from "pg";
import type { Caller } from "./caller.ts";

// The only file that talks to Neon. Tools call the functions in sales.ts and
// orders.ts, which run every query through forTenant(); they never import pg,
// open a connection or choose a company themselves.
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
async function withClient<T>(work: (client: Client) => Promise<T>): Promise<T> {
	const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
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

/** What a tool's queries can do, for one caller, inside its transaction. */
export interface CompanyDb {
	/**
	 * A fixed, parameterized query about the caller's company. The company is
	 * always $1, taken from the verified token (caller.ts); write your SQL with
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
 * Runs `work` for the caller's company, in one transaction:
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
export function forTenant<T>(caller: Caller, work: (db: CompanyDb) => Promise<T>, mode: "read" | "write" = "read"): Promise<T> {
	// An empty company would match no rows anyway; fail loudly instead.
	if (!caller.orgId) throw new Error("forTenant needs the caller's company.");
	return withClient(async (client) => {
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
export function companyQuery<Row extends QueryResultRow>(caller: Caller, sql: string, params: unknown[] = []): Promise<Row[]> {
	return forTenant(caller, (db) => db.query<Row>(sql, params));
}
