import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { createTestDatabases } from "./test/pg-databases.ts";

// The auth migrations, read here in Node and applied to the test D1 database
// by test/apply-migrations.ts before the tests run.
const migrations = await readD1Migrations("./migrations");

// This run's own Postgres databases, created and migrated here in Node
// (see test/pg-databases.ts) and dropped by test/pg-global-setup.ts at the end.
const postgres = await createTestDatabases();

export default defineConfig({
	plugins: [
		cloudflareTest({
			// `config: true` reads cloudflare.config.ts, so tests run the same Worker we deploy.
			config: true,
			miniflare: {
				bindings: {
					TEST_MIGRATIONS: migrations,
					// Fixed test values, so the tests never depend on your .dev.vars.
					// The tests call the Worker at http://localhost.
					BETTER_AUTH_SECRET: "test-secret-only-for-vitest-not-used-anywhere-else",
					BETTER_AUTH_URL: "http://localhost",
					// The Worker under test reads and writes the run's migrated
					// database, never your dev branch's own data.
					DATABASE_URL: postgres.mainUrl,
					// For the migration runner's tests only: an empty database, and
					// the migration files (the Workers runtime can't read files).
					TEST_RUNNER_DATABASE_URL: postgres.runnerUrl,
					TEST_PG_MIGRATIONS: postgres.migrations,
				},
			},
		}),
	],
	test: {
		globalSetup: ["./test/pg-global-setup.ts"],
		setupFiles: ["./test/apply-migrations.ts"],
		// The first request in each file also loads the Worker, which can take 5
		// seconds, and every query to Neon is a round trip across the internet.
		testTimeout: 30_000,
	},
});
