import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { cosineSimilarity, type Embedder, THRESHOLDS } from "../src/embeddings.ts";
import { cfEmbedder, chooseEmbedder, type PolicyFile, readPolicySet } from "./embed.ts";

// Measures retrieval with the question set (book lesson 19.16):
//
//   npm run eval:retrieval                 bge-m3, with WORKERS_AI_* from .env.workers-ai
//   npm run eval:retrieval -- --cf         bge-m3, through cf and your cf login (no token)
//   npm run eval:retrieval -- --test       the test embedder: no network (what CI runs)
//   ... -- --threshold 0.55                try another threshold without changing the code
//   ... -- --ci                            fail if a number drops below evals/baseline.json
//   ... -- --update-baseline               write today's numbers to evals/baseline.json
//
// It embeds the policies in policies/ and the questions with one model, and
// ranks the passages by cosine similarity exactly as the search does (the
// three nearest, then the threshold), in memory: the eval measures the model,
// the splitting and the threshold, and needs no database. That every search
// stays inside its company is the tests' job (test/policy-search.test.ts and
// the cross-tenant suite).
//
// Two numbers:
//   found in the top three   answerable questions whose expected rule is among
//                            the passages returned (top three, above the threshold)
//   abstained when it should off-topic questions that returned no passage

const ROOT = join(import.meta.dirname, "..");
const QUESTIONS = join(ROOT, "evals", "retrieval.json");
const BASELINE = join(ROOT, "evals", "baseline.json");
const TOP = 3;

const QuestionSet = z.object({
	version: z.number(),
	questions: z.array(
		z.object({
			id: z.string(),
			set: z.string(),
			question: z.string().min(3),
			expect: z.union([z.literal("abstain"), z.object({ document: z.string(), line: z.number().int().min(1) })]),
		}),
	),
});
type Question = z.infer<typeof QuestionSet>["questions"][number];

const Baseline = z.record(z.string(), z.object({ foundInTop3: z.number().int(), correctAbstentions: z.number().int(), threshold: z.number() }));

/** bge-m3 through `cf ai run`, using your cf login: for running the eval on your machine without an API token. */
interface Scored {
	documentId: string;
	line: number;
	similarity: number;
}

interface Outcome {
	question: Question;
	top: Scored[];
	/** The expected rule's similarity, wherever it ranked (answerable questions only). */
	expectedSimilarity: number | null;
}

const key = (documentId: string, line: number) => `${documentId} ${line}`;
const fmt = (n: number) => n.toFixed(3);

/** Embeds every set's passages and every question, and ranks each question's own set, as the search would before its threshold. */
async function rank(questions: Question[], model: Embedder): Promise<Outcome[]> {
	const sets = new Map<string, { passages: { documentId: string; line: number; content: string }[]; vectors: number[][] }>();
	for (const set of new Set(questions.map((q) => q.set))) {
		const passages = readPolicySet(set).flatMap((doc: PolicyFile) => doc.rules.map((rule) => ({ documentId: doc.documentId, line: rule.line, content: rule.content })));
		sets.set(set, { passages, vectors: await model.embed(passages.map((p) => p.content)) });
	}
	const questionVectors = await model.embed(questions.map((q) => q.question));
	return questions.map((question, i) => {
		const set = sets.get(question.set);
		if (!set) throw new Error(`No policies for ${question.set}.`);
		const scored = set.passages
			.map((p, j) => ({ documentId: p.documentId, line: p.line, similarity: cosineSimilarity(questionVectors[i] as number[], set.vectors[j] as number[]) }))
			.sort((x, y) => y.similarity - x.similarity);
		for (const expected of question.expect === "abstain" ? [] : [question.expect]) {
			if (!scored.some((s) => s.documentId === expected.document && s.line === expected.line)) {
				throw new Error(`${question.id} expects ${key(expected.document, expected.line)}, which isn't a rule in policies/${question.set}/.`);
			}
		}
		const expected = question.expect === "abstain" ? undefined : question.expect;
		const hit = expected && scored.find((s) => s.documentId === expected.document && s.line === expected.line);
		return { question, top: scored.slice(0, TOP), expectedSimilarity: hit ? hit.similarity : null };
	});
}

/** What the search returns at `threshold`, and whether each question passes. */
function judge(outcomes: Outcome[], threshold: number) {
	const rows = outcomes.map((o) => {
		const returned = o.top.filter((s) => s.similarity >= threshold);
		if (o.question.expect === "abstain") return { o, returned, pass: returned.length === 0 };
		const want = key(o.question.expect.document, o.question.expect.line);
		return { o, returned, pass: returned.some((s) => key(s.documentId, s.line) === want) };
	});
	const answerable = rows.filter((r) => r.o.question.expect !== "abstain");
	const offTopic = rows.filter((r) => r.o.question.expect === "abstain");
	return {
		rows,
		foundInTop3: answerable.filter((r) => r.pass).length,
		answerable: answerable.length,
		correctAbstentions: offTopic.filter((r) => r.pass).length,
		offTopic: offTopic.length,
	};
}

