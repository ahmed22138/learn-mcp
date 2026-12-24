import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// DON'T COPY THIS. It is a deliberately bad version of create_note, kept for
// comparison (see tool-design-comparison.md). Nothing imports this file, so the
// server never offers this tool.

export function registerBadTool(server: McpServer): void {
	server.registerTool(
		"process", // Vague: process what? It shares no word with "save a note".
		{
			// No title, description, output schema or annotations.
			inputSchema: z.object({
				// Loose: accepts anything, and doesn't say what the tool needs.
				data: z.record(z.string(), z.unknown()).optional(),
			}),
		},
		async ({ data }) => {
			// A code the model can't act on.
			if (!data) throw new Error("ERR_400");

			await env.NOTES.put(`bad:${crypto.randomUUID()}`, JSON.stringify(data));

			// No ID, so the model can't read or delete what it just saved.
			return { content: [{ type: "text", text: "ok" }] };
		},
	);
}
