import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { MAX_DOCUMENT_CHARACTERS } from "../src/policy-documents.ts";
import { connect, connectAs } from "./connect.ts";
import { A_POLICIES, B_POLICIES, loadPolicies } from "./policy-fixture.ts";
import { addMember } from "./tenancy/fixture.ts";
import { testEnv } from "./test-env.ts";
import { asOwner, callTool } from "./two-companies.ts";

// add_policy_document: admins only, one passage per rule, and a new version
// replaces the old one for this company in one transaction.

const URL = testEnv.TEST_OWNER_DATABASE_URL;

/** A company whose owner is Alice, with Bob in it as `role`, connected to it. */
async function aliceAndBob(role: "member" | "admin") {
	const alice = await connect();
	const bobSelf = await connect(`bob-${crypto.randomUUID()}@example.test`);
	await addMember(alice.orgId, bobSelf.userId, role);
	const bob = await connectAs(bobSelf.userId, bobSelf.cookie, undefined, alice.orgId);
	return { alice, bob, bobUserId: bobSelf.userId };
}

const DELIVERY_V1 = `# Delivery
1. Orders placed before noon are delivered the next working day.
2. Delivery is free for orders above Rs 20,000.`;

const DELIVERY_V2 = `# Delivery
1. Orders placed before 3 pm are delivered the next working day.
2. Delivery is free for orders above Rs 25,000.
3. Remote towns are delivered within five working days.`;

const passagesOf = (orgId: string, documentId: string) =>
	asOwner<{ line: number; content: string; updated_by: string; version: number }>(
		`SELECT p.line, p.content, d.updated_by, d.version FROM policy_passages AS p
		 JOIN policy_documents AS d USING (org_id, document_id)
		 WHERE p.org_id = $1 AND p.document_id = $2 ORDER BY p.line`,
		[orgId, documentId],
		orgId,
	);

it("adds a document as one passage per rule, which search finds and cites", async () => {
	const alice = await connect();
	const added = await callTool(alice, "add_policy_document", { documentId: "delivery", text: DELIVERY_V1 });
	expect(added.isError).toBeFalsy();
	expect(added.structuredContent).toMatchObject({ documentId: "delivery", title: "Delivery", status: "added", version: 1, previousVersion: null, passages: 2 });
	const rows = await passagesOf(alice.orgId, "delivery");
	expect(rows.map((r) => [r.line, r.content])).toEqual([
		[1, "Orders placed before noon are delivered the next working day."],
		[2, "Delivery is free for orders above Rs 20,000."],
	]);
	// Who loaded it: the user from the verified token.
	expect(rows[0]?.updated_by).toBe(alice.userId);

	const search = await callTool(alice, "search_sales_policy", { question: "Is delivery free for a big order?" });
	expect(search.structuredContent?.passages[0]?.citation).toBe("Delivery, line 2");
});

it("replaces the previous version in full, and the same text again changes nothing", async () => {
	const alice = await connect();
	await callTool(alice, "add_policy_document", { documentId: "delivery", text: DELIVERY_V1 });

	const replaced = await callTool(alice, "add_policy_document", { documentId: "delivery", text: DELIVERY_V2 });
	expect(replaced.structuredContent).toMatchObject({ status: "replaced", version: 2, previousVersion: 1, passages: 3 });
	const rows = await passagesOf(alice.orgId, "delivery");
	expect(rows.map((r) => r.content)).toEqual([
		"Orders placed before 3 pm are delivered the next working day.",
		"Delivery is free for orders above Rs 25,000.",
		"Remote towns are delivered within five working days.",
	]);
	// No rule of the old version is left to be found.
	const search = await callTool(alice, "search_sales_policy", { question: "Is delivery free for a big order?" });
	expect(JSON.stringify(search)).not.toContain("20,000");

	const again = await callTool(alice, "add_policy_document", { documentId: "delivery", text: DELIVERY_V2 });
	expect(again.structuredContent).toMatchObject({ status: "unchanged", version: 2, passages: 3 });
	expect((await passagesOf(alice.orgId, "delivery"))[0]?.version).toBe(2);
});

