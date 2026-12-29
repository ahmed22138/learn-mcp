import { expect, it } from "vitest";
import questionSet from "../evals/retrieval.json" with { type: "json" };
import { fuse } from "../src/policy-search.ts";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { connect } from "./connect.ts";
import { loadPolicies } from "./policy-fixture.ts";
import { testEnv } from "./test-env.ts";
import { asOwner, callTool } from "./two-companies.ts";

// find_products: search by meaning (descriptions) and by words (codes and
// names), merged by reciprocal rank fusion. The product questions in
// evals/retrieval.json run here, because search by words lives in Postgres.
// Meaning uses the test embedder (no network).

const URL = testEnv.TEST_OWNER_DATABASE_URL;
const [a, b] = await Promise.all([connect(), connect()]);
for (const company of [a, b]) {
	await seedCompany(URL, company.orgId, () => {});
	// Embeds the seeded product descriptions too.
	await loadPolicies(URL, company.orgId, { discounts: "# Discounts\n1. Up to 10% off." });
}
// A product only B has, with a code: A must never find it, by code or by meaning.
await asOwner(
	`INSERT INTO products (org_id, category_id, name, list_price, sku, description)
	 SELECT $1, min(category_id), 'Bravo private mustard oil', 999, 'BRV-MUS-01', 'Oil for deep frying samosas and pakoras at home.' FROM categories WHERE org_id = $1`,
	[b.orgId],
	b.orgId,
);
await loadPolicies(URL, b.orgId, { discounts: "# Discounts\n1. Up to 5% off." });

interface Product {
	sku: string | null;
	name: string;
	similarity: number | null;
	matchedBy: string[];
}
const productsOf = (result: { structuredContent?: { products?: Product[] } }) => result.structuredContent?.products ?? [];

it.each(questionSet.products.map((q) => [q.id, q] as const))("question %s: the expected product comes first", async (_id, q) => {
	const result = await callTool(a, "find_products", { description: q.request });
	expect(result.isError).toBeFalsy();
	const products = productsOf(result);
	expect(products[0]?.sku, q.request).toBe(q.expectFirst);
	if (q.kind === "code") expect(products[0]?.matchedBy).toContain("code");
});

it("finds a code even where meaning alone would have abstained", async () => {
	const products = productsOf(await callTool(a, "find_products", { description: "TEA-GRN-25" }));
	expect(products[0]).toMatchObject({ sku: "TEA-GRN-25", name: "Green tea 25 bags" });
	expect(products[0]?.matchedBy).toContain("code");
	// The code isn't in the description, so meaning didn't carry it.
	expect(products[0]?.matchedBy).not.toContain("meaning");
});

it("finds a product by a word of its name", async () => {
	const products = productsOf(await callTool(a, "find_products", { description: "basmati" }));
	expect(products[0]).toMatchObject({ sku: "RICE-BAS-05" });
	expect(products[0]?.matchedBy).toContain("name");
});

it("never finds another company's product, by its code, its name or its meaning", async () => {
	for (const description of ["BRV-MUS-01", "Bravo private mustard oil", "oil for deep frying samosas"]) {
		const result = await callTool(a, "find_products", { description });
		const body = JSON.stringify(result);
		expect(body, description).not.toContain("BRV-MUS-01");
		expect(body, description).not.toContain("Bravo private");
	}
	// B finds its own product by its code, first.
	expect(productsOf(await callTool(b, "find_products", { description: "Is BRV-MUS-01 available?" }))[0]?.sku).toBe("BRV-MUS-01");
});

it("still abstains when neither words nor meaning match", async () => {
	const result = await callTool(a, "find_products", { description: "laptop charger" });
	expect(result.structuredContent).toMatchObject({ abstained: true, products: [] });
});

it("keeps codes unique within a company, and the same code free for another company", async () => {
	await expect(
		asOwner("UPDATE products SET sku = 'RICE-BAS-05' WHERE org_id = $1 AND sku = 'RICE-SEL-10'", [a.orgId], a.orgId),
	).rejects.toThrow(/products_sku_unique/);
	const both = await asOwner<{ n: number }>("SELECT count(DISTINCT org_id)::int AS n FROM products WHERE sku = 'RICE-BAS-05' AND org_id = ANY($1)", [
		[a.orgId, b.orgId],
	]);
	expect(both[0]?.n).toBe(2);
});

it("merges ranked lists by reciprocal rank fusion", () => {
	const scores = fuse([
		["x", "y", "z"],
		["y", "w"],
	]);
	// y is second in one list and first in the other, so it beats x, first in only one.
	expect([...scores].sort((p, q) => q[1] - p[1]).map(([id]) => id)).toEqual(["y", "x", "w", "z"]);
	expect(scores.get("y")).toBeCloseTo(1 / 62 + 1 / 61, 10);
});
