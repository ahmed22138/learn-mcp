import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

// Gives stockroom_connector (db/migrations/0005) a new random password on one
// Neon branch, and writes it only into a git-ignored file, so it never
// appears in a chat, a terminal, the Neon SQL editor's history or a commit.
//
// Run it through npm, in your own terminal, after the migrations:
//   npm run db:connector-password:dev    your step-07-dev branch: writes
//                                        .env.connector-dev, which npm run dev uses
//   npm run db:connector-password:step   the step-07 branch: fills the password
//                                        into every hyperdrive*.json still waiting
//                                        for it, for npm run hyperdrive:create
//                                        (scripts/create-hyperdrive.ts)
//
// Why every file at once: a Neon role belongs to the whole branch, not to one
// database. The enterprise company's database (enterprise_1) is on the same
// step-07 branch as the shared one (TENANCY.md), so both Hyperdrive configs log
// in as the same stockroom_connector with the same password. Resetting it for
// one database would break the other's Hyperdrive config, so one reset fills
// both files.
//
// It connects as the owner (DATABASE_URL in .env.owner-dev or .env.step-07).
// Roles belong to the whole branch, so running it again replaces the
// password: then update whatever used the old one (re-run :dev, or for :step
// update the Hyperdrive config, see docs/cloudflare-cli-with-your-agent.md).

const ROOT = join(import.meta.dirname, "..");
const ROLE = "stockroom_connector";
const PLACEHOLDER = "PASTE-PASSWORD-HERE";

/** 48 random characters from [A-Za-z0-9_-]: about 288 bits, and nothing that needs quoting in SQL or a URL. */
function newPassword(): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(36))).toString("base64url");
}

async function setPassword(ownerUrl: string, password: string): Promise<void> {
	const client = new pg.Client({ connectionString: ownerUrl });
	client.on("error", (error) => console.error("Neon connection error:", error.message));
	await client.connect();
	try {
		const exists = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [ROLE]);
		if (exists.rowCount === 0) throw new Error(`${ROLE} doesn't exist on this branch yet. Run the migrations first.`);
		// ALTER ROLE takes no $1 parameters, so the value is quoted by pg itself.
		await client.query(`ALTER ROLE ${ROLE} WITH PASSWORD ${client.escapeLiteral(password)}`);
	} finally {
		await client.end().catch(() => {});
	}
}

/** The owner's connection string with the connector's login instead. */
function asConnector(ownerUrl: string, password: string): string {
	const url = new URL(ownerUrl);
	url.username = ROLE;
	url.password = password;
	return url.toString();
}

const target = process.argv[2];
const ownerUrl = process.env.DATABASE_URL;
if (target !== "dev" && target !== "step") {
	console.error("Say which branch: npm run db:connector-password:dev or npm run db:connector-password:step.");
	process.exit(1);
}
if (!ownerUrl) {
	console.error("DATABASE_URL is empty. Paste the branch's owner connection string into the file this npm script reads.");
	process.exit(1);
}

try {
	if (target === "step") {
		// Check the files first, so a password is never set and then lost.
		const names = readdirSync(ROOT).filter((name) => /^hyperdrive(-[a-z0-9-]+)?\.json$/.test(name));
		if (names.length === 0) throw new Error("No hyperdrive*.json file. Ask Claude to write them first.");
		const requests = names.map((name) => ({ name, text: readFileSync(join(ROOT, name), "utf8") }));
		const filled = requests.filter((request) => !request.text.includes(PLACEHOLDER));
		if (filled.length > 0) {
			throw new Error(
				`${filled.map((r) => r.name).join(", ")} already hold a password. Delete them and ask Claude to write them again, so every config gets the same new password.`,
			);
		}
		const password = newPassword();
		await setPassword(ownerUrl, password);
		for (const request of requests) writeFileSync(join(ROOT, request.name), request.text.replace(PLACEHOLDER, password));
		console.log(`Set a new password for ${ROLE} on this branch and wrote it into ${names.join(" and ")}.`);
		console.log("Now run npm run hyperdrive:create for each file, give Claude each id it prints, then delete the files.");
		console.log("Any Hyperdrive config already using the old password must be updated too (docs/cloudflare-cli-with-your-agent.md).");
	} else {
		const password = newPassword();
		await setPassword(ownerUrl, password);
		const file = join(ROOT, ".env.connector-dev");
		writeFileSync(
			file,
			[
				"# Your step-07-dev branch, as stockroom_connector: what npm run dev connects to",
				"# in place of Hyperdrive. Written by npm run db:connector-password:dev. Never commit it.",
				`CONNECTOR_DATABASE_URL=${asConnector(ownerUrl, password)}`,
				"",
			].join("\n"),
		);
		console.log(`Set a new password for ${ROLE} on your dev branch and wrote .env.connector-dev.`);
	}
} catch (error) {
	console.error((error as Error).message);
	process.exit(1);
}
