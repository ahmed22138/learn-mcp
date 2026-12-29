import { forTenant } from "./db.ts";
import { embedder } from "./embed.ts";
import { THRESHOLDS, toVectorLiteral } from "./embeddings.ts";

// The thresholds live in embeddings.ts, beside the models, so the eval script
// (scripts/eval-retrieval.ts) measures exactly the ones the Worker uses.
export { THRESHOLDS };
import type { TenantContext } from "./tenant.ts";

// Search by meaning, always inside the caller's company (book lessons 19.13
// to 19.15).
//
// * The question is embedded first, outside any transaction, so a slow call
//   to Workers AI never holds a Neon connection.
// * Then one read-only forTenant transaction on the company's own database
//   (shared or dedicated, chosen by the router from the verified token):
//   row-level security sees only this company's rows, and every query also
//   says org_id = $1. The company never comes from tool input.
// * ORDER BY embedding <=> question, LIMIT n: the form a vector index can use
//   later (ordering by similarity never can). Similarity is 1 - distance.
// * Only rows embedded with the same model as the question are compared:
//   numbers from two models mean nothing side by side.
// * Below the threshold, no passages at all: the tool abstains, so the model
//   says the policies don't cover it instead of guessing from the nearest rule.

export const MAX_PASSAGES = 3;

export interface Passage {
	documentId: string;
	document: string;
	line: number;
	content: string;
	similarity: number;
	/** How the model should cite it, such as "Discounts, line 2". */
	citation: string;
}

export type PolicySearch =
	| { kind: "found"; model: string; threshold: number; passages: Passage[] }
	| { kind: "abstained"; model: string; threshold: number; best: number | null }
	| { kind: "no-policies"; model: string }
	| { kind: "other-model"; model: string; storedModels: string[] };

function thresholdFor(model: string): number {
	const threshold = THRESHOLDS[model];
	if (threshold === undefined) throw new Error(`No threshold is set for ${model}.`);
	return threshold;
}

/** Rounds a similarity for the reply: three decimals are plenty to compare, and keep the payload small. */
const round = (n: number) => Math.round(n * 1000) / 1000;

export async function searchPolicies(caller: TenantContext, question: string): Promise<PolicySearch> {
	const model = embedder();
	const threshold = thresholdFor(model.model);
	const [vector] = await model.embed([question]);
	const literal = toVectorLiteral(vector as number[]);

	return forTenant(caller, async (db) => {
		const rows = await db.query<{ document_id: string; title: string; line: number; content: string; similarity: number }>(
			`SELECT p.document_id, d.title, p.line, p.content, 1 - (p.embedding <=> $2::vector) AS similarity
			 FROM policy_passages AS p
			 JOIN policy_documents AS d ON d.org_id = p.org_id AND d.document_id = p.document_id
			 WHERE p.org_id = $1 AND p.embedding_model = $3
			 ORDER BY p.embedding <=> $2::vector
			 LIMIT ${MAX_PASSAGES}`,
			[literal, model.model],
		);
		if (rows.length === 0) {
			// Nothing to compare: say why, so the model can tell the user what to do.
			const stored = await db.query<{ embedding_model: string }>(
				"SELECT DISTINCT embedding_model FROM policy_passages WHERE org_id = $1 ORDER BY embedding_model",
			);
			if (stored.length === 0) return { kind: "no-policies", model: model.model };
			return { kind: "other-model", model: model.model, storedModels: stored.map((r) => r.embedding_model) };
		}
		const passages = rows
			.filter((row) => row.similarity >= threshold)
			.map((row) => ({
				documentId: row.document_id,
				document: row.title,
				line: row.line,
				content: row.content,
				similarity: round(row.similarity),
				citation: `${row.title}, line ${row.line}`,
			}));
		if (passages.length === 0) return { kind: "abstained", model: model.model, threshold, best: round(rows[0]?.similarity ?? 0) };
		return { kind: "found", model: model.model, threshold, passages };
	});
}

// Products: search by meaning and search by words, merged ----------------------
//
// Meaning finds "something for frying samosas" from the descriptions; words
// find an exact code (OIL-SUN-5L) or a name (basmati), which an embedding
// barely tells apart from any other string. Each search makes its own ranked
// list, and reciprocal rank fusion merges them: each product scores
// 1 / (60 + its place) in every list it is in, and the scores add up, so a
// product near the top of both comes first (book lesson 19.14). A product
// whose code is in the question always comes first.
//
// What counts as found: a meaning match at or above the threshold, or any
// words match on the code or name. Words match only the code and the name
// (migration 0010), so a common description word can't make a match.

/** How many candidates each search contributes before merging. */
const CANDIDATES = 20;
/** The constant in reciprocal rank fusion: larger evens out the places. 60 is the usual choice. */
const RRF_K = 60;

export type MatchedBy = "code" | "name" | "meaning";

