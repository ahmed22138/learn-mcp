import { expect, it } from "vitest";
import { testEnv } from "./test-env.ts";
import { seedCompany } from "../scripts/seed-my-company.ts";
import { companyQuery } from "../src/db.ts";
import type { TenantContext } from "../src/tenant.ts";

// The seed script against the run's own migrated database. Each test makes up
// a new company, so it never collides with the other test files.

const newCompany = () => `company_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const callerIn = (orgId: string): TenantContext => ({ userId: "test-user", orgId, role: "owner", clientId: "test-client", scopes: ["sales"], tier: "shared", database: "HYPERDRIVE", requestId: "test-request" });

/** Rows in each table for one company, and its revenue. */
const summary = (orgId: string) =>
	companyQuery(
		callerIn(orgId),
		`SELECT (SELECT count(*) FROM categories WHERE org_id = $1)::int AS categories,
		        (SELECT count(*) FROM products WHERE org_id = $1)::int AS products,
		        (SELECT count(*) FROM customers WHERE org_id = $1)::int AS customers,
		        (SELECT count(*) FROM orders WHERE org_id = $1)::int AS orders,
		        (SELECT count(*) FROM order_items WHERE org_id = $1)::int AS items,
		        (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1)::int AS flat_rows,
		        (SELECT sum(unit_price * quantity) FROM order_items WHERE org_id = $1)::text AS revenue`,
	);

it("copies every demo table into a new company, with the same totals", async () => {
	const orgId = newCompany();
	await seedCompany(testEnv.TEST_OWNER_DATABASE_URL, orgId, () => {});
	expect(await summary(orgId)).toEqual(await summary("demo"));
});

it("copies nothing the second time, so running it twice can't double the data", async () => {
	const orgId = newCompany();
	const lines: string[] = [];
	await seedCompany(testEnv.TEST_OWNER_DATABASE_URL, orgId, (line) => lines.push(line));
	await seedCompany(testEnv.TEST_OWNER_DATABASE_URL, orgId, (line) => lines.push(line));
	expect(lines[1]).toBe(`Company ${orgId} already has sales data, so nothing was copied.`);
	expect((await summary(orgId))[0]).toMatchObject({ orders: 240, items: 480, flat_rows: 474 });
});

it.each([
	["the demo company itself", "demo", /demo company itself/],
	["an ID with a colon", "org:abc", /doesn't look like a company ID/],
	["an empty ID", "", /doesn't look like a company ID/],
])("refuses %s", async (_label, orgId, message) => {
	await expect(seedCompany(testEnv.TEST_OWNER_DATABASE_URL, orgId, () => {})).rejects.toThrow(message);
});
