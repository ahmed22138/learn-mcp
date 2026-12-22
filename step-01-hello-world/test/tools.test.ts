import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";

interface ToolResult {
	isError?: boolean;
	content: { type: string; text: string }[];
	structuredContent?: Record<string, string>;
}

/** Sends one JSON-RPC request to /mcp and returns its result. */
async function send<T>(method: string, params: object): Promise<T> {
	const response = await exports.default.fetch("http://localhost/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			// Real clients always send Host. Without it, the handler answers 403.
			Host: "localhost",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	expect(response.status).toBe(200);

	// The handler replies with a server-sent event: the JSON follows "data: ".
	const body = await response.text();
	const data = body.split("\n").find((line) => line.startsWith("data: "));
	const message = JSON.parse(data?.slice("data: ".length) ?? body) as { result: T };
	return message.result;
}

const callTool = (name: string, args: object) =>
	send<ToolResult>("tools/call", { name, arguments: args });

it("lists both tools as read-only", async () => {
	const { tools } = await send<{
		tools: { name: string; annotations: { readOnlyHint: boolean } }[];
	}>("tools/list", {});

	expect(tools.map((tool) => tool.name)).toEqual(["greet", "get_time"]);
	expect(tools.every((tool) => tool.annotations.readOnlyHint)).toBe(true);
});

it("greets by name", async () => {
	const result = await callTool("greet", { name: "Ayesha" });
	expect(result.structuredContent).toEqual({
		greeting: "Hello, Ayesha! Nice to meet you.",
	});
});

it.each([{}, { name: "   " }, { name: "x".repeat(101) }])(
	"rejects a missing, blank or very long name (case %#)",
	async (args) => {
		expect((await callTool("greet", args)).isError).toBe(true);
	},
);

it("gives the time in UTC by default", async () => {
	const { structuredContent } = await callTool("get_time", {});
	expect(structuredContent?.timezone).toBe("UTC");
	const age = Date.now() - Date.parse(structuredContent?.utc ?? "");
	expect(Math.abs(age)).toBeLessThan(10_000);
});

it("gives the time in the timezone asked for", async () => {
	const { structuredContent } = await callTool("get_time", {
		timezone: "Asia/Karachi",
	});
	expect(structuredContent?.timezone).toBe("Asia/Karachi");

	// Karachi is UTC+5 all year, so the expected hour can be worked out by hand.
	const utcHour = new Date(structuredContent?.utc ?? "").getUTCHours();
	const localHour = Number(/(\d{2}):\d{2}:\d{2}/.exec(structuredContent?.localTime ?? "")?.[1]);
	expect(localHour).toBe((utcHour + 5) % 24);
});

it("explains how to fix an unknown timezone", async () => {
	const result = await callTool("get_time", { timezone: "Mars/Olympus" });
	expect(result.isError).toBe(true);
	expect(result.content[0]?.text).toContain("Asia/Karachi");
});

it("keeps 20 concurrent requests apart", async () => {
	const names = Array.from({ length: 20 }, (_, i) => `Person ${i + 1}`);

	// Promise.all starts every request before waiting for any of them. They all
	// use JSON-RPC id 1, as separate clients might, so an id can't tell them apart.
	const results = await Promise.all(names.map((name) => callTool("greet", { name })));

	// Promise.all keeps the order, so result N must hold name N.
	expect(results.map((result) => result.structuredContent?.greeting)).toEqual(
		names.map((name) => `Hello, ${name}! Nice to meet you.`),
	);
});
