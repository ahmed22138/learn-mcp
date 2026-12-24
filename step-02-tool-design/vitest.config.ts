import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	// `config: true` reads cloudflare.config.ts, so tests run the same Worker we deploy.
	plugins: [cloudflareTest({ config: true })],
	// The first request in each file also loads the Worker, which can take 5 seconds.
	test: { testTimeout: 20_000 },
});
