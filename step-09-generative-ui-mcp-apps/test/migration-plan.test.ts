import { expect, it } from "vitest";
import { checksum, planMigrations } from "../scripts/migration-plan.ts";

// The runner's rules, checked without a database. Applying real SQL to a real
// Postgres is tested once the first migration exists.

const file = (filename: string, sql = `-- ${filename}`) => ({ filename, sql });
const ran = (filename: string, sql = `-- ${filename}`) => ({ filename, sha256: checksum(sql) });

it("runs every file in number order on a new database", () => {
	const plan = planMigrations([file("0002_b.sql"), file("0010_c.sql"), file("0001_a.sql")], []);
	expect(plan.map((m) => m.filename)).toEqual(["0001_a.sql", "0002_b.sql", "0010_c.sql"]);
});

it("runs only the files that haven't run yet", () => {
	const plan = planMigrations([file("0001_a.sql"), file("0002_b.sql")], [ran("0001_a.sql")]);
	expect(plan.map((m) => m.filename)).toEqual(["0002_b.sql"]);
});

it("runs nothing when the database is up to date", () => {
	expect(planMigrations([file("0001_a.sql")], [ran("0001_a.sql")])).toEqual([]);
});

it("refuses a file that changed after it ran", () => {
	expect(() => planMigrations([file("0001_a.sql", "CREATE TABLE b ();")], [ran("0001_a.sql")])).toThrow(
		/0001_a\.sql has changed since it ran/,
	);
});

it("refuses a file that ran but is missing from the folder", () => {
	expect(() => planMigrations([file("0002_b.sql")], [ran("0001_a.sql")])).toThrow(/0001_a\.sql .* missing/);
});

it("refuses two files with the same number", () => {
	expect(() => planMigrations([file("0001_a.sql"), file("0001_b.sql")], [])).toThrow(/same number/);
});

it.each(["1_a.sql", "0001-a.sql", "0001_Flat.sql", "flat_sales.sql"])("refuses the badly named file %s", (name) => {
	expect(() => planMigrations([file(name)], [])).toThrow(/must look like 0001_short_name\.sql/);
});
