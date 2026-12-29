import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The Hyperdrive config in front of the step-07 Neon branch (production),
// connecting as stockroom_connector with query caching off. You create it in
// your own terminal from hyperdrive.json (docs/cloudflare-cli-with-your-agent.md)
// and paste the ID it prints here. An ID is not a secret: it is useless
// without your Cloudflare account.
const HYPERDRIVE_ID = "472a2880fece48a2820b7d6f4dce1a63";

// The Hyperdrive config in front of the first enterprise company's own Neon
// database, enterprise_1 on the step-07 branch (TENANCY.md), also connecting
// as stockroom_connector with caching off. Created from
// hyperdrive-enterprise-1.json with npm run hyperdrive:create:enterprise-1. Add one
// binding like this (HYPERDRIVE_ENTERPRISE_2, ...) per dedicated company, and
// a row for the company in the tenants table (npm run db:tenant:set).
const HYPERDRIVE_ENTERPRISE_1_ID = "70e3ab42a95e447589682464139821a0";

/**
 * Where `npm run dev` connects instead, because Hyperdrive only runs on
 * Cloudflare: your step-07-dev branch, as stockroom_connector. It comes from
 * the git-ignored .env.connector-dev, written by
 * `npm run db:connector-password:dev`, because it holds a password and this
 * file is committed. The tests set their own (vitest.config.ts).
 */
function localConnectionString(name: string): string | undefined {
	const file = join(import.meta.dirname, ".env.connector-dev");
	if (!existsSync(file)) return undefined;
	return parseEnv(readFileSync(file, "utf8"))[name] || undefined;
}

const local = localConnectionString("CONNECTOR_DATABASE_URL");
// Optional: a dev database for the enterprise company, as stockroom_connector.
const localEnterprise1 = localConnectionString("CONNECTOR_DATABASE_URL_ENTERPRISE_1");

export default defineConfig({
	worker: {
		name: "learn-mcp-step-07",
		compatibilityDate: "2026-12-28",
		entrypoint,
		// Workers Logs, so `npx cf observability tail --worker learn-mcp-step-07`
		// shows console output such as the db_query line (src/db.ts): which
		// company reached which database. The lines hold no business data.
		observability: { enabled: true },
		env: {
			// The database learn-mcp-step-07-auth, for Better Auth's data only
			// (users, sessions, companies, OAuth clients). Business data is in Neon.
			// Migrations live in ./migrations and are applied with
			// `cf d1 migrations apply <id> --local` first, then without --local.
			AUTH_DB: bindings.d1({ id: "e10bd39f-d107-49bc-92f5-4f5ce6876b62" }),
			// Better Auth's signing secret and this Worker's public URL. Locally
			// they come from .dev.vars; once deployed, you set them with
			// `npx cf workers secrets update <NAME>` in your own terminal.
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
			// The business database (sales data), through Hyperdrive's pooled
			// connections. The Worker holds no connection string or password:
			// env.HYPERDRIVE.connectionString is made up by Cloudflare per
			// request and only works from inside this Worker.
			HYPERDRIVE: bindings.hyperdrive({
				id: HYPERDRIVE_ID,
				...(local !== undefined && { dev: { connectionString: local } }),
			}),
			// Each company's settings, cached for a few minutes under
			// org:<orgId>:settings (src/settings.ts). Neon holds the real values;
			// this is only a cache, cleared on every update.
			SETTINGS_CACHE: bindings.kv({ id: "79a7a65d34c6499ba1c74570c85b3b9e" }),
			// A dedicated company's own database. Only the tenant router
			// (src/db.ts) reaches it, by the name in the tenants table.
			HYPERDRIVE_ENTERPRISE_1: bindings.hyperdrive({
				id: HYPERDRIVE_ENTERPRISE_1_ID,
				...(localEnterprise1 !== undefined && { dev: { connectionString: localEnterprise1 } }),
			}),
		},
	},
});
