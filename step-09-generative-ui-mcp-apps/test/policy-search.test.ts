import { expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { TEST_EMBEDDING_MODEL } from "../src/embeddings.ts";
import { THRESHOLDS } from "../src/policy-search.ts";
import { connect } from "./connect.ts";
import { A_POLICIES, A_POLICY_MARKER, B_POLICIES, B_POLICY_MARKER, DISCOUNT_QUESTION, loadPolicies } from "./policy-fixture.ts";
import { testEnv } from "./test-env.ts";
import { rpc } from "./tenancy/fixture.ts";
import { asOwner, callTool } from "./two-companies.ts";

// search_sales_policy and find_products, with the test embedder (no network).
// The cross-company guarantees are also in the data matrix, the query check
// (row-level security bypassed) and the cross-tenant suite (shared against
// dedicated); here are the search's own rules: cite, stay in the company,
// abstain, and never compare two models.

const URL = testEnv.TEST_OWNER_DATABASE_URL;
const [a, b, otherModel, empty] = await Promise.all([connect(), connect(), connect(), connect()]);
for (const company of [a, b, otherModel]) await seedCompany(URL, company.orgId, () => {});
await loadPolicies(URL, a.orgId, A_POLICIES);
await loadPolicies(URL, b.orgId, B_POLICIES);
// A company whose rows say another model made them: the Worker's test embedder must refuse to compare them.
await loadPolicies(URL, otherModel.orgId, A_POLICIES);
await asOwner("UPDATE policy_passages SET embedding_model = '@cf/baai/bge-m3' WHERE org_id = $1", [otherModel.orgId], otherModel.orgId);
await asOwner("UPDATE products SET description_embedding_model = '@cf/baai/bge-m3' WHERE org_id = $1", [otherModel.orgId], otherModel.orgId);

interface Passage {
	documentId: string;
	document: string;
	line: number;
	content: string;
	similarity: number;
	citation: string;
}

/** Every rule a company has, as "<documentId> <line>": a returned passage must be one of its own. */
const rulesOf = async (orgId: string) =>
	new Set(
		(await asOwner<{ rule: string }>("SELECT document_id || ' ' || line AS rule FROM policy_passages WHERE org_id = $1", [orgId], orgId)).map(
			(r) => r.rule,
		),
	);

it("answers the same question with each company's own rule, cited by document and line", async () => {
	for (const [company, limit] of [
		[a, "10%"],
		[b, "5%"],
	] as const) {
		const result = await callTool(company, "search_sales_policy", { question: DISCOUNT_QUESTION });
		expect(result.isError).toBeFalsy();
		const { abstained, passages, model, threshold } = result.structuredContent as { abstained: boolean; passages: Passage[]; model: string; threshold: number };
		expect(abstained).toBe(false);
		expect(model).toBe(TEST_EMBEDDING_MODEL);
		expect(threshold).toBe(THRESHOLDS[TEST_EMBEDDING_MODEL]);
		expect(passages.length).toBeGreaterThan(0);
		expect(passages.length).toBeLessThanOrEqual(3);
		expect(passages[0]).toMatchObject({ documentId: "discounts", document: "Discounts", line: 1, citation: "Discounts, line 1" });
		expect(passages[0]?.content).toContain(limit);
		// Closest first, every one above the threshold.
		const scores = passages.map((p) => p.similarity);
		expect(scores).toEqual([...scores].sort((x, y) => y - x));
		for (const score of scores) expect(score).toBeGreaterThanOrEqual(threshold);
		// The text names the citation, so a client that shows only text can still cite it.
		expect(result.content[0]?.text).toContain("Discounts, line 1");
	}
});

it("never returns another company's passage, even when asked in that company's own words", async () => {
	const questions = [
		DISCOUNT_QUESTION,
		"Bravo secret festival markup Friday",
		"Alpha secret loyalty bonus founding members",
		"Can a customer send back a damaged carton?",
		"When must a shop pay its invoice?",
	];
	for (const [me, other, otherMarker] of [
		[a, b, B_POLICY_MARKER],
		[b, a, A_POLICY_MARKER],
	] as const) {
		const mine = await rulesOf(me.orgId);
		for (const question of questions) {
			const result = await callTool(me, "search_sales_policy", { question });
			const passages = (result.structuredContent?.passages ?? []) as Passage[];
			for (const p of passages) expect(mine.has(`${p.documentId} ${p.line}`), `${question}: ${p.citation}`).toBe(true);
			const body = JSON.stringify(result).replaceAll(question, "");
			expect(body).not.toContain(otherMarker);
			expect(body).not.toContain(other.orgId);
		}
	}
	// The question that is B's own secret rule, word for word: B finds it, A abstains.
	expect((await callTool(b, "search_sales_policy", { question: "Bravo secret festival markup Friday" })).structuredContent?.passages[0]?.citation).toBe(
		"Discounts, line 3",
	);
	expect((await callTool(a, "search_sales_policy", { question: "Bravo secret festival markup Friday" })).structuredContent?.abstained).toBe(true);
});

it("abstains below the threshold, with no passages and a message to say the policies don't cover it", async () => {
	const result = await callTool(a, "search_sales_policy", { question: "What is the weather in Lahore tomorrow?" });
	expect(result.isError).toBeFalsy();
	expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
	expect(result.structuredContent?.message).toMatch(/policies don't cover it/);
	expect(result.content[0]?.text).toMatch(/Don't answer from general knowledge/);
});

it("refuses to compare a question with passages embedded by another model", async () => {
	const result = await callTool(otherModel, "search_sales_policy", { question: DISCOUNT_QUESTION });
	expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
	expect(result.structuredContent?.message).toContain(`embedded with @cf/baai/bge-m3, not ${TEST_EMBEDDING_MODEL}`);
	// Products: meaning is refused the same way; only search by words (codes, names) still finds them.
	const products = await callTool(otherModel, "find_products", { description: "oil for deep frying samosas" });
	for (const p of products.structuredContent?.products ?? []) {
		expect(p.similarity).toBeNull();
		expect(p.matchedBy).not.toContain("meaning");
	}
});

it("says so when the company has no policies loaded", async () => {
	const result = await callTool(empty, "search_sales_policy", { question: DISCOUNT_QUESTION });
	expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
	expect(result.structuredContent?.message).toMatch(/no sales policies loaded/);
});

it("finds products by what they are for, only in the caller's company", async () => {
	const frying = await callTool(a, "find_products", { description: "oil for deep frying samosas", limit: 3 });
	expect(frying.isError).toBeFalsy();
	expect(frying.structuredContent?.abstained).toBe(false);
	expect(frying.structuredContent?.products[0]).toMatchObject({ name: "Sunflower cooking oil 5 L", category: "Cooking oil" });
	expect(frying.structuredContent?.products.length).toBeLessThanOrEqual(3);

	const eid = await callTool(b, "find_products", { description: "a sweet dessert for Eid" });
	expect(eid.structuredContent?.products[0]?.name).toBe("Sheer khurma mix 1 kg");

	const nothing = await callTool(a, "find_products", { description: "laptop charger" });
	expect(nothing.structuredContent).toMatchObject({ abstained: true, products: [] });
	expect(nothing.structuredContent?.message).toMatch(/No product/);
});

it("says so when the company's products have no embeddings", async () => {
	const result = await callTool(empty, "find_products", { description: "oil for deep frying samosas" });
	expect(result.structuredContent).toMatchObject({ abstained: true, products: [] });
	expect(result.structuredContent?.message).toMatch(/haven't been embedded/);
});

it("takes only a question: no company, no empty or overlong text", async () => {
	for (const args of [{}, { question: "" }, { question: "x".repeat(501) }, { question: DISCOUNT_QUESTION, orgId: b.orgId }]) {
		const result = await callTool(a, "search_sales_policy", args);
		expect(result.isError, JSON.stringify(args).slice(0, 60)).toBe(true);
		expect(result.structuredContent).toBeUndefined();
	}
	expect((await callTool(a, "find_products", { description: "oil", limit: 11 })).isError).toBe(true);
});

it("is annotated read-only, and tells the model to cite what it uses", async () => {
	const { reply } = await rpc(a.token, "tools/list");
	const tools = (reply?.result?.tools ?? []) as { name: string; description: string; annotations?: Record<string, boolean> }[];
	for (const name of ["search_sales_policy", "find_products"]) {
		const tool = tools.find((t) => t.name === name);
		expect(tool?.annotations, name).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
	}
	expect(tools.find((t) => t.name === "search_sales_policy")?.description).toMatch(/cite every rule you use/);
});
