import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Runs `cf hyperdrive create --body <hyperdrive.json>` for you, in your own
// terminal: npm run hyperdrive:create (or npm run hyperdrive:create -- --dry-run).
//
// Why not type the command: query caching can only be turned off through the
// raw JSON request (--body), and Windows mangles the quotes inside JSON on a
// command line (through npx, and in Windows PowerShell 5.1). Here Node passes
// the JSON to cf as one argument, with no shell in between, on every system.
//
// hyperdrive.json is git-ignored and holds the connector's password once
// npm run db:connector-password:step has filled it in. This script never
// prints it: the API doesn't return passwords. Delete the file afterwards.

const ROOT = join(import.meta.dirname, "..");
const file = join(ROOT, "hyperdrive.json");
const dryRun = process.argv.includes("--dry-run");

if (!existsSync(file)) {
	console.error("hyperdrive.json is missing. Ask Claude to write it first.");
	process.exit(1);
}
const body = JSON.stringify(JSON.parse(readFileSync(file, "utf8")));
if (body.includes("PASTE-PASSWORD-HERE") && !dryRun) {
	console.error("hyperdrive.json still has PASTE-PASSWORD-HERE. Run npm run db:connector-password:step first.");
	process.exit(1);
}

const cf = join(ROOT, "node_modules", "cf", "bin", "cf");
const args = [cf, "hyperdrive", "create", "--body", body, ...(dryRun ? ["--dry-run"] : [])];
const result = spawnSync(process.execPath, args, { stdio: "inherit", cwd: ROOT });

if (result.status === 0 && !dryRun) {
	console.log("\nCopy the \"id\" above and give it to Claude, then delete hyperdrive.json.");
}
process.exit(result.status ?? 1);
