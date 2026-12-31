import { forTenant } from "./db.ts";
import { embedder } from "./embed.ts";
import { splitRules, toVectorLiteral } from "./embeddings.ts";
import type { TenantContext } from "./tenant.ts";

// Adding or replacing one policy document for the caller's company
// (add_policy_document, admins only: the tool checks the role).
//
// 1. Check and split the text, one passage per numbered rule, before anything
//    else: a badly written document costs no embedding and changes nothing.
// 2. Read the current version. If the title and every rule are the same, and
//    were embedded with today's model, do nothing: calling twice with the same
//    text has no further effect (the tool is idempotent), and costs nothing.
// 3. Embed the rules through the AI binding, outside any transaction, so a
//    slow or failed call to Workers AI never holds a Neon connection and
//    leaves the old version untouched.
// 4. One write transaction with the company set: raise the version (or add
//    the document), delete the old passages, insert the new ones. Search sees
//    the old version or the new one, never half of each.

/** The most characters one document may have: 50 rules of a few lines each, about 5,000 tokens. */
export const MAX_DOCUMENT_CHARACTERS = 20_000;

/** A mistake in the document the user can fix, as opposed to a failure of the server. */
export class DocumentError extends Error {}

export interface DocumentResult {
	documentId: string;
	title: string;
	status: "added" | "replaced" | "unchanged";
	version: number;
	previousVersion: number | null;
	passages: number;
	model: string;
}

export function checkDocument(text: string): ReturnType<typeof splitRules> {
	if (text.length > MAX_DOCUMENT_CHARACTERS) {
		throw new DocumentError(
			`The document is ${text.length.toLocaleString("en")} characters; the most is ${MAX_DOCUMENT_CHARACTERS.toLocaleString("en")}. Nothing was changed. Split it into smaller documents (for example one per topic), each with its own document ID, and add them one at a time.`,
		);
	}
	try {
		return splitRules(text);
	} catch (error) {
		throw new DocumentError(`${(error as Error).message} Nothing was changed.`);
	}
}

export async function addPolicyDocument(caller: TenantContext, documentId: string, text: string): Promise<DocumentResult> {
	const { title, rules } = checkDocument(text);
	const model = embedder();

	const current = await forTenant(caller, async (db) => {
		const [doc] = await db.query<{ title: string; version: number }>(
			"SELECT title, version FROM policy_documents WHERE org_id = $1 AND document_id = $2",
			[documentId],
		);
		const passages = await db.query<{ line: number; content: string; embedding_model: string }>(
			"SELECT line, content, embedding_model FROM policy_passages WHERE org_id = $1 AND document_id = $2 ORDER BY line",
			[documentId],
		);
		return doc ? { ...doc, passages } : undefined;
	});

	const same =
		current !== undefined &&
		current.title === title &&
		current.passages.length === rules.length &&
		current.passages.every((p, i) => p.line === rules[i]?.line && p.content === rules[i]?.content && p.embedding_model === model.model);
	if (same) {
		return { documentId, title, status: "unchanged", version: current.version, previousVersion: current.version, passages: rules.length, model: model.model };
	}

	const vectors = await model.embed(rules.map((rule) => rule.content));

	const version = await forTenant(
		caller,
		async (db) => {
			const [doc] = await db.query<{ version: number }>(
				`INSERT INTO policy_documents (org_id, document_id, title, updated_by)
				 VALUES ($1, $2, $3, $4)
				 ON CONFLICT (org_id, document_id)
				 DO UPDATE SET title = EXCLUDED.title, version = policy_documents.version + 1, updated_at = now(), updated_by = EXCLUDED.updated_by
				 RETURNING version`,
				[documentId, title, caller.userId],
			);
			await db.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [documentId]);
			// Every rule in one statement: one round trip, whatever the length.
			await db.query(
				`INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
				 SELECT $1, $2, rule.line, rule.content, rule.embedding::vector, $3
				 FROM unnest($4::int[], $5::text[], $6::text[]) AS rule(line, content, embedding)`,
				[documentId, model.model, rules.map((r) => r.line), rules.map((r) => r.content), vectors.map(toVectorLiteral)],
			);
			return doc?.version ?? 1;
		},
		"write",
	);

	return {
		documentId,
		title,
		status: current ? "replaced" : "added",
		version,
		previousVersion: current?.version ?? null,
		passages: rules.length,
		model: model.model,
	};
}