it("changes only the caller's company, even for a document ID another company also uses", async () => {
	const [a, b] = await Promise.all([connect(), connect()]);
	await loadPolicies(URL, a.orgId, A_POLICIES);
	await loadPolicies(URL, b.orgId, B_POLICIES);
	const before = await passagesOf(b.orgId, "discounts");

	const replaced = await callTool(a, "add_policy_document", { documentId: "discounts", text: "# Discounts\n1. No discounts at all this month." });
	expect(replaced.structuredContent).toMatchObject({ status: "replaced", passages: 1 });
	expect(await passagesOf(b.orgId, "discounts")).toEqual(before);
	expect((await passagesOf(a.orgId, "discounts")).map((r) => r.content)).toEqual(["No discounts at all this month."]);
});

it("refuses a member with a 403-style error and changes nothing; an admin may", async () => {
	const { alice, bob } = await aliceAndBob("member");
	await callTool(alice, "add_policy_document", { documentId: "delivery", text: DELIVERY_V1 });

	const refused = await callTool(bob, "add_policy_document", { documentId: "delivery", text: DELIVERY_V2 });
	expect(refused.isError).toBe(true);
	expect(refused.content[0]?.text).toMatch(/^Forbidden \(403\): add_policy_document is only for company owners and admins, and your role in this company is member/);
	expect(refused.structuredContent).toBeUndefined();
	expect((await passagesOf(alice.orgId, "delivery")).map((r) => r.version)).toEqual([1, 1]);

	const admin = await aliceAndBob("admin");
	const allowed = await callTool(admin.bob, "add_policy_document", { documentId: "delivery", text: DELIVERY_V1 });
	expect(allowed.structuredContent).toMatchObject({ status: "added" });
});

it("refuses an admin demoted since connecting, on the very next call", async () => {
	const { alice, bob, bobUserId } = await aliceAndBob("admin");
	await env.AUTH_DB.prepare('UPDATE "member" SET "role" = \'member\' WHERE "userId" = ? AND "organizationId" = ?').bind(bobUserId, alice.orgId).run();
	const refused = await callTool(bob, "add_policy_document", { documentId: "delivery", text: DELIVERY_V1 });
	expect(refused.content[0]?.text).toMatch(/^Forbidden \(403\)/);
	expect(await passagesOf(alice.orgId, "delivery")).toEqual([]);
});

it("refuses a document that is too large, with the limit and what to do, and changes nothing", async () => {
	const alice = await connect();
	await callTool(alice, "add_policy_document", { documentId: "delivery", text: DELIVERY_V1 });

	const long = `# Delivery\n${Array.from({ length: 40 }, (_, i) => `${i + 1}. ${"Deliveries follow the route plan. ".repeat(16)}`).join("\n")}`;
	expect(long.length).toBeGreaterThan(MAX_DOCUMENT_CHARACTERS);
	const tooLarge = await callTool(alice, "add_policy_document", { documentId: "delivery", text: long });
	expect(tooLarge.isError).toBe(true);
	expect(tooLarge.content[0]?.text).toMatch(/the most is 20,000\. Nothing was changed\. Split it into smaller documents/);

	const tooManyRules = `# Delivery\n${Array.from({ length: 51 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n")}`;
	expect((await callTool(alice, "add_policy_document", { documentId: "delivery", text: tooManyRules })).content[0]?.text).toMatch(/51 rules; the most is 50/);

	const longRule = `# Delivery\n1. ${"x".repeat(1001)}`;
	expect((await callTool(alice, "add_policy_document", { documentId: "delivery", text: longRule })).content[0]?.text).toMatch(/Rule 1 is 1001 characters/);

	const far = await callTool(alice, "add_policy_document", { documentId: "delivery", text: "x".repeat(100_001) });
	expect(far.isError).toBe(true);

	expect((await passagesOf(alice.orgId, "delivery")).map((r) => r.version)).toEqual([1, 1]);
});

it("refuses a badly written document with a message that says how to fix it", async () => {
	const alice = await connect();
	for (const [text, message] of [
		["1. A rule without a title.", /title on its first line/],
		["# Delivery\nAll staff must read this.\n1. A rule.", /isn't the title or part of a numbered rule/],
		["# Delivery\n1. One.\n3. Three.", /numbered 1, 2, 3/],
	] as const) {
		const result = await callTool(alice, "add_policy_document", { documentId: "delivery", text });
		expect(result.isError, text).toBe(true);
		expect(result.content[0]?.text, text).toMatch(message);
		expect(result.content[0]?.text, text).toMatch(/Nothing was changed/);
	}
	const badId = await callTool(alice, "add_policy_document", { documentId: "Delivery Rules!", text: DELIVERY_V1 });
	expect(badId.isError).toBe(true);
	expect(await passagesOf(alice.orgId, "delivery")).toEqual([]);
});
