import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import type { Note } from "../src/notes.ts";
import { BASE, type Connection, connect, connectAs } from "./connect.ts";

interface Reply<T> {
	result?: { isError?: boolean; content?: { text: string }[]; structuredContent?: T; contents?: { text: string }[] };
	error?: { message: string };
}

/** Sends one JSON-RPC request to /mcp as the given connection. */
async function send<T>(as: Connection, method: string, params: object): Promise<Reply<T>> {
	const response = await exports.default.fetch(`${BASE}/mcp`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Host: "localhost",
			Authorization: `Bearer ${as.token}`,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	expect(response.status).toBe(200);
	const body = await response.text();
	const data = body.split("\n").find((line) => line.startsWith("data: "));
	return JSON.parse(data?.slice("data: ".length) ?? body) as Reply<T>;
}

const tool = <T>(as: Connection, name: string, args: object = {}) =>
	send<T>(as, "tools/call", { name, arguments: args });

async function saveNote(as: Connection, title: string): Promise<Note> {
	const reply = await tool<Note>(as, "create_note", { title, customer: "Karachi Foods", text: `${title}, private.`, kind: "call" });
	const note = reply.result?.structuredContent;
	if (!note) throw new Error(`create_note failed: ${JSON.stringify(reply)}`);
	return note;
}

/** Adds an existing user to a company, as an owner would by inviting them. */
async function addMember(orgId: string, userId: string, role: "member" | "admin") {
	await env.AUTH_DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
		.bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
		.run();
}

/** Alice owns a company; Bob is a member of it. Carol is in another company. */
async function setUp() {
	const alice = await connect();
	const bobSelf = await connect();
	await addMember(alice.orgId, bobSelf.userId, "member");
	const bob = await connectAs(bobSelf.userId, bobSelf.cookie, undefined, alice.orgId);
	const carol = await connect();
	return { alice, bob, carol };
}

it("stores each note under its owner's company and user", async () => {
	const { alice } = await setUp();
	const note = await saveNote(alice, "Price list");
	const { keys } = await env.NOTES.list({ prefix: `org:${alice.orgId}:user:${alice.userId}:note:` });
	expect(keys.map((k) => k.name)).toEqual([`org:${alice.orgId}:user:${alice.userId}:note:${note.id}`]);
});

it("doesn't let one user read, list or delete another user's note, even in the same company", async () => {
	const { alice, bob, carol } = await setUp();
	const note = await saveNote(alice, "Alice's note");

	for (const other of [bob, carol]) {
		// Reading by ID answers exactly as if the note didn't exist, so the ID
		// alone doesn't even confirm that the note is there.
		const read = await tool(other, "get_note", { id: note.id });
		expect(read.result?.isError).toBe(true);
		expect(read.result?.content?.[0]?.text).toContain("No note has the ID");

		const listed = await tool<{ notes: Note[] }>(other, "list_notes");
		expect(listed.result?.structuredContent?.notes).toEqual([]);

		const deleted = await tool(other, "delete_note", { id: note.id });
		expect(deleted.result?.isError).toBe(true);

		const resource = await send(other, "resources/read", { uri: `note://${note.id}` });
		expect(resource.error).toBeDefined();
	}

	// Alice's note is still there, untouched.
	const own = await tool<Note>(alice, "get_note", { id: note.id });
	expect(own.result?.structuredContent?.title).toBe("Alice's note");
});

it("refuses list_company_members to a member, with a clear 403-style error", async () => {
	const { bob } = await setUp();
	const reply = await tool(bob, "list_company_members");
	expect(reply.result?.isError).toBe(true);
	expect(reply.result?.content?.[0]?.text).toMatch(/^Forbidden \(403\).*only for company owners and admins.*member/);
	expect(reply.result?.structuredContent).toBeUndefined();
});

it("lists only the admin's own company's members", async () => {
	const { alice, bob, carol } = await setUp();
	const reply = await tool<{ members: { userId: string; role: string }[]; total: number }>(alice, "list_company_members");
	expect(reply.result?.isError).toBeFalsy();
	expect(reply.result?.structuredContent?.members.map((m) => [m.userId, m.role])).toEqual([
		[alice.userId, "owner"],
		[bob.userId, "member"],
	]);
	expect(reply.result?.structuredContent?.members.map((m) => m.userId)).not.toContain(carol.userId);
});

it("gives list_company_members to a member promoted to admin, on their next call", async () => {
	const { alice, bob } = await setUp();
	await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?')
		.bind("admin", bob.userId, alice.orgId)
		.run();
	const reply = await tool<{ total: number }>(bob, "list_company_members");
	expect(reply.result?.structuredContent?.total).toBe(2);
});
