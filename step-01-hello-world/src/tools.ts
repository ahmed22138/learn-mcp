import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// The model reads the names, descriptions and schemas below to decide which
// tool to call and what to send, so they are written for the model.

export function registerTools(server: McpServer): void {
	server.registerTool(
		"greet",
		{
			title: "Greet someone",
			description:
				"Return a friendly greeting for one person. Use this when the user asks to greet, welcome or say hello to someone by name.",
			inputSchema: z.object({
				name: z
					.string()
					.trim()
					.min(1)
					.max(100)
					.describe('Name of the person to greet, for example "Ayesha".'),
			}),
			outputSchema: z.object({
				greeting: z.string().describe("The finished greeting."),
			}),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async ({ name }) => {
			const greeting = `Hello, ${name}! Nice to meet you.`;
			return {
				content: [{ type: "text", text: greeting }],
				structuredContent: { greeting },
			};
		},
	);

	server.registerTool(
		"get_time",
		{
			title: "Get the current time",
			description:
				"Return the current date and time in one timezone. Use this when the user asks what time or date it is, now or in a particular place. For a city or country, pass its IANA timezone. Without a timezone, the answer is in UTC.",
			inputSchema: z.object({
				timezone: z
					.string()
					.trim()
					.min(1)
					.max(64)
					.default("UTC")
					.describe(
						'IANA timezone name, for example "Asia/Karachi" or "America/New_York". Defaults to "UTC".',
					),
			}),
			outputSchema: z.object({
				timezone: z.string().describe("The timezone used for localTime."),
				localTime: z
					.string()
					.describe("Current date and time in that timezone, for people to read."),
				utc: z.string().describe("The same moment in UTC, in ISO 8601 format."),
			}),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async ({ timezone }) => {
			const now = new Date();
			let localTime: string;

			try {
				localTime = new Intl.DateTimeFormat("en-GB", {
					dateStyle: "full",
					timeStyle: "long",
					timeZone: timezone,
				}).format(now);
			} catch {
				// Intl throws on an unknown timezone. Say how to fix it, so the model
				// can correct the value and call the tool again.
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `Unknown timezone "${timezone}". Use an IANA name such as "Asia/Karachi" or "Europe/London".`,
						},
					],
				};
			}

			return {
				content: [{ type: "text", text: `${localTime} (${timezone})` }],
				structuredContent: { timezone, localTime, utc: now.toISOString() },
			};
		},
	);
}
