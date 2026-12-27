import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Note, NoteSummary } from "../src/notes.ts";
import { connect } from "./connect.ts";

// Every call to /mcp needs an access token, so sign in once for this file.
const { token, orgId, userId } = await connect();

// Where this user's notes live in KV.
const key = (id: string) => `org:${orgId}:user:${userId}:note:${id}`;

interface ToolResult<T> {
	isError?: boolean;
	content: { type: string; text: string }[];
	structuredContent?: T;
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
			Authorization: `Bearer ${token}`,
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

const callTool = <T>(name: string, args: object) =>
	send<ToolResult<T>>("tools/call", { name, arguments: args });

const sample = {
	title: "Wants a price list",
	customer: "Karachi Foods",
	text: "Called Ali. He wants a price list on Friday.",
	kind: "call",
};

async function create(changes: object = {}): Promise<Note> {
	const { structuredContent } = await callTool<Note>("create_note", { ...sample, ...changes });
	if (!structuredContent) throw new Error("create_note returned no note");
	return structuredContent;
}

const list = async (args: object = {}) =>
	(await callTool<{ notes: NoteSummary[]; nextCursor?: string }>("list_notes", args)).structuredContent;

const missingId = `note_${"0".repeat(20)}`;

// Start every test with an empty store.
beforeEach(async () => {
	const { keys } = await env.NOTES.list();
	await Promise.all(keys.map((key) => env.NOTES.delete(key.name)));
});

afterEach(() => vi.restoreAllMocks());

it("offers its six tools, and marks only delete_note as destructive", async () => {
	const { tools } = await send<{
		tools: { name: string; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }[];
	}>("tools/list", {});

	expect(
		tools.map(({ name, annotations: a }) => [name, a.readOnlyHint, a.destructiveHint]),
	).toEqual([
		["get_my_access", true, false],
		["list_notes", true, false],
		["get_note", true, false],
		["create_note", false, false],
		["delete_note", false, true],
		["list_company_members", true, false],
	]);
});

it("saves a note in KV and reads it back in full", async () => {
	const note = await create();
	expect(note).toMatchObject(sample);
	expect(await env.NOTES.get(key(note.id), "json")).toEqual(note);
	expect((await callTool<Note>("get_note", { id: note.id })).structuredContent).toEqual(note);
});

it("returns text that is enough on its own, beside the structured content", async () => {
	// Claude reads structuredContent only when a result has no text, so the text
	// must hold whatever the model needs for its answer or its next call.
	const created = await callTool<Note>("create_note", sample);
	const id = created.structuredContent?.id ?? "missing";
	await create();
	const page = await callTool<{ nextCursor?: string }>("list_notes", { limit: 1 });
	const all = await callTool("list_notes", {});
	const read = await callTool("get_note", { id });
	const deleted = await callTool("delete_note", { id });

	expect(created.content[0]?.text).toContain(id);
	expect(page.content[0]?.text).toContain(page.structuredContent?.nextCursor ?? "missing");
	expect(all.content[0]?.text).toContain(id);
	expect(read.content[0]?.text).toContain(sample.text);
	expect(deleted.content[0]?.text).toContain(sample.title);
	for (const result of [created, page, all, read, deleted]) {
		expect(result.structuredContent).toBeDefined();
	}
});

it("lists summaries without the full text", async () => {
	const { text: _text, ...summary } = await create();
	expect(await list()).toEqual({ notes: [summary] });
});

it("lists the newest note first", async () => {
	await create({ title: "First" });
	// IDs are ordered by millisecond, so make sure the clock moves on.
	await new Promise((resolve) => setTimeout(resolve, 5));
	await create({ title: "Second" });
	expect((await list())?.notes.map((note) => note.title)).toEqual(["Second", "First"]);
});

it("pages through every note once", async () => {
	const created = await Promise.all([create(), create(), create()]);
	const first = await list({ limit: 2 });
	expect(first?.notes).toHaveLength(2);
	const second = await list({ limit: 2, cursor: first?.nextCursor });
	expect(second?.nextCursor).toBeUndefined();

	const seen = [...(first?.notes ?? []), ...(second?.notes ?? [])].map((note) => note.id);
	expect(seen.sort()).toEqual(created.map((note) => note.id).sort());
});

it("deletes only the note asked for", async () => {
	const [gone, kept] = await Promise.all([create(), create()]);
	expect((await callTool("delete_note", { id: gone.id })).structuredContent).toEqual({
		id: gone.id,
		title: gone.title,
	});
	expect((await callTool("get_note", { id: gone.id })).isError).toBe(true);
	expect((await list())?.notes.map((note) => note.id)).toEqual([kept.id]);
});

it.each(["get_note", "delete_note"])("%s says what to do when no note has the ID", async (tool) => {
	const result = await callTool(tool, { id: missingId });
	expect(result.isError).toBe(true);
	expect(result.content[0]?.text).toContain("list_notes");
});

it("accepts the longest title and customer, even in Urdu", async () => {
	// Urdu letters take more bytes, and KV metadata is limited to 1,024 bytes.
	const longest = "ک".repeat(80);
	expect((await create({ title: longest, customer: longest })).title).toBe(longest);
});

it('uses the kind "other" when none is given', async () => {
	expect((await create({ kind: undefined })).kind).toBe("other");
});

it.each([
	["create_note", { ...sample, title: undefined }],
	["create_note", { ...sample, customer: "   " }],
	["create_note", { ...sample, title: "x".repeat(81) }],
	["create_note", { ...sample, title: "two\nlines" }],
	["create_note", { ...sample, text: "x".repeat(5001) }],
	["create_note", { ...sample, kind: "phone" }],
	["get_note", { id: "Wants a price list" }],
	["delete_note", {}],
	["list_notes", { limit: 0 }],
	["list_notes", { limit: 51 }],
	// An ignored filter would look like a filtered answer, so it is refused.
	["list_notes", { customer: "Karachi Foods" }],
	["get_note", { id: missingId, title: "Price list" }],
])("%s refuses bad input (case %#)", async (tool, args) => {
	expect((await callTool(tool, args)).isError).toBe(true);
	expect((await env.NOTES.list()).keys).toHaveLength(0);
});

it("names every field that needs fixing", async () => {
	const result = await callTool("create_note", { ...sample, title: undefined, customer: " ", kind: "phone" });
	const text = result.content[0]?.text;
	expect(text).toContain("title");
	expect(text).toContain("customer: Can't be blank.");
	expect(text).toContain('"call"|"meeting"|"email"|"other"');
});

it("lists the other notes when one entry is damaged", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const note = await create();
	await env.NOTES.put(key(missingId), "damaged");
	expect((await list())?.notes.map(({ id }) => id)).toEqual([note.id]);
	expect(log).toHaveBeenCalledOnce();
});

it("doesn't repeat a damaged note's contents in the error or the logs", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	await env.NOTES.put(key(missingId), "private words");
	const result = await callTool("get_note", { id: missingId });
	expect(result.isError).toBe(true);
	expect(result.content[0]?.text).toContain("Try once more");
	expect(JSON.stringify([result, log.mock.calls])).not.toContain("private");
});

it.each([
	["list_notes", "list", {}, "without it"],
	["get_note", "get", { id: missingId }, "Try once more"],
	["create_note", "put", sample, "Check list_notes"],
	["delete_note", "get", { id: missingId }, "Check with get_note"],
] as const)("%s gives advice when KV fails", async (tool, method, args, advice) => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const kv = vi.spyOn(env.NOTES, method).mockRejectedValue(new Error("KV internal detail"));
	const result = await callTool(tool, args);
	expect(kv).toHaveBeenCalled();
	expect(result.isError).toBe(true);
	expect(result.content[0]?.text).toContain(advice);
	expect(result.content[0]?.text).not.toContain("internal detail");
});
