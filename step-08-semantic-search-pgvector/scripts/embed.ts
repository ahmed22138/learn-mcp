import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import {
	EMBEDDING_MODEL,
	type Embedder,
	type EmbeddingsMode,
	splitRules,
	testEmbedder,
	toVectorLiteral,
	workersAiEmbedder,
} from "../src/embeddings.ts";
import { readOwnerUrl } from "./migrate-all.ts";

// Loads one company's sales policies, one passage per rule, with their
// embeddings, and embeds that company's product descriptions.
//
//   npm run embed -- <company ID> <policy set>       the step-08 branch
//   npm run embed:dev -- <company ID> <policy set>   your step-08-dev branch
//
//   e.g. npm run embed -- <companyId from get_my_access> indus-wholesale
//        npm run embed -- <the other company's ID> margalla-mart
//
// The policy sets are the folders in policies/. Like the seed script, this is
// a script you run, not a tool, because it takes a company ID.
//
// Where the rows go: the company's row in the tenants table (0007) says
// whether it is on the shared database or has its own (dedicated) one, and
// the rows go there, so a dedicated company's passages never sit beside other
// companies' rows. It runs as the owner, with the company set for the
// transaction exactly as the Worker does, so row-level security checks every
// row it writes.
//
// The real model, bge-m3, is called through the Workers AI REST API with an
// API token, because this runs on your machine, not in the Worker. The token
// lives in the git-ignored .env.workers-ai:
//
//   WORKERS_AI_ACCOUNT_ID=<your Cloudflare account ID>
//   WORKERS_AI_API_TOKEN=<a token with Workers AI Read and Edit only>
//
// Deliberately not CLOUDFLARE_API_TOKEN: cf uses a CLOUDFLARE_API_TOKEN it
// finds in the environment or a .env file for everything, deploys included,
// and this token is meant only for Workers AI.
//
// Add --test (npm run embed:dev -- <company ID> <set> --test) to use the test
// embedder instead: no token, no network. Its rows say test-lexicon-v1, and
// the deployed Worker, which uses bge-m3, will refuse to compare them until
// you run it again without --test. (EMBEDDINGS=test in the environment does
// the same, for CI.)

/** The policies/ folder. Worked out when used, not on import: the tests import this file in the Workers runtime. */
const policiesFolder = () => join(import.meta.dirname, "..", "policies");
const SET_COMPANY = "SELECT set_config('app.tenant_id', $1, true)";
const LOADED_BY = "npm run embed";

export interface PolicyFile {
	documentId: string;
	title: string;
	rules: { line: number; content: string }[];
}

/** Reads and splits every document of a policy set, before anything is embedded or written. */
export function readPolicySet(set: string): PolicyFile[] {
	if (!/^[a-z0-9][a-z0-9-]*$/.test(set)) throw new Error(`"${set}" isn't a policy set name. Use one of the folders in policies/.`);
	const POLICIES = policiesFolder();
	let names: string[];
	try {
		names = readdirSync(join(POLICIES, set)).filter((name) => name.endsWith(".md")).sort();
	} catch {
		throw new Error(`There is no policies/${set}/ folder. The sets are: ${readdirSync(POLICIES, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).join(", ")}.`);
	}
	if (names.length === 0) throw new Error(`policies/${set}/ has no .md documents.`);
	return names.map((name) => {
		const documentId = name.slice(0, -3);
		if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(documentId)) throw new Error(`${name}: a document's file name must be lowercase letters, digits and dashes.`);
		try {
			return { documentId, ...splitRules(readFileSync(join(POLICIES, set, name), "utf8")) };
		} catch (error) {
			throw new Error(`policies/${set}/${name}: ${(error as Error).message}`);
		}
	});
}

