import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-03",
		compatibilityDate: "2026-12-27",
		entrypoint,
		env: {
			// The namespace learn-mcp-step-03-notes. Its ID isn't a secret. Local
			// development and tests use a simulated store, not this one.
			NOTES: bindings.kv({ id: "5a97f40aa95f4ee58a9b95dc6f717bfe" }),
		},
	},
});
