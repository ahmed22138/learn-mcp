import type { App } from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";

/**
 * What a widget knows about the tool result it was opened for.
 * - waiting: connected (or connecting), no result yet
 * - ready:   the tool's structuredContent, which every Stockroom tool returns,
 *            and its text, the same answer written for the model (and for
 *            people: empty results explain themselves there)
 * - error:   the tool said isError, or the host connection failed; the message
 *            is the tool's own advice text, written for a person to read
 */
export type ToolState<T> = { status: "waiting" } | { status: "ready"; data: T; text: string } | { status: "error"; message: string };

/** The parts of a tool result a widget reads. */
interface ToolResult {
	isError?: boolean;
	content?: { type: string; text?: string }[];
	structuredContent?: unknown;
}

/** The first text block of a result, which is where our tools put their message. */
function textOf(result: ToolResult): string {
	return result.content?.find((block) => block.type === "text")?.text ?? "";
}

/** Turns any tool result (the first one, or one from callServerTool) into a ToolState. */
export function toToolState<T>(result: ToolResult): ToolState<T> {
	if (result.isError) return { status: "error", message: textOf(result) || "The tool reported an error." };
	if (typeof result.structuredContent !== "object" || result.structuredContent === null) {
		return { status: "error", message: "The tool returned no data for this screen." };
	}
	// Trusted shape: the server validated it against the tool's outputSchema.
	return { status: "ready", data: result.structuredContent as T, text: textOf(result) };
}

/**
 * Every Stockroom widget starts here. It connects to the host with the
 * standard MCP Apps API only (no window.openai, nothing Claude-only), applies
 * the host's colours, fonts and light or dark theme, and keeps the latest tool
 * result. The widget never receives or sends a company or user ID: the host
 * calls /mcp with the signed-in user's token, and the server works out the
 * company from it.
 */
export function useToolResult<T>(name: string): { app: App | null; state: ToolState<T>; setState: (state: ToolState<T>) => void } {
	const [state, setState] = useState<ToolState<T>>({ status: "waiting" });

	const { app, error } = useApp({
		appInfo: { name, version: "1.0.0" },
		capabilities: {},
		// Handlers go on before connect(), so the first result is never missed.
		onAppCreated: (created) => {
			created.ontoolresult = (result) => setState(toToolState<T>(result));
			created.ontoolcancelled = () => setState({ status: "error", message: "The request was cancelled." });
		},
	});

	// Host colours, fonts and theme as CSS variables (theme.css has fallbacks
	// for hosts that send none).
	useHostStyles(app, app?.getHostContext());

	if (error) return { app, state: { status: "error", message: `Couldn't connect to the chat app: ${error.message}` }, setState };
	return { app, state, setState };
}