/** bge-m3 through the Workers AI REST API, for a script on your machine. */
export function restEmbedder(accountId: string, token: string): Embedder {
	const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${EMBEDDING_MODEL}`;
	return workersAiEmbedder(async (texts) => {
		const response = await fetch(url, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ text: texts }),
		});
		const body = (await response.json().catch(() => ({}))) as { success?: boolean; result?: unknown; errors?: { message?: string }[] };
		if (!response.ok || body.success === false) {
			const reason = body.errors?.map((e) => e.message).join("; ") || response.statusText;
			throw new Error(`Workers AI refused the request (${response.status}): ${reason}. Check WORKERS_AI_ACCOUNT_ID and that the token has Workers AI permissions.`);
		}
		return body.result;
	});
}

/** The embedder chosen by EMBEDDINGS (workers-ai unless it says test), refusing early if the token is missing. */
/**
 * bge-m3 through `cf ai run`, signed in with your own cf login: no API token
 * to create or keep (--cf). The Worker reaches the same model through its AI
 * binding, so the vectors match.
 */
export function cfEmbedder(): Embedder {
	const cf = join(import.meta.dirname, "..", "node_modules", "cf", "bin", "cf");
	return workersAiEmbedder(async (texts) => {
		// No shell in between, so the JSON reaches cf whole on every system (see scripts/create-hyperdrive.ts).
		const run = spawnSync(process.execPath, [cf, "ai", "run", EMBEDDING_MODEL, "--body", JSON.stringify({ text: texts })], {
			encoding: "utf8",
			maxBuffer: 256 * 1024 * 1024,
		});
		if (run.status !== 0) throw new Error(`cf ai run failed: ${run.stderr.trim() || run.stdout.trim()}. Are you logged in (npx cf auth login)?`);
		return JSON.parse(run.stdout) as unknown;
	});
}

export function chooseEmbedder(environment: NodeJS.ProcessEnv): Embedder {
	const mode = (environment.EMBEDDINGS ?? "workers-ai") as EmbeddingsMode;
	if (mode === "test") return testEmbedder;
	if (mode !== "workers-ai") throw new Error(`EMBEDDINGS is "${String(mode)}"; use workers-ai or test.`);
	const accountId = environment.WORKERS_AI_ACCOUNT_ID;
	const token = environment.WORKERS_AI_API_TOKEN;
	if (!accountId || !token) {
		throw new Error(
			"WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN are missing. Put them in .env.workers-ai (git-ignored), add --cf to use your cf login instead, or add --test for a run with no network.",
		);
	}
	return restEmbedder(accountId, token);
}

/** Which database holds the company's rows: its own if the tenants table says dedicated, else the shared one. */
async function companyDatabase(sharedUrl: string, orgId: string, target: "dev" | "step"): Promise<{ url: string; where: string }> {
	const client = new pg.Client({ connectionString: sharedUrl });
	client.on("error", (error) => console.error("Neon connection error:", error.message));
	await client.connect();
	try {
		await client.query("BEGIN");
		// The tenants table has forced row-level security too: with the company
		// set, the owner reads only this company's row, as the Worker would.
		await client.query(SET_COMPANY, [orgId]);
		const { rows } = await client.query<{ tier: string; db_binding: string }>("SELECT tier, db_binding FROM tenants WHERE org_id = $1", [orgId]);
		await client.query("COMMIT");
		const row = rows[0];
		if (!row || row.tier === "shared") return { url: sharedUrl, where: "the shared database" };
		if (target === "dev") {
			throw new Error(`Company ${orgId} is dedicated (${row.db_binding}), and the dedicated databases' files point at the step-08 branch, not your dev branch. Use npm run embed for it.`);
		}
		const url = readOwnerUrl(row.db_binding);
		if (!url) throw new Error(`Company ${orgId} is dedicated (${row.db_binding}), but its connection string file is missing. Create it as for npm run db:migrate:all.`);
		return { url, where: `its own database (${row.db_binding})` };
	} finally {
		await client.end().catch(() => {});
	}
}

