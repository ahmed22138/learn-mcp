import { env } from "cloudflare:workers";
import { z } from "zod";

// Notes live in Workers KV, never in a variable in this file. Cloudflare runs
// many copies of the Worker and stops them at any time, so a note held in one
// copy's memory would be missing from the others.

const KEY_PREFIX = "note:";

/** The largest time that fits in 12 hex digits. */
const MAX_TIME = 0xffffffffffff;

/** The fields shown in a list. They are also saved as KV metadata. */
export const noteSummarySchema = z.object({
	id: z.string().describe("The note's ID, for get_note and delete_note."),
	title: z.string(),
	customer: z.string().describe("The customer account the note is about."),
	kind: z.enum(["call", "meeting", "email", "other"]),
	createdAt: z.string().describe("When the note was saved, in UTC (ISO 8601)."),
});

export const noteSchema = noteSummarySchema.extend({
	text: z.string().describe("The full note, as the user wrote it."),
});

export type NoteSummary = z.infer<typeof noteSummarySchema>;
export type Note = z.infer<typeof noteSchema>;

/**
 * KV lists keys in alphabetical order. Counting the time down instead of up
 * puts the newest note first, and the random part keeps IDs unique.
 */
function newId(now: number): string {
	const time = (MAX_TIME - now).toString(16).padStart(12, "0");
	const random = crypto.randomUUID().slice(0, 8);
	return `note_${time}${random}`;
}

export async function createNote(input: Omit<Note, "id" | "createdAt">): Promise<Note> {
	const now = Date.now();
	const note: Note = {
		id: newId(now),
		...input,
		createdAt: new Date(now).toISOString(),
	};

	// KV returns metadata with a list, so listing never has to read each note.
	// Metadata is limited to 1,024 bytes, so the full text stays out of it.
	const { text: _text, ...summary } = note;
	await env.NOTES.put(KEY_PREFIX + note.id, JSON.stringify(note), { metadata: summary });

	return note;
}

export async function getNote(id: string): Promise<Note | null> {
	const value = await env.NOTES.get(KEY_PREFIX + id);
	if (value === null) return null;

	try {
		return noteSchema.parse(JSON.parse(value));
	} catch {
		// Parser errors can quote the note's text, and this message is logged.
		throw new Error(`Stored note ${id} is unreadable`);
	}
}

/** Deletes a note and returns it, or returns null if there was none. */
export async function deleteNote(id: string): Promise<Note | null> {
	// KV reports success even when a key doesn't exist, so look first.
	const note = await getNote(id);
	if (note) await env.NOTES.delete(KEY_PREFIX + id);
	return note;
}

export async function listNotes(
	limit: number,
	cursor?: string,
): Promise<{ notes: NoteSummary[]; nextCursor?: string }> {
	const page = await env.NOTES.list({ prefix: KEY_PREFIX, limit, cursor });
	const notes = page.keys.flatMap((key) => {
		const summary = noteSummarySchema.safeParse(key.metadata);
		if (summary.success) return [summary.data];
		// Skip a damaged entry and log it, so it can't hide every other note.
		console.error(`Skipped ${key.name}: its summary is unreadable`);
		return [];
	});

	return {
		notes,
		...(page.list_complete ? {} : { nextCursor: page.cursor }),
	};
}
