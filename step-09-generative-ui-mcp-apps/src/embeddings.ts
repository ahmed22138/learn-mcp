import { z } from "zod";

// Embeddings: text in, 1,024 numbers out (book lesson 19.13, field guide F4).
//
// This file has no Worker imports, so the Worker (src/embed.ts) and the embed
// script on your machine (scripts/embed.ts) share the same checks, the same
// test embedder and the same splitter. Two copies would drift apart, and a
// passage split one way could never be found by a question split another.
//
// Why the question and the passages must use the same model: each model
// places meanings in its own space. bge-m3's number 17 means something only
// to bge-m3. Comparing a bge-m3 question with passages from another model is
// like comparing a street address with GPS coordinates: both are numbers,
// the distance between them means nothing, and a search still returns its
// "nearest" rows, confidently wrong. So every embedding is stored with its
// model's name, and a search only compares rows from the model it used.

/** The model the book uses, on Workers AI. */
export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
/** How many numbers bge-m3 makes. The column is vector(1024) to match. */
export const DIMENSIONS = 1024;
/** The stand-in for tests and CI: not a model, a fixed word list (see testEmbedder). */
export const TEST_EMBEDDING_MODEL = "test-lexicon-v1";
/** Texts per call to Workers AI, so one long document is several small requests. */
export const BATCH_SIZE = 32;

/**
 * The lowest similarity a search accepts, per model; below it the search
 * abstains. A real model's threshold is set from the question set
 * (evals/retrieval.json, npm run eval:retrieval), not by feel. The test
 * embedder only matches words, so its scores, and its threshold, are lower.
 */
export const THRESHOLDS: Record<string, number> = {
	// Tuned on 2026-12-30 with npm run eval:retrieval -- --cf: off-topic
	// questions scored at most 0.494 and the lowest expected rule in the top
	// three 0.599, so 0.55 sits in the middle, with room both ways. 0.50 (the
	// book's start) was only 0.006 above an off-topic question.
	"@cf/baai/bge-m3": 0.55,
	"test-lexicon-v1": 0.3,
};

/** Turns texts into vectors, one per text, in the same order, and says which model made them. */
export interface Embedder {
	readonly model: string;
	embed(texts: string[]): Promise<number[][]>;
}

/** Which embedder to use: the EMBEDDINGS setting of the Worker or the embed script. */
export type EmbeddingsMode = "workers-ai" | "test";

/**
 * Fails loudly unless there is one vector per text and every vector has
 * exactly 1,024 finite numbers. A wrong length would be refused by the
 * vector(1024) column anyway, but only after the work is done; a vector of
 * zeros or NaN would be stored and then never be found.
 */
export function checkVectors(vectors: number[][], texts: number, model: string): number[][] {
	if (vectors.length !== texts) {
		throw new Error(`${model} returned ${vectors.length} vectors for ${texts} texts. Nothing was stored.`);
	}
	vectors.forEach((vector, i) => {
		if (vector.length !== DIMENSIONS) {
			throw new Error(`${model} returned ${vector.length} numbers for text ${i + 1}, not ${DIMENSIONS}. The column is vector(${DIMENSIONS}); nothing was stored.`);
		}
		if (!vector.every(Number.isFinite)) throw new Error(`${model} returned a vector with a number that isn't finite for text ${i + 1}.`);
		if (vector.every((n) => n === 0)) throw new Error(`${model} returned a vector of zeros for text ${i + 1}: it has no direction, so cosine distance can't compare it.`);
	});
	return vectors;
}

/** What Workers AI returns for bge-m3 with { text: [...] }: one vector per text in `data`. */
const WorkersAiOutput = z.object({ data: z.array(z.array(z.number())).min(1) });

/** Calls one batch of bge-m3, wherever it runs: the Worker's AI binding or the REST API. */
export type RunBgeM3 = (texts: string[]) => Promise<unknown>;

