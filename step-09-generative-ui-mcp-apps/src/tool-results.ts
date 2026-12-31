import type { TenantContext } from "./tenant.ts";
import { errorCode } from "./db.ts";

// What every tool returns when something goes wrong. The text is written for
// the model: what went wrong, then what to do next.

export const toolError = (text: string) => ({
	isError: true,
	content: [{ type: "text" as const, text }],
});

/**
 * Runs a tool and turns an unexpected failure, such as the database being
 * unreachable, into `advice` for the model.
 *
 * Neither the caller nor the logs ever get the error's message: a Postgres
 * message or detail can quote a row ("Failing row contains ..."), name a
 * table or a host. The log line has only what lesson 19.10 allows: the
 * company, the tool, the outcome, the error's code and the time.
 */
export async function withAdvice<T>(tool: string, caller: TenantContext, advice: string, run: () => Promise<T>) {
	try {
		return await run();
	} catch (error) {
		console.error(
			JSON.stringify({ event: "tool_error", tool, orgId: caller.orgId, outcome: "error", code: errorCode(error), at: new Date().toISOString() }),
		);
		return toolError(advice);
	}
}
