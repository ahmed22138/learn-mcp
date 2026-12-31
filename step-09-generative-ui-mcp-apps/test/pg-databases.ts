import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import pg from "pg";
import { migrate, readMigrationFiles } from "../scripts/migrate.ts";
import type { MigrationFile } from "../scripts/migration-plan.ts";

// The test run's own Postgres databases. This file runs in Node, from
// vitest.config.ts, before any test starts:
//
// 1. Connect to the server in TEST_DATABASE_URL (your step-09-dev branch, or a
//    local Postgres, or a Neon branch made for CI).
// 2. Create three new, empty databases named test_<time>_<random>: "main", with
//    every migration applied, for the schema and data tests (it plays the
//    shared tenant database); "dedicated", also migrated, playing an
//    enterprise company's own database (HYPERDRIVE_ENTERPRISE_1); and
//    "runner", left empty, for the migration runner's own tests.
// 3. Create a login role for this run, test_<time>_<random>_connector, that is
//    a member of stockroom_connector (migration 0005) and nothing else. The
//    Worker under test connects as it, so the tests run with exactly the
//    rights the deployed Worker has, and never need, or change, the real
//    connector role's password.
// 4. When the run ends, pg-global-setup.ts drops the databases and the role.
//
// So the tests run real SQL against real Postgres, and never touch the
// database you experiment on (neondb) or anyone else's test run.

export interface TestDatabases {
	/** The migrated database, as the owner: for seeding and for tests that inspect the schema. */
	mainUrl: string;
	/** The same database, as this run's connector login role: what the Worker under test uses. */
	connectorUrl: string;
	/** The dedicated tenant database, as the owner: for seeding an enterprise company. */
	dedicatedUrl: string;
	/** The same database, as this run's connector login: what HYPERDRIVE_ENTERPRISE_1 reaches in the tests. */
	dedicatedConnectorUrl: string;
	/** An empty database, for testing the migration runner. */
	runnerUrl: string;
	/** Every migration file, for the runner tests (they run in the Workers runtime, which can't read files). */
	migrations: MigrationFile[];
}

const ROOT = join(import.meta.dirname, "..");
/** Names this file creates, so cleanup can't drop anything else. */
const NAME = /^test_(\d+)_[a-z0-9]+(_runner|_dedicated)?$/;
/** The run's connector login role, so cleanup can't drop any other role. */
const ROLE_NAME = /^test_(\d+)_[a-z0-9]+_connector$/;
/** Older test databases are left over from runs that were stopped; drop them. */
const STALE_AFTER_SECONDS = 2 * 60 * 60;
/** Lets the teardown in pg-global-setup.ts, in the same Node process, find what to drop. */
export const NAMES_VARIABLE = "STEP09_TEST_DATABASES";
export const ROLE_VARIABLE = "STEP09_TEST_ROLE";

/** TEST_DATABASE_URL from the environment (CI) or from the git-ignored .env.test file. */
function adminUrl(): string {
	let url = process.env.TEST_DATABASE_URL;
	const file = join(ROOT, ".env.test");
	if (!url && existsSync(file)) url = parseEnv(readFileSync(file, "utf8")).TEST_DATABASE_URL;
	if (!url) {
		throw new Error(
			"The tests need a real Postgres. Put TEST_DATABASE_URL=<your step-09-dev branch's connection string> in .env.test (see .dev.vars.example). The tests create and drop their own databases there.",
		);
	}
	return direct(url);
}

/**
 * Neon's pooled address (host ending -pooler) shares connections between
 * clients, and DROP DATABASE must wait for every connection to the database
 * to close. The direct address has no pool in between.
 */
function direct(url: string): string {
	const parsed = new URL(url);
	parsed.hostname = parsed.hostname.replace("-pooler.", ".");
	// pg already treats "require" as "verify-full" (check the certificate and
	// the host name) and warns that this will change. Saying verify-full keeps
	// today's strict check and silences the warning.
	if (parsed.searchParams.get("sslmode") === "require") parsed.searchParams.set("sslmode", "verify-full");
	return parsed.toString();
}

/** The same server and database, another login. */
function withLogin(url: string, user: string, password: string): string {
	const parsed = new URL(url);
	parsed.username = user;
	parsed.password = password;
	return parsed.toString();
}