/** Embeds and stores one company's policies and product descriptions. All of it, or none of it. */
export async function embedCompany(
	url: string,
	orgId: string,
	documents: PolicyFile[],
	model: Embedder,
	log: (line: string) => void = console.log,
): Promise<{ passages: number; products: number }> {
	const client = new pg.Client({ connectionString: url });
	client.on("error", (error) => console.error("Neon connection error:", error.message));
	await client.connect();
	try {
		// Read the products to embed, with the company set.
		await client.query("BEGIN");
		await client.query(SET_COMPANY, [orgId]);
		const products = (
			await client.query<{ product_id: string; description: string }>(
				"SELECT product_id::text, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id",
				[orgId],
			)
		).rows;
		await client.query("COMMIT");

		// Embed everything before the write transaction opens, so a slow or failed
		// call to Workers AI never holds a transaction open, and a failure leaves
		// the old rows as they were.
		const passages = documents.flatMap((doc) => doc.rules.map((rule) => ({ doc, rule })));
		const passageVectors = await model.embed(passages.map((p) => p.rule.content));
		const productVectors = await model.embed(products.map((p) => p.description));

		await client.query("BEGIN");
		try {
			await client.query(SET_COMPANY, [orgId]);
			for (const doc of documents) {
				// A new version replaces the old one: same document ID, version + 1.
				await client.query(
					`INSERT INTO policy_documents (org_id, document_id, title, updated_by)
					 VALUES ($1, $2, $3, $4)
					 ON CONFLICT (org_id, document_id)
					 DO UPDATE SET title = EXCLUDED.title, version = policy_documents.version + 1, updated_at = now(), updated_by = EXCLUDED.updated_by`,
					[orgId, doc.documentId, doc.title, LOADED_BY],
				);
				await client.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, doc.documentId]);
			}
			for (const [i, { doc, rule }] of passages.entries()) {
				await client.query(
					`INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
					 VALUES ($1, $2, $3, $4, $5::vector, $6)`,
					[orgId, doc.documentId, rule.line, rule.content, toVectorLiteral(passageVectors[i] as number[]), model.model],
				);
			}
			for (const [i, product] of products.entries()) {
				// Only if the description is still the one we embedded.
				await client.query(
					`UPDATE products SET description_embedding = $3::vector, description_embedding_model = $4
					 WHERE org_id = $1 AND product_id = $2::bigint AND description = $5`,
					[orgId, product.product_id, toVectorLiteral(productVectors[i] as number[]), model.model, product.description],
				);
			}
			await client.query("COMMIT");
		} catch (error) {
			await client.query("ROLLBACK").catch(() => {});
			throw error;
		}
		for (const doc of documents) log(`  ${doc.title} (${doc.documentId}): ${doc.rules.length} passages`);
		log(`  ${products.length} product descriptions`);
		return { passages: passages.length, products: products.length };
	} finally {
		await client.end().catch(() => {});
	}
}

if (import.meta.main) {
	const target = process.argv.includes("--dev") ? "dev" : "step";
	const [orgId, set] = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
	const url = process.env.DATABASE_URL;
	try {
		if (!url) throw new Error("DATABASE_URL is empty. Paste the owner connection string into the file this npm script reads (.env.step-08 or .env.owner-dev).");
		if (!orgId || !set) throw new Error("Give a company ID and a policy set: npm run embed -- <companyId from get_my_access> indus-wholesale");
		if (!/^[A-Za-z0-9_-]+$/.test(orgId)) throw new Error(`"${orgId}" doesn't look like a company ID. Copy companyId from get_my_access.`);
		const documents = readPolicySet(set);
		const model = process.argv.includes("--cf") ? cfEmbedder() : chooseEmbedder(process.argv.includes("--test") ? { ...process.env, EMBEDDINGS: "test" } : process.env);
		const database = await companyDatabase(url, orgId, target);
		console.log(`Embedding policies/${set} for company ${orgId} with ${model.model}, into ${database.where}:`);
		const done = await embedCompany(database.url, orgId, documents, model);
		console.log(`Done: ${done.passages} passages and ${done.products} products, all with ${model.model}.`);
		if (model.model !== EMBEDDING_MODEL) console.log("These are test vectors: the deployed Worker (bge-m3) won't compare them. Run again without --test for real ones.");
	} catch (error) {
		console.error((error as Error).message);
		process.exit(1);
	}
}
