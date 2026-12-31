import { env } from "cloudflare:workers";
import pg from "pg";
import { expect, it } from "vitest";
import { migrate } from "../scripts/migrate.ts";
import type { MigrationFile } from "../scripts/migration-plan.ts";

// The migration runner against a real, empty Postgres database that this test
// run created (test/pg-databases.ts). The tests in this file run in order and
// build on each other, because they share that one database.

const testEnv = env as typeof env & { TEST_RUNNER_DATABASE_URL: string; TEST_PG_MIGRATIONS: MigrationFile[] };
const files = testEnv.TEST_PG_MIGRATIONS;
const url = testEnv.TEST_RUNNER_DATABASE_URL;
const quiet = () => {};

async function query<Row extends pg.QueryResultRow>(sql: string): Promise<Row[]> {
	const client = new pg.Client({ connectionString: url });
	client.on("error", () => {});
	await client.connect();
	try {
		return (await client.query<Row>(sql)).rows;
	} finally {
		await client.end().catch(() => {});
	}
}

const recorded = async () =>
	(await query<{ filename: string }>("SELECT filename FROM schema_migrations ORDER BY applied_at, filename")).map((r) => r.filename);

it("applies every migration in number order on an empty database, and records each one", async () => {
	const shuffled = [...files].reverse();
	const ran = await migrate(url, shuffled, quiet);
	const names = files.map((f) => f.filename).sort();
	expect(ran).toEqual(names);
	expect(await recorded()).toEqual(names);
	const [counts] = await query<{ orders: string; items: string }>(
		"SELECT (SELECT count(*) FROM orders) AS orders, (SELECT count(*) FROM order_items) AS items",
	);
	expect(counts).toEqual({ orders: "240", items: "480" });
});

it("does nothing on a second run", async () => {
	const lines: string[] = [];
	expect(await migrate(url, files, (line) => lines.push(line))).toEqual([]);
	expect(lines).toEqual(["Nothing to apply: the database is up to date."]);
});

it("keeps nothing from a migration that fails halfway, and stops", async () => {
	const broken = {
		filename: "0099_broken.sql",
		// The first statement works; the second refers to a table that doesn't exist.
		sql: "CREATE TABLE half_done (id integer); INSERT INTO no_such_table VALUES (1);",
	};
	await expect(migrate(url, [...files, broken], quiet)).rejects.toThrow(/0099_broken\.sql failed, and nothing in it was kept/);
	expect(await query("SELECT to_regclass('half_done') AS t")).toEqual([{ t: null }]);
	expect(await recorded()).not.toContain("0099_broken.sql");
});

it("refuses to run when a migration that already ran has been edited", async () => {
	const [first, ...rest] = files;
	if (!first) throw new Error("No migrations found");
	const edited = { ...first, sql: `${first.sql}\n-- an edit after it ran` };
	await expect(migrate(url, [edited, ...rest], quiet)).rejects.toThrow(/has changed since it ran/);
});