/** Drops test login roles by name. Names are checked against ROLE_NAME, so no other role can be dropped. */
async function dropRoles(client: pg.Client, names: string[]): Promise<void> {
	for (const name of names) {
		if (!ROLE_NAME.test(name)) throw new Error(`Refusing to drop role ${name}: not a test role.`);
		await client.query(`DROP ROLE IF EXISTS "${name}"`);
	}
}

/** The same server and login, another database. */
function withDatabase(url: string, database: string): string {
	const parsed = new URL(url);
	parsed.pathname = `/${database}`;
	return parsed.toString();
}

async function asAdmin<T>(url: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
	const client = new pg.Client({ connectionString: url });
	client.on("error", (error) => console.error("Postgres connection error:", error.message));
	await client.connect();
	try {
		return await work(client);
	} finally {
		await client.end().catch(() => {});
	}
}

/** Drops test databases by name. Names are checked against NAME, so nothing else can be dropped. */
async function drop(client: pg.Client, names: string[]): Promise<void> {
	for (const name of names) {
		if (!NAME.test(name)) throw new Error(`Refusing to drop ${name}: not a test database.`);
		// WITH (FORCE) closes any connection a test left open (Postgres 13+).
		await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
	}
}

export async function createTestDatabases(): Promise<TestDatabases> {
	const admin = adminUrl();
	const now = Math.floor(Date.now() / 1000);
	const base = `test_${now}_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
	const names = [base, `${base}_runner`, `${base}_dedicated`];

	await asAdmin(admin, async (client) => {
		const existing = await client.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname LIKE 'test\\_%'");
		const stale = existing.rows
			.map((row) => row.datname)
			.filter((name) => {
				const match = NAME.exec(name);
				return match?.[1] !== undefined && now - Number(match[1]) > STALE_AFTER_SECONDS;
			});
		await drop(client, stale);
		// Login roles left over from stopped runs, dropped after their databases.
		const roles = await client.query<{ rolname: string }>("SELECT rolname FROM pg_roles WHERE rolname LIKE 'test\\_%\\_connector'");
		await dropRoles(
			client,
			roles.rows
				.map((row) => row.rolname)
				.filter((name) => {
					const match = ROLE_NAME.exec(name);
					return match?.[1] !== undefined && now - Number(match[1]) > STALE_AFTER_SECONDS;
				}),
		);
		for (const name of names) await client.query(`CREATE DATABASE "${name}"`);
	});
	process.env[NAMES_VARIABLE] = JSON.stringify(names);

	const migrations = await readMigrationFiles(join(ROOT, "db", "migrations"));
	const mainUrl = withDatabase(admin, base);
	const dedicatedUrl = withDatabase(admin, `${base}_dedicated`);
	await migrate(mainUrl, migrations, () => {});
	// The same migrations, as db:migrate:all applies them to every tenant database.
	await migrate(dedicatedUrl, migrations, () => {});

	// The run's connector login. Migration 0005 created stockroom_connector, so
	// it exists now. The password is random, lives only in this test run, and
	// the role is dropped when the run ends.
	const role = `${base}_connector`;
	const password = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
	await asAdmin(mainUrl, async (client) => {
		await client.query(`CREATE ROLE "${role}" LOGIN NOBYPASSRLS PASSWORD '${password}' IN ROLE stockroom_connector`);
	});
	process.env[ROLE_VARIABLE] = role;

	return {
		mainUrl,
		connectorUrl: withLogin(mainUrl, role, password),
		// Roles belong to the whole server, so the same login reaches the
		// dedicated database; 0005 granted the connector CONNECT on it too.
		dedicatedUrl,
		dedicatedConnectorUrl: withLogin(dedicatedUrl, role, password),
		runnerUrl: withDatabase(admin, `${base}_runner`),
		migrations,
	};
}

export async function dropTestDatabases(): Promise<void> {
	const names = JSON.parse(process.env[NAMES_VARIABLE] ?? "[]") as string[];
	const role = process.env[ROLE_VARIABLE];
	if (names.length === 0 && !role) return;
	await asAdmin(adminUrl(), async (client) => {
		await drop(client, names);
		// After the databases: a role can't be dropped while it has rights in one.
		if (role) await dropRoles(client, [role]);
	});
}
