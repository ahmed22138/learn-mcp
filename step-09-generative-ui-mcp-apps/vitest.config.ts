import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { createTestDatabases } from "./test/pg-databases.ts";

// The auth migrations, read here in Node and applied to the test D1 database
// by test/apply-migrations.ts before the tests run.
const migrations = await readD1Migrations("./migrations");

// This run's own Postgres databases, created and migrated here in Node
// (see test/pg-databases.ts) and dropped by test/pg-global-setup.ts at the end.
const postgres = await createTestDatabases();

// The Worker under test reaches Postgres through its HYPERDRIVE binding, as
// the deployed Worker does. Locally there is no Hyperdrive service, so the
// binding connects straight to this connection string: the run's own
// database, as the run's connector login (never the owner). This variable
// wins over anything in cloudflare.config.ts or your .env files.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = postgres.connectorUrl;
// The enterprise company's own database, through its own binding, the same way.
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE_1 = postgres.dedicatedConnectorUrl;

export default defineConfig({
	plugins: [
		cloudflareTest({
			// `config: true` reads cloudflare.config.ts, so tests run the same Worker we deploy.
			config: true,
			// No remote bindings: the AI binding would need the network and a
			// Cloudflare login. The tests embed with the test embedder instead.
			remoteBindings: false,
			miniflare: {
				bindings: {
					// The deterministic test embedder (src/embeddings.ts), not bge-m3.
					EMBEDDINGS: "test",
					TEST_MIGRATIONS: migrations,
					// Fixed test values, so the tests never depend on your .dev.vars.
					// The tests call the Worker at http://localhost.
					BETTER_AUTH_SECRET: "test-secret-only-for-vitest-not-used-anywhere-else",
					BETTER_AUTH_URL: "http://localhost",
					// For the tests themselves, not the Worker: the run's migrated
					// database as the owner, to seed companies and inspect roles.
					TEST_OWNER_DATABASE_URL: postgres.mainUrl,
					// The dedicated tenant database as the owner, to seed an enterprise company there.
					TEST_DEDICATED_OWNER_DATABASE_URL: postgres.dedicatedUrl,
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
		// With every file running at once (the cross-tenant suite included),
		// a single sign-up has taken over 30 seconds on a laptop.
		testTimeout: 60_000,
	},
});
