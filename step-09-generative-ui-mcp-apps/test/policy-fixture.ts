import { embedCompany } from "../scripts/embed.ts";
import { splitRules, testEmbedder } from "../src/embeddings.ts";

// Policies for the test companies, loaded the way npm run embed loads them
// (the same splitter, the same transaction with the company set), with the
// test embedder, so the tests need no network.
//
// The two companies' discount rules answer the same question differently
// (10% and 5%), so a search that crossed companies would show it. Each
// company also has a rule with a marker no other company has: it must never
// appear in anything another company gets back.

export const A_POLICIES = {
	discounts: `# Discounts
1. A salesperson may give up to 10% discount without approval.
2. A discount above 10% needs the sales manager's approval in writing.
3. No discount may go above 15% of the list price.
4. Alpha secret loyalty bonus of 31% for founding members.`,
	returns: `# Returns
1. Unopened cartons may be returned within 14 days for a credit note.
2. Damaged goods must be reported within 48 hours with a photo.`,
	"credit-terms": `# Credit terms
1. Regular shops may pay 30 days after the invoice date.
2. Only the finance manager may raise a credit limit.`,
};

export const B_POLICIES = {
	discounts: `# Discounts
1. A salesperson may give up to 5% discount without approval.
2. A discount above 5% needs the store manager's approval.
3. Bravo secret festival markup of 23% applies every Friday.`,
	returns: `# Returns
1. Customers may return any item within 7 days with the receipt.`,
};

/** Text only A's policies contain, and only B's. */
export const A_POLICY_MARKER = "Alpha secret loyalty bonus";
export const B_POLICY_MARKER = "Bravo secret festival markup";

/** A product description that matches "oil for deep frying samosas" even better than the sample sunflower oil: bait for a leak. */
export const BAIT_DESCRIPTION = "Oil for deep frying samosas and pakoras at home.";

export const DISCOUNT_QUESTION = "How much discount can a salesperson give without approval?";

/** Loads `docs` for `orgId` into the database at `url` (an owner connection string), and embeds the company's product descriptions. */
export async function loadPolicies(url: string, orgId: string, docs: Record<string, string>): Promise<void> {
	const documents = Object.entries(docs).map(([documentId, markdown]) => ({ documentId, ...splitRules(markdown) }));
	await embedCompany(url, orgId, documents, testEmbedder, () => {});
}
