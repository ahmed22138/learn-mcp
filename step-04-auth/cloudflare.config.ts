import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-04",
		compatibilityDate: "2026-12-27",
		entrypoint,
		env: {
			// The namespace learn-mcp-step-04-notes. Its ID isn't a secret. Local
			// development and tests use a simulated store, not this one.
			NOTES: bindings.kv({ id: "c87aba1e2cd549368f68633705f10140" }),
			// The database learn-mcp-step-04-auth, for Better Auth's data only
			// (users, sessions, companies, OAuth clients). Notes stay in KV.
			// Migrations live in ./migrations and are applied with
			// `cf d1 migrations apply <id> --local` first, then without --local.
			AUTH_DB: bindings.d1({ id: "c0b4352f-1d24-42ab-ad6e-beff690bc396" }),
			// Better Auth's signing secret and this Worker's public URL. Locally
			// they come from .dev.vars; once deployed, you set them with
			// `npx cf workers secrets update <NAME>` in your own terminal.
			BETTER_AUTH_SECRET: bindings.secret(),
			BETTER_AUTH_URL: bindings.secret(),
		},
	},
});