export interface ProductMatch {
	productId: number;
	sku: string | null;
	name: string;
	category: string;
	description: string | null;
	listPrice: number;
	/** Similarity of meaning to the question, or null when the product has no embedding from this model. */
	similarity: number | null;
	matchedBy: MatchedBy[];
}

export type ProductSearch =
	| { kind: "found"; model: string; threshold: number; products: ProductMatch[] }
	| { kind: "abstained"; model: string; threshold: number; best: number | null }
	| { kind: "not-embedded"; model: string };

/** Reciprocal rank fusion of ranked ID lists: each list adds 1 / (k + place) to every ID in it. */
export function fuse(lists: string[][], k = RRF_K): Map<string, number> {
	const scores = new Map<string, number>();
	for (const list of lists) list.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + i + 1)));
	return scores;
}

export async function findProducts(caller: TenantContext, description: string, limit: number): Promise<ProductSearch> {
	const model = embedder();
	const threshold = thresholdFor(model.model);
	const [vector] = await model.embed([description]);
	const literal = toVectorLiteral(vector as number[]);

	return forTenant(caller, async (db) => {
		// 1. Meaning: the nearest descriptions embedded with the same model as the question.
		const byMeaning = await db.query<{ product_id: string; similarity: number }>(
			`SELECT p.product_id::text, 1 - (p.description_embedding <=> $2::vector) AS similarity
			 FROM products AS p
			 WHERE p.org_id = $1 AND p.description_embedding_model = $3
			 ORDER BY p.description_embedding <=> $2::vector
			 LIMIT ${CANDIDATES}`,
			[literal, model.model],
		);
		// 2. Words: the question's words, any of them (OR), against each product's
		//    code and name. The question goes through the same 'english' parser
		//    as the column, so OIL-SUN-5L becomes oil-sun-5l, oil, sun and 5l on
		//    both sides; the ::tsquery cast takes those words as they are. A code
		//    found whole in the question is a code match.
		const byWords = await db.query<{ product_id: string; code_match: boolean }>(
			`WITH q AS (
			   SELECT (SELECT string_agg(quote_literal(word), ' | ')
			           FROM unnest(tsvector_to_array(to_tsvector('english', $2))) AS word)::tsquery AS words
			 )
			 SELECT p.product_id::text,
			        (p.sku IS NOT NULL AND strpos(upper($2), p.sku) > 0) AS code_match
			 FROM products AS p, q
			 WHERE p.org_id = $1
			   AND (p.search_words @@ q.words OR (p.sku IS NOT NULL AND strpos(upper($2), p.sku) > 0))
			 ORDER BY code_match DESC, ts_rank(p.search_words, q.words) DESC, p.product_id
			 LIMIT ${CANDIDATES}`,
			[description],
		);

		const meaningOf = new Map(byMeaning.map((r) => [r.product_id, r.similarity]));
		const codeMatches = new Set(byWords.filter((r) => r.code_match).map((r) => r.product_id));
		const wordMatches = new Set(byWords.map((r) => r.product_id));
		const accepted = [...fuse([byMeaning.map((r) => r.product_id), byWords.map((r) => r.product_id)])]
			.filter(([id]) => wordMatches.has(id) || (meaningOf.get(id) ?? -1) >= threshold)
			.sort(([a, x], [b, y]) => Number(codeMatches.has(b)) - Number(codeMatches.has(a)) || y - x)
			.slice(0, limit)
			.map(([id]) => id);

		if (accepted.length === 0) {
			if (byMeaning.length === 0) return { kind: "not-embedded", model: model.model };
			return { kind: "abstained", model: model.model, threshold, best: round(byMeaning[0]?.similarity ?? 0) };
		}

		// 3. The accepted products' details, in the merged order.
		const rows = await db.query<{ product_id: string; sku: string | null; name: string; category: string; description: string | null; list_price: number }>(
			`SELECT p.product_id::text, p.sku, p.name, c.name AS category, p.description, p.list_price::float8 AS list_price
			 FROM products AS p
			 JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
			 WHERE p.org_id = $1 AND p.product_id = ANY($2::bigint[])`,
			[accepted],
		);
		const byId = new Map(rows.map((r) => [r.product_id, r]));
		const products = accepted.flatMap((id) => {
			const row = byId.get(id);
			if (!row) return [];
			const similarity = meaningOf.get(id);
			const matchedBy: MatchedBy[] = [
				...(codeMatches.has(id) ? (["code"] as const) : wordMatches.has(id) ? (["name"] as const) : []),
				...(similarity !== undefined && similarity >= threshold ? (["meaning"] as const) : []),
			];
			return [
				{
					productId: Number(row.product_id),
					sku: row.sku,
					name: row.name,
					category: row.category,
					description: row.description,
					listPrice: row.list_price,
					similarity: similarity === undefined ? null : round(similarity),
					matchedBy,
				},
			];
		});
		return { kind: "found", model: model.model, threshold, products };
	});
}
