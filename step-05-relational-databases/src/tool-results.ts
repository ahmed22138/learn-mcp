// What every tool returns when something goes wrong. The text is written for
// the model: what went wrong, then what to do next.

export const toolError = (text: string) => ({
	isError: true,
	content: [{ type: "text" as const, text }],
});

/**
 * Runs a tool and turns an unexpected failure, such as the database being
 * unreachable, into `advice` for the model. The details go to the logs, never
 * to the caller: an error message from Postgres can name tables, values or
 * hosts.
 */
export async function withAdvice<T>(tool: string, advice: string, run: () => Promise<T>) {
	try {
		return await run();
	} catch (error) {
		console.error(`${tool} failed:`, error instanceof Error ? error.message : "unknown error");
		return toolError(advice);
	}
}