function report(outcomes: Outcome[], model: string, threshold: number): ReturnType<typeof judge> {
	const result = judge(outcomes, threshold);
	console.log(`Retrieval eval: ${model}, threshold ${threshold}, top ${TOP}\n`);
	for (const { o, returned, pass } of result.rows) {
		const want = o.question.expect === "abstain" ? "abstain" : key(o.question.expect.document, o.question.expect.line);
		const top = o.top.map((s) => `${key(s.documentId, s.line)} ${fmt(s.similarity)}${s.similarity >= threshold ? "" : "-"}`).join(", ");
		console.log(`${pass ? "ok  " : "MISS"} ${o.question.id.padEnd(5)} want ${want.padEnd(15)} got ${returned.length ? "" : "(abstained) "}${top}`);
	}
	console.log(`\n(a "-" after a score: below the threshold, so not returned)`);
	console.log(`Found in the top three:   ${result.foundInTop3} of ${result.answerable}`);
	console.log(`Abstained when it should: ${result.correctAbstentions} of ${result.offTopic}`);
	return result;
}

/** How both numbers move with the threshold, and the range where every question passes, to choose it from. */
function sweep(outcomes: Outcome[]): void {
	console.log("\nThreshold sweep:");
	for (let t = 0.2; t <= 0.801; t += 0.05) {
		const r = judge(outcomes, Math.round(t * 100) / 100);
		console.log(`  ${t.toFixed(2)}  found ${r.foundInTop3}/${r.answerable}  abstained ${r.correctAbstentions}/${r.offTopic}`);
	}
	const answered = outcomes.filter((o) => o.question.expect !== "abstain");
	const offTopic = outcomes.filter((o) => o.question.expect === "abstain");
	// A rule that isn't in the top three is missed at every threshold: that is a
	// ranking problem (the wording of the rule or question, the model, or a
	// search by words beside it), and the threshold can't fix it.
	const inTop = (o: Outcome) => o.expectedSimilarity !== null && o.top.some((s) => s.similarity === o.expectedSimilarity);
	const rankingMisses = answered.filter((o) => !inTop(o));
	const reachable = answered.filter(inTop);
	const lowestNeeded = Math.min(...reachable.map((o) => o.expectedSimilarity ?? 0));
	const highestOffTopic = Math.max(...offTopic.map((o) => o.top[0]?.similarity ?? 0));
	if (rankingMisses.length > 0) {
		console.log(`\n  Not in the top three at any threshold: ${rankingMisses.map((o) => `${o.question.id} (its rule scores ${fmt(o.expectedSimilarity ?? 0)})`).join(", ")}.`);
	}
	console.log(`  Highest score of an off-topic question:            ${fmt(highestOffTopic)} (the threshold must be above it)`);
	console.log(`  Lowest score of an expected rule in the top three: ${fmt(lowestNeeded)} (the threshold must be at or below it)`);
	if (highestOffTopic < lowestNeeded) {
		console.log(`  Those pass anywhere between ${fmt(highestOffTopic)} and ${fmt(lowestNeeded)}; the middle, ${fmt((highestOffTopic + lowestNeeded) / 2)}, leaves the most room both ways.`);
	} else {
		console.log("  No threshold separates them: an off-topic question scores as high as a needed rule. Better rules, questions or a model change come before the threshold.");
	}
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const flag = (name: string) => args.includes(name);
	const thresholdArg = args.indexOf("--threshold");
	try {
		const set = QuestionSet.parse(JSON.parse(readFileSync(QUESTIONS, "utf8")));
		const model = flag("--cf") ? cfEmbedder() : chooseEmbedder(flag("--test") ? { ...process.env, EMBEDDINGS: "test" } : process.env);
		const threshold = thresholdArg >= 0 ? Number(args[thresholdArg + 1]) : THRESHOLDS[model.model];
		if (threshold === undefined || !Number.isFinite(threshold)) throw new Error(`No threshold for ${model.model}.`);

		const outcomes = await rank(set.questions, model);
		const result = report(outcomes, model.model, threshold);
		if (!flag("--ci")) sweep(outcomes);

		const baselines = existsSync(BASELINE) ? Baseline.parse(JSON.parse(readFileSync(BASELINE, "utf8"))) : {};
		if (flag("--update-baseline")) {
			baselines[model.model] = { foundInTop3: result.foundInTop3, correctAbstentions: result.correctAbstentions, threshold };
			writeFileSync(BASELINE, `${JSON.stringify(baselines, null, "\t")}\n`);
			console.log(`\nWrote the ${model.model} baseline to evals/baseline.json.`);
		}
		if (flag("--ci")) {
			const base = baselines[model.model];
			if (!base) throw new Error(`evals/baseline.json has no numbers for ${model.model}. Run with --update-baseline first.`);
			const drops = [
				...(result.foundInTop3 < base.foundInTop3 ? [`found in the top three fell from ${base.foundInTop3} to ${result.foundInTop3}`] : []),
				...(result.correctAbstentions < base.correctAbstentions ? [`correct abstentions fell from ${base.correctAbstentions} to ${result.correctAbstentions}`] : []),
			];
			if (drops.length > 0) {
				console.error(`\nRetrieval got worse: ${drops.join("; ")}. Fix the change, or, if the question set itself changed, update the baseline on purpose.`);
				process.exit(1);
			}
			console.log(`\nNo drop against the baseline (${base.foundInTop3} found, ${base.correctAbstentions} abstained).`);
		}
	} catch (error) {
		console.error((error as Error).message);
		process.exit(1);
	}
}
