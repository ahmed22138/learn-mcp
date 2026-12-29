import { env } from "cloudflare:workers";
import { EMBEDDING_MODEL, type Embedder, testEmbedder, workersAiEmbedder } from "./embeddings.ts";

// The Worker's embedder. EMBEDDINGS in cloudflare.config.ts says which one:
// "workers-ai" (bge-m3 through the AI binding, no API key, nothing to leak)
// when deployed and in npm run dev, "test" in the tests (vitest.config.ts),
// so they need no network and no Cloudflare login.

const bgeM3 = workersAiEmbedder((texts) => env.AI.run(EMBEDDING_MODEL, { text: texts }));

/** The embedder this Worker uses, chosen by its EMBEDDINGS setting. */
export function embedder(): Embedder {
	return env.EMBEDDINGS === "test" ? testEmbedder : bgeM3;
}

/** Embeds texts with this Worker's model. Fails loudly unless every vector has 1,024 numbers. */
export function embed(texts: string[]): Promise<number[][]> {
	return embedder().embed(texts);
}
