import { betterAuth } from "better-auth";
import { DatabaseSync } from "node:sqlite";
import { authPlugins } from "./src/auth-plugins.ts";

// Read only by Better Auth's CLI, to work out which tables the plugins need:
//   npm run auth:generate
// The Worker never imports this file. The CLI runs in Node, which can't load
// `cloudflare:workers`, so it can't read src/auth.ts; it builds the same
// plugins from src/auth-plugins.ts instead.
//
// The CLI writes the SQL that turns this database into the full schema. An
// empty in-memory SQLite database (D1 is SQLite) makes it write the whole
// schema, as a first migration should. The URL and secret below are
// placeholders: generating SQL uses neither.
export const auth = betterAuth({
	baseURL: "http://localhost:5173",
	secret: "only-used-to-generate-the-schema-not-a-real-secret",
	database: new DatabaseSync(":memory:"),
	emailAndPassword: { enabled: true },
	plugins: authPlugins({
		resource: "http://localhost:5173/mcp",
		isMember: async () => false,
		addMemberIfAbsent: async () => {},
	}),
});
