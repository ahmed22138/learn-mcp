import { afterEach, expect, it, vi } from "vitest";
import type { TenantContext } from "../src/tenant.ts";
import { withAdvice } from "../src/tool-results.ts";

// Lesson 19.10: logs and errors are a way out for rows that row-level
// security never sees. A Postgres error can quote the failing row in its
// message or detail, so neither the model nor the logs may get it.

afterEach(() => vi.restoreAllMocks());

const caller: TenantContext = { userId: "u1", orgId: "company_a", role: "member", clientId: "c1", scopes: ["sales"], tier: "shared", database: "HYPERDRIVE", requestId: "test-request" };

/** An error shaped like the one Postgres gives for a failed CHECK, row values and all. */
function postgresError(): Error {
	return Object.assign(new Error('new row for relation "customers" violates check constraint "customers_email_check"'), {
		code: "23514",
		detail: "Failing row contains (company_b, 7, Secret Shop, secret@shop.example, Karachi).",
		table: "customers",
	});
}

it("gives the model only the advice, and logs the company, tool, outcome, code and time, never the row", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const result = await withAdvice("create_order", caller, "Nothing was saved. Tell the user.", async () => {
		throw postgresError();
	});

	expect(result).toEqual({ isError: true, content: [{ type: "text", text: "Nothing was saved. Tell the user." }] });

	const lines = log.mock.calls.map((call) => call.map(String).join(" "));
	expect(lines).toHaveLength(1);
	const entry = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
	expect(Object.keys(entry).sort()).toEqual(["at", "code", "event", "orgId", "outcome", "tool"]);
	expect(entry).toMatchObject({ event: "tool_error", tool: "create_order", orgId: "company_a", outcome: "error", code: "23514" });
	for (const secret of ["Secret Shop", "secret@shop.example", "company_b", "customers_email_check", "Failing row"]) {
		expect(lines[0]).not.toContain(secret);
	}
});
