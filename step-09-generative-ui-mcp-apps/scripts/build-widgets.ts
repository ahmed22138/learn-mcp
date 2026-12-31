import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// Builds every widget in widgets/ into one self-contained HTML file:
//   widgets/orders-table/index.html  ->  widgets/dist/orders-table.html
// The Worker imports those files as text (src/widgets.ts) and serves them as
// ui:// resources. Run by npm run build:widgets, and before dev, test, build
// and deploy, so the Worker never ships without its widgets.
//
// Why one file each: the host renders a widget in a sandboxed iframe whose
// security policy blocks loading anything from elsewhere by default. So React,
// the MCP Apps runtime, the CSS and our code are all inlined. Why one build
// per widget: vite-plugin-singlefile inlines a single entry per build.

const WIDGETS = join(import.meta.dirname, "..", "widgets");
const DIST = join(WIDGETS, "dist");

/** Each folder in widgets/ with an index.html is a widget (shared/ and dist/ aren't). */
const names = readdirSync(WIDGETS).filter(
	(name) => name !== "dist" && statSync(join(WIDGETS, name)).isDirectory() && existsSync(join(WIDGETS, name, "index.html")),
);
if (names.length === 0) throw new Error("No widgets found: each widget is a folder in widgets/ with an index.html.");

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

for (const name of names) {
	const outDir = join(DIST, `.build-${name}`);
	await build({
		// Not the Worker's vite.config.ts: that one builds the Worker for Cloudflare.
		configFile: false,
		root: join(WIDGETS, name),
		logLevel: "warn",
		plugins: [react(), viteSingleFile()],
		build: { outDir, emptyOutDir: true, target: "es2022" },
	});
	renameSync(join(outDir, "index.html"), join(DIST, `${name}.html`));
	rmSync(outDir, { recursive: true, force: true });

	// Self-contained check: nothing may be fetched when the widget opens.
	const html = readFileSync(join(DIST, `${name}.html`), "utf8");
	const external = html.match(/<(script|link|img)\b[^>]*\b(src|href)=["'](?!data:)[^"']+["']/i);
	if (external) throw new Error(`${name}.html still loads a file instead of inlining it: ${external[0]}`);

	console.log(`widgets/dist/${name}.html  ${(html.length / 1024).toFixed(0)} KB`);
}
