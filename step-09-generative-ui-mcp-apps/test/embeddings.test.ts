import { describe, expect, it } from "vitest";
import {
	DIMENSIONS,
	EMBEDDING_MODEL,
	TEST_EMBEDDING_MODEL,
	checkVectors,
	cosineSimilarity,
	splitRules,
	testEmbedder,
	testVector,
	toVectorLiteral,
	workersAiEmbedder,
} from "../src/embeddings.ts";

// No database and no network: the embedder's checks, the test embedder and
// the splitter, which the Worker and the embed script share.

const vector = (fill: number, length = DIMENSIONS) => new Array<number>(length).fill(fill);

describe("checkVectors", () => {
	it("accepts one vector of 1,024 numbers per text", () => {
		expect(checkVectors([vector(0.1), vector(0.2)], 2, EMBEDDING_MODEL)).toHaveLength(2);
	});

	it("fails loudly on a vector of the wrong length", () => {
		expect(() => checkVectors([vector(0.1, 768)], 1, EMBEDDING_MODEL)).toThrow(/768 numbers .* not 1024/);
	});

	it("fails loudly when a vector is missing", () => {
		expect(() => checkVectors([vector(0.1)], 2, EMBEDDING_MODEL)).toThrow(/1 vectors for 2 texts/);
	});

	it("refuses zeros and numbers that aren't finite", () => {
		expect(() => checkVectors([vector(0)], 1, EMBEDDING_MODEL)).toThrow(/zeros/);
		expect(() => checkVectors([[...vector(0.1, DIMENSIONS - 1), Number.NaN]], 1, EMBEDDING_MODEL)).toThrow(/finite/);
	});
});

describe("workersAiEmbedder", () => {
	it("reads data from the response and sends at most 32 texts per call", async () => {
		const calls: number[] = [];
		const model = workersAiEmbedder(async (texts) => {
			calls.push(texts.length);
			return { shape: [texts.length, DIMENSIONS], data: texts.map(() => vector(0.5)) };
		});
		const vectors = await model.embed(Array.from({ length: 40 }, (_, i) => `text ${i}`));
		expect(model.model).toBe(EMBEDDING_MODEL);
		expect(vectors).toHaveLength(40);
		expect(calls).toEqual([32, 8]);
	});

	it("fails loudly if the model returns the wrong number of dimensions", async () => {
		const model = workersAiEmbedder(async (texts) => ({ data: texts.map(() => vector(0.5, 1536)) }));
		await expect(model.embed(["hello"])).rejects.toThrow(/1536 numbers/);
	});

	it("fails loudly on a response with another shape", async () => {
		const model = workersAiEmbedder(async () => ({ response: "not vectors" }));
		await expect(model.embed(["hello"])).rejects.toThrow(/number\[\]\[\]/);
	});
});

describe("the test embedder", () => {
	it("gives the same 1,024 numbers, of length one, every time", async () => {
		const [a, b] = await testEmbedder.embed(["Returns within 14 days", "Returns within 14 days"]);
		expect(testEmbedder.model).toBe(TEST_EMBEDDING_MODEL);
		expect(a).toHaveLength(DIMENSIONS);
		expect(a).toEqual(b);
		expect(Math.hypot(...(a as number[]))).toBeCloseTo(1, 10);
	});

	it("puts a question nearer the rule that answers it than a rule that doesn't", () => {
		const question = testVector("Can a customer get a refund on a broken carton?");
		const returns = testVector("Goods that arrive damaged or leaking must be reported within 48 hours, with a photo, and are replaced free of charge.");
		const credit = testVector("Only the finance manager may raise a customer's credit limit.");
		expect(cosineSimilarity(question, returns)).toBeGreaterThan(cosineSimilarity(question, credit));
	});

	it("gives a question of only filler words a direction of its own", () => {
		expect(cosineSimilarity(testVector("what is it"), testVector("Discounts above 10% need approval"))).toBe(0);
	});
});

it("writes a vector as pgvector reads it", () => {
	expect(toVectorLiteral([0.5, -1, 2])).toBe("[0.5,-1,2]");
});

describe("splitRules: one passage per rule", () => {
	it("splits a title and numbered rules, joining a wrapped line to its rule", () => {
		const doc = splitRules("# Discounts\n\n1. Up to 10% off.\n2. Above 10% needs the sales manager's approval\n   in writing.\r\n");
		expect(doc).toEqual({
			title: "Discounts",
			rules: [
				{ line: 1, content: "Up to 10% off." },
				{ line: 2, content: "Above 10% needs the sales manager's approval in writing." },
			],
		});
	});

	it("refuses a document without a title or without rules", () => {
		expect(() => splitRules("1. A rule.")).toThrow(/title/);
		expect(() => splitRules("# Discounts\n")).toThrow(/no numbered rules/);
	});

	it("refuses text outside a rule, which no search could cite", () => {
		expect(() => splitRules("# Discounts\nThis policy applies to all staff.\n1. Up to 10% off.")).toThrow(/isn't the title or part of a numbered rule/);
	});

	it("refuses rules out of order, so a citation never points at the wrong rule", () => {
		expect(() => splitRules("# Discounts\n1. One.\n3. Three.")).toThrow(/numbered 1, 2, 3/);
	});

	it("refuses a rule or a document that is too long", () => {
		expect(() => splitRules(`# Discounts\n1. ${"x".repeat(1001)}`)).toThrow(/1001 characters/);
		const many = Array.from({ length: 51 }, (_, i) => `${i + 1}. Rule.`).join("\n");
		expect(() => splitRules(`# Discounts\n${many}`)).toThrow(/51 rules/);
	});
});
