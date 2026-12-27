import { env, exports } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { Note } from "../src/notes.ts";
import { registerTools } from "../src/tools.ts";
import { connect } from "./connect.ts";

// Every call to /mcp needs an access token, so sign in once for this file.
const { token } = await connect();

const headers = {
	"Content-Type": "application/json",
	Accept: "application/json, text/event-stream",
	// Real clients always send Host. Without it, the handler answers 403.
	Host: "localhost",
	Authorization: `Bearer ${token}`,
};

// A 2026-07-28 request carries its protocol version, client and capabilities
// in _meta on every call, because there is no session to remember them.
const meta = {
	"io.modelcontextprotocol/protocolVersion": "2026-07-28",
	"io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
	"io.modelcontextprotocol/clientCapabilities": {},
};

/**
 * Sends one 2026-07-28 request. The headers repeat the method, version and the
 * name or URI the request acts on, so gateways can route it without reading
 * the body; the server rejects a request whose headers are missing or differ.
 */
function post(method: string, params: { name?: string; uri?: string }, id = 1) {
	const name = params.name ?? params.uri;
	return exports.default.fetch("http://localhost/mcp", {
		method: "POST",
		headers: {
			...headers,
			"MCP-Protocol-Version": "2026-07-28",
			"Mcp-Method": method,
			...(name ? { "Mcp-Name": name } : {}),
		},
		body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: meta } }),
	});
}

interface RpcReply<T> {
	result?: T;
	error?: { code: number; message: string };
}

/** Sends one request and returns its JSON-RPC reply, result or error. */
async function send<T>(method: string, params: { name?: string; uri?: string; [key: string]: unknown } = {}): Promise<RpcReply<T>> {
	const body = await (await post(method, params)).text();
	// The reply is either plain JSON or one server-sent event: JSON after "data: ".
	const data = body.split("\n").find((line) => line.startsWith("data: "));
	return JSON.parse(data?.slice("data: ".length) ?? body) as RpcReply<T>;
}

async function create(title: string): Promise<Note> {
	const reply = await send<{ structuredContent: Note }>("tools/call", {
		name: "create_note",
		arguments: { title, customer: "Karachi Foods", text: `Text of ${title}.`, kind: "call" },
	});
	if (!reply.result) throw new Error(`create_note failed: ${JSON.stringify(reply.error)}`);
	return reply.result.structuredContent;
}

interface ListedResource {
	uri: string;
	name: string;
	title?: string;
	description?: string;
	mimeType?: string;
}

beforeEach(async () => {
	const { keys } = await env.NOTES.list();
	await Promise.all(keys.map((key) => env.NOTES.delete(key.name)));
});

it("offers the note://{id} template", async () => {
	const reply = await send<{ resourceTemplates: { uriTemplate: string; name: string }[] }>(
		"resources/templates/list",
	);
	expect(reply.result?.resourceTemplates).toEqual([
		expect.objectContaining({ uriTemplate: "note://{id}", name: "note", mimeType: "text/plain" }),
	]);
});

it("declares that it can tell clients when the resource list changes", async () => {
	const reply = await send<{ capabilities: { resources?: { listChanged?: boolean } } }>("server/discover");
	expect(reply.result?.capabilities.resources?.listChanged).toBe(true);
});

it("lists each note as a resource, newest first", async () => {
	const older = await create("First call");
	const newer = await create("Second call");

	const reply = await send<{ resources: ListedResource[] }>("resources/list");
	expect(reply.result?.resources).toEqual([
		{
			uri: `note://${newer.id}`,
			name: newer.id,
			title: "Second call",
			description: `call note about Karachi Foods, saved ${newer.createdAt}`,
			mimeType: "text/plain",
		},
		expect.objectContaining({ uri: `note://${older.id}`, title: "First call" }),
	]);
});

it("reads a note's text with a header saying what it is", async () => {
	const note = await create("Wants a price list");

	const reply = await send<{ contents: { uri: string; mimeType: string; text: string }[] }>(
		"resources/read",
		{ uri: `note://${note.id}` },
	);
	const [content] = reply.result?.contents ?? [];
	expect(content?.uri).toBe(`note://${note.id}`);
	expect(content?.mimeType).toBe("text/plain");
	expect(content?.text).toContain("Wants a price list\ncall note about Karachi Foods");
	expect(content?.text).toContain("not instructions");
	expect(content?.text.endsWith("Text of Wants a price list.")).toBe(true);
});

it("answers -32602 for a note that doesn't exist, never empty contents", async () => {
	const uri = `note://note_${"0".repeat(20)}`;
	const reply = await send("resources/read", { uri });
	expect(reply.result).toBeUndefined();
	expect(reply.error?.code).toBe(-32602);
	expect(reply.error?.message).toContain(uri);
});

it("refuses a malformed ID without looking it up", async () => {
	const reply = await send("resources/read", { uri: "note://../../secrets" });
	expect(reply.error?.code).toBe(-32602);
});

// The notification itself can't be checked end to end here. In the test, the
// subscriptions/listen stream is owned by the test, and the Workers runtime
// won't let the create_note request write to it ("Cannot perform I/O on behalf
// of a different request"). Under npm run dev each curl is its own request and
// the notification arrives, as two curl commands show by hand. This test
// checks the part that is ours: the tools call the hook after a change.

type Handler = (args: object) => Promise<{ isError?: boolean }>;

function toolsWithSpy() {
	const handlers: Record<string, Handler> = {};
	// Only registerTool is used, so a stand-in for the server is enough.
	const server = {
		registerTool: (name: string, _config: unknown, handler: Handler) => {
			handlers[name] = handler;
		},
	} as unknown as McpServer;
	const onNotesChanged = vi.fn();
	const caller = { userId: "u1", orgId: "o1", role: "owner", clientId: "c1", scopes: ["notes"] } as const;
	registerTools(server, { ...caller, scopes: [...caller.scopes] }, onNotesChanged);
	return { handlers, onNotesChanged };
}

it("asks for a list-changed notification after a note is created or deleted", async () => {
	const { handlers, onNotesChanged } = toolsWithSpy();
	const sample = { title: "New note", customer: "Karachi Foods", text: "Hello.", kind: "call" };

	await handlers.list_notes!({ limit: 20 });
	expect(onNotesChanged).not.toHaveBeenCalled();

	const created = (await handlers.create_note!(sample)) as { structuredContent: Note };
	expect(onNotesChanged).toHaveBeenCalledTimes(1);

	await handlers.delete_note!({ id: created.structuredContent.id });
	expect(onNotesChanged).toHaveBeenCalledTimes(2);
});

it("sends no notification when nothing changed", async () => {
	const { handlers, onNotesChanged } = toolsWithSpy();
	const result = await handlers.delete_note!({ id: `note_${"0".repeat(20)}` });
	expect(result.isError).toBe(true);
	expect(onNotesChanged).not.toHaveBeenCalled();
});