/** The real model. `run` is the only part that differs between the Worker and your machine. */
export function workersAiEmbedder(run: RunBgeM3): Embedder {
	return {
		model: EMBEDDING_MODEL,
		async embed(texts) {
			if (texts.length === 0) return [];
			const vectors: number[][] = [];
			for (let start = 0; start < texts.length; start += BATCH_SIZE) {
				const batch = texts.slice(start, start + BATCH_SIZE);
				const parsed = WorkersAiOutput.safeParse(await run(batch));
				if (!parsed.success) {
					throw new Error(`${EMBEDDING_MODEL} returned something other than { data: number[][] }, so no vectors were stored.`);
				}
				vectors.push(...checkVectors(parsed.data.data, batch.length, EMBEDDING_MODEL));
			}
			return vectors;
		},
	};
}

// The test embedder ---------------------------------------------------------
//
// Unit tests and CI must run with no network and no Cloudflare login, and give
// the same numbers every time. So this stand-in, like the book's, isn't a
// model: it lowercases the text, drops filler words, maps a short list of
// words to one shared idea ("refund" and "return" both become "return"), and
// gives each idea a fixed place among the 1,024 numbers. Two texts that share
// ideas point the same way. It checks the wiring (company filter, citations,
// threshold, abstaining), never the quality of search by meaning: that is
// what the question set measures with the real model.

const STOPWORDS = new Set(
	"a an and are as at be by can do does for from has have how i if in is it its may me my no not of on or our than that the their them then there these they this to up us was we what when which who will with within without would you your".split(" "),
);

/** Words that mean the same idea here, mapped to one name for it. */
const LEXICON: Record<string, string> = {
	po: "purchase-order",
	purchase: "purchase-order",
	rebate: "discount",
	discount: "discount",
	discounts: "discount",
	off: "discount",
	markdown: "discount",
	percent: "percent",
	"%": "percent",
	refund: "return",
	refunds: "return",
	return: "return",
	returns: "return",
	returned: "return",
	exchange: "return",
	send: "return",
	back: "return",
	credit: "credit",
	later: "credit",
	terms: "credit",
	owe: "credit",
	invoice: "invoice",
	invoices: "invoice",
	bill: "invoice",
	pay: "payment",
	paid: "payment",
	payment: "payment",
	payments: "payment",
	late: "overdue",
	overdue: "overdue",
	damaged: "damaged",
	broken: "damaged",
	defective: "damaged",
	leaking: "damaged",
	expired: "expired",
	expiry: "expired",
	stale: "expired",
	approve: "approval",
	approval: "approval",
	approves: "approval",
	manager: "manager",
	boss: "manager",
	limit: "limit",
	maximum: "limit",
	max: "limit",
	most: "limit",
	days: "day",
	day: "day",
	bulk: "bulk",
	wholesale: "bulk",
	carton: "bulk",
	cartons: "bulk",
	new: "new-customer",
	first: "new-customer",
};

/** FNV-1a: a small, fixed hash, so an idea lands on the same place on every machine. */
function placeOf(word: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < word.length; i++) {
		hash ^= word.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0) % DIMENSIONS;
}

/** The ideas in a text, as the test embedder sees them. */
export function testTokens(text: string): string[] {
	return text
		.toLowerCase()
		.replace(/%/g, " % ")
		.split(/[^a-z0-9%]+/)
		.filter((word) => word !== "" && !STOPWORDS.has(word))
		.map((word) => LEXICON[word] ?? (word.length > 3 && word.endsWith("s") ? word.slice(0, -1) : word));
}

/** The same text always gives the same 1,024 numbers, of length one. */
export function testVector(text: string): number[] {
	const vector = new Array<number>(DIMENSIONS).fill(0);
	const tokens = testTokens(text);
	// A text of only filler words still needs a direction; it shares it with no rule.
	if (tokens.length === 0) vector[0] = 1;
	for (const token of tokens) vector[placeOf(token)] = (vector[placeOf(token)] ?? 0) + 1;
	const length = Math.hypot(...vector);
	return vector.map((n) => n / length);
}

