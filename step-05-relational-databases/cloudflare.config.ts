import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-05",
		compatibilityDate: "2026-12-28",
		entrypoint,
		env: {
			// The database learn-mcp-step-05-auth, for Better Auth's data only
			// (users, sessions, companies, OAuth clients). Business data is in Neon.
			// Migrations live in ./migrations and are applied with
			// `cf d1 migrations apply <id> --local` first, then without --local.
			AUTH_DB: bindings.d1({ id: "8ef9a4d5-ff56-4fa9-a86f-e475a872e316" }),
			// Better Auth's signing secret and this Worker's public URL. Locally
			// they come from .dev.vars; once deployed, you set them with
			// `npx cf workers secrets update <NAME>` in your own terminal.
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
			// The Neon connection string for the business database (sales data).
			// Locally it is your dev branch's, from .dev.vars; deployed, it is the
			// step-05 branch's. Step 6 replaces it with a Hyperdrive binding.
			DATABASE_URL: bindings.secret(),
		},
	},
});
