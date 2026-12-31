import { env } from "cloudflare:workers";
import { afterAll, beforeAll, expect, it } from "vitest";
import { testEnv } from "./test-env.ts";
import { asOwner, callTool, leakedMarkers, setUpTwoCompanies, TOOL_CALLS } from "./two-companies.ts";

// The query check: the tools' own SQL, with row-level security out of the way.
//
// The data matrix (data-matrix.test.ts) can't see a tool query that forgot
// its org_id filter, because row-level security still hides the other
// company's rows. So here the Worker under test connects as the owner, which
// has BYPASSRLS on Neon and skips every policy, and every tool is called as
// company A again. Now the only thing keeping B's rows out is each query's own
// `org_id = $1`; a query without it shows B's marker rows, or counts B's
// orders into A's totals.
//
// Overriding env.HYPERDRIVE affects this test file only: each test file runs
// with its own copy of env.

const { a, b } = await setUpTwoCompanies();
let original: typeof env.HYPERDRIVE;

beforeAll(async () => {
	// The check means nothing if the role still has policies applied, so make sure it skips them.
	const [owner] = await asOwner<{ bypass: boolean }>("SELECT rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user");
	expect(owner?.bypass, "the query check needs an owner role with BYPASSRLS, as Neon's neondb_owner has").toBe(true);
	original = env.HYPERDRIVE;
	// The Worker only ever reads connectionString from this binding, so a plain object will do.
	(env as { HYPERDRIVE: { connectionString: string } }).HYPERDRIVE = { connectionString: testEnv.TEST_OWNER_DATABASE_URL };
});

afterAll(() => {
	(env as { HYPERDRIVE: typeof original }).HYPERDRIVE = original;
});

it.each(TOOL_CALLS.map((call, i) => [`${call.tool} ${JSON.stringify(call.args)}`, i] as const))(
	"with row-level security bypassed, %s still returns only A's data",
	async (_name, i) => {
		const call = TOOL_CALLS[i]!;
		const result = await callTool(a, call.tool, call.args);
		expect(leakedMarkers(result, call.args)).toEqual([]);
		expect(JSON.stringify(result)).not.toContain(b.orgId);
		call.ownData(result, a);
	},
);
