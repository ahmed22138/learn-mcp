import { env } from "cloudflare:workers";
import { Client, type QueryResultRow } from "pg";
import type { Caller } from "./caller.ts";

// The only file that talks to Neon. Tools call the functions in sales.ts,
// which use withCompany() or companyQuery(); they never import pg, open a
// connection or choose a company themselves.
//
// A Worker keeps nothing between requests, so each call opens its own
// connection and closes it when done. Step 6 puts Hyperdrive in front of Neon,
// which pools connections for us; then only the connection string changes.

/**
 * Opens a connection to Neon, runs `work` with it and always closes it.
 *
 * pg emits an "error" event when an open connection drops (Neon restarting,
 * a network blip). With no listener, Node-style emitters throw that as an
 * unhandled error, which crashes the request with no useful log. The listener
 * logs it instead, and the query that was running rejects as normal, so the
 * tool's withAdvice() turns it into advice for the model.
 */
export async function withClient<T>(work: (client: Client) => Promise<T>): Promise<T> {
	const client = new Client({ connectionString: env.DATABASE_URL });
	client.on("error", (error) => {
		// The message only: it never contains the connection string.
		console.error("Neon connection error:", error.message);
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

/** What a tool's queries can do, for one caller, on one connection. */
export interface CompanyDb {
	/**
	 * A fixed, parameterized query about the caller's company. The company is
	 * always $1, taken from the verified token (caller.ts); write your SQL with
	 * `org_id = $1`, and your own parameters from $2 on.
	 */
	query<Row extends QueryResultRow>(sql: string, params?: unknown[]): Promise<Row[]>;
	/**
	 * A query about the database's structure (pg_catalog, information_schema),
	 * which holds no company's data, so it takes no company.
	 */
	catalog<Row extends QueryResultRow>(sql: string, params?: unknown[]): Promise<Row[]>;
}

/**
 * Runs several queries for the caller's company on one connection. Opening a
 * connection to Neon costs a few round trips, so a tool that needs three
 * queries opens one, not three.
 *
 * Step 6 adds row-level security here, so Postgres itself enforces the same
 * rule even if a query forgets its WHERE clause.
 */
export function withCompany<T>(caller: Caller, work: (db: CompanyDb) => Promise<T>): Promise<T> {
	return withClient((client) =>
		work({
			async query<Row extends QueryResultRow>(sql: string, params: unknown[] = []) {
				return (await client.query<Row>(sql, [caller.orgId, ...params])).rows;
			},
			async catalog<Row extends QueryResultRow>(sql: string, params: unknown[] = []) {
				return (await client.query<Row>(sql, params)).rows;
			},
		}),
	);
}

/** One query for the caller's company, on its own connection. See CompanyDb.query. */
export function companyQuery<Row extends QueryResultRow>(caller: Caller, sql: string, params: unknown[] = []): Promise<Row[]> {
	return withCompany(caller, (db) => db.query<Row>(sql, params));
}
