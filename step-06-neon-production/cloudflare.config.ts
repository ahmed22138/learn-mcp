import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The Hyperdrive config in front of the step-06 Neon branch (production),
// connecting as stockroom_connector with query caching off. You create it in
// your own terminal from hyperdrive.json (docs/cloudflare-cli-with-your-agent.md)
// and paste the ID it prints here. An ID is not a secret: it is useless
// without your Cloudflare account.
const HYPERDRIVE_ID = "08d54c647e9044f99ef54558809d7e93";

/**
 * Where `npm run dev` connects instead, because Hyperdrive only runs on
 * Cloudflare: your step-06-dev branch, as stockroom_connector. It comes from
 * the git-ignored .env.connector-dev, written by
 * `npm run db:connector-password:dev`, because it holds a password and this
 * file is committed. The tests set their own (vitest.config.ts).
 */
function localConnectionString(): string | undefined {
	const file = join(import.meta.dirname, ".env.connector-dev");
	if (!existsSync(file)) return undefined;
	return parseEnv(readFileSync(file, "utf8")).CONNECTOR_DATABASE_URL || undefined;
}

const local = localConnectionString();

export default defineConfig({
	worker: {
		name: "learn-mcp-step-06",
		compatibilityDate: "2026-12-28",
		entrypoint,
		env: {
			// The database learn-mcp-step-06-auth, for Better Auth's data only
			// (users, sessions, companies, OAuth clients). Business data is in Neon.
			// Migrations live in ./migrations and are applied with
			// `cf d1 migrations apply <id> --local` first, then without --local.
			AUTH_DB: bindings.d1({ id: "59ab138b-ffe6-463a-8750-2afd177269d2" }),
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
		},
	},
});
