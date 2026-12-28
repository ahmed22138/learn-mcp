import { env } from "cloudflare:workers";

// Values vitest.config.ts gives the tests only. The Worker itself never sees
// the owner's connection string: it reaches Postgres through HYPERDRIVE, as
// the run's connector login.
export const testEnv = env as typeof env & {
	/** The run's migrated database, as the owner: for seeding and inspecting roles. */
	TEST_OWNER_DATABASE_URL: string;
};
