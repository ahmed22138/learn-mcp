import { createHash } from "node:crypto";

// Decides which migrations to run, without touching a database, so the rules
// can be tested on their own (test/migration-plan.test.ts). migrate.ts does
// the database part.

/**
 * A numbered SQL file in db/migrations/, such as 0001_staging_flat_sales.sql.
 * A type rather than an interface, so the tests can pass the files to the
 * Workers runtime as a JSON binding (vitest.config.ts).
 */
export type MigrationFile = {
	filename: string;
	sql: string;
};

/** A row of schema_migrations: a file that already ran. */
export interface AppliedMigration {
	filename: string;
	sha256: string;
}

export interface PlannedMigration extends MigrationFile {
	sha256: string;
}

/** Four digits, an underscore, then lowercase words: 0002_first_normal_form.sql. */
const NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;

export const checksum = (sql: string): string => createHash("sha256").update(sql).digest("hex");

/**
 * Returns the files still to run, in number order. Throws, and so runs
 * nothing, when the folder or the database looks wrong:
 * - a .sql file with a name that doesn't follow the pattern (likely a typo
 *   that would otherwise be skipped silently);
 * - two files with the same number (their order would be a guess);
 * - a file that already ran but has changed since (its changes would never
 *   reach the databases it already ran on, so they would differ);
 * - a file that ran but is gone from the folder (the folder no longer
 *   describes the database).
 * The fix for a mistake in a migration that ran is a new migration.
 */
export function planMigrations(files: MigrationFile[], applied: AppliedMigration[]): PlannedMigration[] {
	const byNumber = new Map<string, string>();
	for (const { filename } of files) {
		const match = NAME.exec(filename);
		if (!match?.[1]) {
			throw new Error(`${filename}: migration names must look like 0001_short_name.sql.`);
		}
		const other = byNumber.get(match[1]);
		if (other) throw new Error(`${other} and ${filename} have the same number. Renumber one of them.`);
		byNumber.set(match[1], filename);
	}

	const sorted = [...files].sort((a, b) => a.filename.localeCompare(b.filename));
	const ran = new Map(applied.map((row) => [row.filename, row.sha256]));

	for (const row of applied) {
		if (!sorted.some((file) => file.filename === row.filename)) {
			throw new Error(`${row.filename} has run on this database but is missing from db/migrations/. Restore it.`);
		}
	}

	const pending: PlannedMigration[] = [];
	for (const file of sorted) {
		const sha256 = checksum(file.sql);
		const ranWith = ran.get(file.filename);
		if (ranWith === undefined) {
			pending.push({ ...file, sha256 });
		} else if (ranWith !== sha256) {
			throw new Error(
				`${file.filename} has changed since it ran on this database. Undo the edit, and make the change in a new migration instead.`,
			);
		}
	}
	return pending;
}
