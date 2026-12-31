import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Every test file starts with a fresh D1 database, so create the auth tables
// first. Migrations already applied are skipped.
const testEnv = env as typeof env & { TEST_MIGRATIONS: D1Migration[] };
await applyD1Migrations(testEnv.AUTH_DB, testEnv.TEST_MIGRATIONS);