export const testEmbedder: Embedder = {
	model: TEST_EMBEDDING_MODEL,
	async embed(texts) {
		return checkVectors(texts.map(testVector), texts.length, TEST_EMBEDDING_MODEL);
	},
};

/** Cosine similarity, as pgvector computes 1 - (a <=> b). For tests and the eval script. */
export function cosineSimilarity(a: number[], b: number[]): number {
	let dot = 0;
	let lengthA = 0;
	let lengthB = 0;
	a.forEach((n, i) => {
		const m = b[i] ?? 0;
		dot += n * m;
		lengthA += n * n;
		lengthB += m * m;
	});
	return dot / Math.sqrt(lengthA * lengthB);
}

/** A vector as pgvector reads it from a query parameter: '[0.1,0.2,...]', cast with ::vector in SQL. */
export function toVectorLiteral(vector: number[]): string {
	return `[${vector.join(",")}]`;
}

// One passage per rule ---------------------------------------------------------

/** The most rules one document may have, and the most characters in one rule (the column allows 1,000). */
export const MAX_RULES = 50;
export const MAX_RULE_LENGTH = 1000;

export interface PolicyRule {
	/** The rule's number, which a citation calls its line. */
	line: number;
	content: string;
}

export interface SplitDocument {
	title: string;
	rules: PolicyRule[];
}

/**
 * Splits a policy written as a title and numbered rules into one passage per
 * rule:
 *
 *   # Discounts
 *   1. A salesperson may give up to 5% off list price.
 *   2. Anything above 5% needs the sales manager's approval
 *      in writing.          <- a wrapped line belongs to rule 2
 *
 * It refuses, rather than guesses, when text sits outside a rule (no search
 * could ever cite it), when the numbers aren't 1, 2, 3 ... (a citation would
 * point at the wrong rule), or when a rule or the document is too long.
 */
export function splitRules(markdown: string): SplitDocument {
	let title: string | undefined;
	const rules: PolicyRule[] = [];
	for (const [index, raw] of markdown.replace(/\r\n?/g, "\n").split("\n").entries()) {
		const text = raw.trim();
		if (text === "") continue;
		const heading = /^#\s+(.+)$/.exec(text);
		if (heading?.[1] && title === undefined && rules.length === 0) {
			title = heading[1].trim();
			continue;
		}
		const rule = /^(\d+)\.\s+(.+)$/.exec(text);
		if (rule?.[1] && rule[2]) {
			rules.push({ line: Number(rule[1]), content: rule[2] });
			continue;
		}
		const current = rules.at(-1);
		if (!current) {
			throw new Error(`Line ${index + 1} ("${text.slice(0, 40)}") isn't the title or part of a numbered rule. Put the title on the first line as "# Title" and every rule as "1. ...".`);
		}
		current.content = `${current.content} ${text}`;
	}
	if (!title) throw new Error('The document needs a title on its first line, written as "# Title".');
	if (title.length > 120) throw new Error("The title is longer than 120 characters.");
	if (rules.length === 0) throw new Error('The document has no numbered rules. Write each rule as "1. ...", "2. ..." on its own line.');
	if (rules.length > MAX_RULES) throw new Error(`The document has ${rules.length} rules; the most is ${MAX_RULES}. Split it into smaller documents.`);
	rules.forEach((rule, i) => {
		if (rule.line !== i + 1) throw new Error(`The rules must be numbered 1, 2, 3 ... in order, but rule ${i + 1} is numbered ${rule.line}.`);
		if (rule.content.length > MAX_RULE_LENGTH) throw new Error(`Rule ${rule.line} is ${rule.content.length} characters; the most is ${MAX_RULE_LENGTH}. Split it into two rules.`);
	});
	return { title, rules };
}
