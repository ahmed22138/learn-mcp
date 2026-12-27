import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// The auth migrations, read here in Node and applied to the test D1 database
// by test/apply-migrations.ts before the tests run.
const migrations = await readD1Migrations("./migrations");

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
				},
			},
		}),
	],
	test: {
		setupFiles: ["./test/apply-migrations.ts"],
		// The first request in each file also loads the Worker, which can take 5 seconds.
		testTimeout: 20_000,
	},
});
