import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import pg from "pg";
import { migrate, readMigrationFiles } from "./migrate.ts";
import type { MigrationFile } from "./migration-plan.ts";

// Applies the same numbered migrations to every tenant database: the shared
// one first, then each dedicated company's own database, so all of them keep
// the same schema (TENANCY.md).
//
//   npm run db:migrate:all
//
// The owner connection strings come from git-ignored files, one per database:
//   .env.step-08        DATABASE_URL=<the shared database (step-08 branch), owner>
//   .env.enterprise-1   DATABASE_URL=<the database behind HYPERDRIVE_ENTERPRISE_1, owner>
//   .env.<name>         one per dedicated binding HYPERDRIVE_<NAME>
// The same file serves that database's other scripts (connector password,
// seed), so each connection string is written once.
//
// Which dedicated databases exist is decided by the tenants table, not by
// which files you happen to have: a dedicated company whose file is missing
// stops the run before anything is migrated, so no tenant database is ever
// left behind silently.

/** The file with the owner's connection string for a binding: HYPERDRIVE_ENTERPRISE_1 → .env.enterprise-1. */
export function envFileFor(binding: string): string {
	const match = /^HYPERDRIVE_([A-Z0-9_]+)$/.exec(binding);
	if (!match?.[1]) throw new Error(`${binding} isn't a dedicated binding name (HYPERDRIVE_<NAME>).`);
	return `.env.${match[1].toLowerCase().replaceAll("_", "-")}`;
}

/** DATABASE_URL from a binding's env file, or undefined if the file or the value is missing. */
export function readOwnerUrl(binding: string): string | undefined {
	const file = join(import.meta.dirname, "..", envFileFor(binding));
	if (!existsSync(file)) return undefined;
	return parseEnv(readFileSync(file, "utf8")).DATABASE_URL || undefined;
}

/**
 * The dedicated bindings named in the shared database's tenants table.
 * Before migration 0007 has run there is no table, so there are none.
 *
 * The tenants table has forced row-level security, so a role that can't
 * skip it would see no rows here and the run would skip every dedicated
 * database without a word. On Neon the owner (neondb_owner) has BYPASSRLS;
 * anywhere else, the run refuses instead of guessing.
 */
export async function dedicatedBindings(sharedUrl: string): Promise<string[]> {
	const client = new pg.Client({ connectionString: sharedUrl });
	client.on("error", (error) => console.error("Neon connection error:", error.message));
	await client.connect();
	try {
		const exists = await client.query<{ found: boolean }>("SELECT to_regclass('public.tenants') IS NOT NULL AS found");
		if (!exists.rows[0]?.found) return [];
		const role = await client.query<{ bypass: boolean }>("SELECT rolbypassrls OR rolsuper AS bypass FROM pg_roles WHERE rolname = current_user");
		if (!role.rows[0]?.bypass) {
			throw new Error("This role can't read every company's row in tenants (row-level security). Run it as the database owner (neondb_owner on Neon).");
		}
		const { rows } = await client.query<{ db_binding: string }>(
			"SELECT DISTINCT db_binding FROM tenants WHERE tier = 'dedicated' ORDER BY db_binding",
		);
		return rows.map((row) => row.db_binding);
	} finally {
		await client.end().catch(() => {});
	}
}

/** Every tenant database to migrate, shared first. Throws, naming every missing variable, before anything runs. */
export function planTenantDatabases(
	sharedUrl: string,
	bindings: string[],
	ownerUrl: (binding: string) => string | undefined,
): { name: string; url: string }[] {
	const targets = bindings.map((binding) => ({ name: binding, url: ownerUrl(binding) }));
	const missing = targets.filter((target) => !target.url).map((target) => `${envFileFor(target.name)} (for ${target.name})`);
	if (missing.length > 0) {
		throw new Error(
			`The tenants table names dedicated databases with no connection string. Create ${missing.join(", ")} with DATABASE_URL=<its owner connection string>.`,
		);
	}
	return [{ name: "shared (HYPERDRIVE)", url: sharedUrl }, ...targets.map((target) => ({ name: target.name, url: target.url as string }))];
}

/** Migrates the shared database and every dedicated one, stopping at the first failure. Returns what ran where. */
export async function migrateAll(
	sharedUrl: string,
	ownerUrl: (binding: string) => string | undefined,
	files: MigrationFile[],
	log: (line: string) => void = console.log,
): Promise<Record<string, string[]>> {
	// Check before touching anything that every dedicated database can be reached.
	planTenantDatabases(sharedUrl, await dedicatedBindings(sharedUrl), ownerUrl);

	const ran: Record<string, string[]> = {};
	log("Shared database (HYPERDRIVE):");
	ran["shared (HYPERDRIVE)"] = await migrate(sharedUrl, files, (line) => log(`  ${line}`));

	// Listed again, now that 0007 has surely run on the shared database.
	const targets = planTenantDatabases(sharedUrl, await dedicatedBindings(sharedUrl), ownerUrl).slice(1);
	for (const target of targets) {
		log(`Dedicated database (${target.name}):`);
		try {
			ran[target.name] = await migrate(target.url, files, (line) => log(`  ${line}`));
		} catch (error) {
			throw new Error(`${target.name}: ${(error as Error).message} The databases before it were migrated; fix this one and run again.`);
		}
	}
	if (targets.length === 0) log("No dedicated databases in the tenants table.");
	return ran;
}

if (import.meta.main) {
	const url = process.env.DATABASE_URL;
	if (!url) {
		console.error("DATABASE_URL is empty. Paste the shared database's owner connection string into .env.step-08.");
		process.exit(1);
	}
	try {
		await migrateAll(url, readOwnerUrl, await readMigrationFiles(join(import.meta.dirname, "..", "db", "migrations")));
	} catch (error) {
		console.error((error as Error).message);
		process.exit(1);
	}
}
