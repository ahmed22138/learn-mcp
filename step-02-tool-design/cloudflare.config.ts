import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-02",
		compatibilityDate: "2026-12-24",
		entrypoint,
		env: {
			// The namespace learn-mcp-step-02-notes. Its ID isn't a secret. Local
			// development and tests use a simulated store, not this one.
			NOTES: bindings.kv({ id: "2260a826abf7453db15071cf1fe227b7" }),
		},
	},
});
