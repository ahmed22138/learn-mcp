import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { type AppliedMigration, type MigrationFile, planMigrations } from "./migration-plan.ts";

// Applies the numbered SQL files in db/migrations/ to one Neon database, in
// order, and records each one in schema_migrations so it never runs twice.
//
// Run it through npm, which says which database to use:
//   npm run db:migrate:dev    your dev branch    (DATABASE_URL in .env.owner-dev)
//   npm run db:migrate:step   the step-09 branch (DATABASE_URL in .env.step-09)
//
// It reads no company's rows, so it sets no company (app.tenant_id): it
// changes the schema and records which files ran. A future migration that
// changes company rows must set each company in turn, as the seed script
// does, because row-level security (0006) is forced on every business table.
//
// It runs in Node, as the owner role, never in the deployed Worker: the
// Worker connects as stockroom_connector, which can't change the schema.
// Migrations are run by you, once per change. The tests also call migrate()
// to build the database they own (test/pg-databases.ts).

/** Any fixed number: every run of this script asks Postgres for the same lock. */
const LOCK_KEY = 5_050_505;

/** Reads every .sql file in a folder. planMigrations() decides the order and checks the names. */
export async function readMigrationFiles(directory: string): Promise<MigrationFile[]> {
	const names = (await readdir(directory)).filter((name) => name.endsWith(".sql"));
	return Promise.all(names.map(async (filename) => ({ filename, sql: await readFile(join(directory, filename), "utf8") })));
}

/** Applies the files that haven't run yet and returns their names, in the order they ran. */
export async function migrate(connectionString: string, files: MigrationFile[], log: (line: string) => void = console.log): Promise<string[]> {
	const client = new pg.Client({ connectionString });
	// A dropped connection is reported here instead of crashing the script
	// with an unhandled error; the query that was running then fails as normal.
	client.on("error", (error) => console.error("Neon connection error:", error.message));
	await client.connect();

	try {
		// The table that remembers which files ran. Creating it is safe to repeat.
		await client.query(`
			CREATE TABLE IF NOT EXISTS schema_migrations (
				filename   text PRIMARY KEY,
				sha256     text NOT NULL,
				applied_at timestamptz NOT NULL DEFAULT now()
			)`);

		const applied = (await client.query<AppliedMigration>("SELECT filename, sha256 FROM schema_migrations")).rows;
		const pending = planMigrations(files, applied);
		if (pending.length === 0) log("Nothing to apply: the database is up to date.");

		const ran: string[] = [];
		for (const migration of pending) {
			// One transaction per file: if any statement fails, nothing in the
			// file is kept and the run stops, so a file is applied whole or not
			// at all. The lock is held until COMMIT, so two runs at once take
			// turns; it is a transaction lock because Neon's pooled connections
			// don't keep session locks between transactions.
			await client.query("BEGIN");
			try {
				await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY]);
				const done = await client.query("SELECT 1 FROM schema_migrations WHERE filename = $1", [migration.filename]);
				if (done.rowCount === 0) {
					await client.query(migration.sql);
					await client.query("INSERT INTO schema_migrations (filename, sha256) VALUES ($1, $2)", [
						migration.filename,
						migration.sha256,
					]);
					ran.push(migration.filename);
					log(`Applied ${migration.filename}`);
				} else {
					log(`Skipped ${migration.filename}: another run applied it just now.`);
				}
				await client.query("COMMIT");
			} catch (error) {
				await client.query("ROLLBACK").catch(() => {});
				throw new Error(`${migration.filename} failed, and nothing in it was kept: ${(error as Error).message}`);
			}
		}
		return ran;
	} finally {
		await client.end().catch(() => {});
	}
}

if (import.meta.main) {
	const url = process.env.DATABASE_URL;
	if (!url) {
		console.error("DATABASE_URL is empty. Paste your Neon branch's connection string into the file this npm script reads.");
		process.exit(1);
	}
	try {
		await migrate(url, await readMigrationFiles(join(import.meta.dirname, "..", "db", "migrations")));
	} catch (error) {
		console.error((error as Error).message);
		process.exit(1);
	}
}
