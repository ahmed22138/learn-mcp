# Step 08 notes: Search by Meaning with pgvector

Live server: https://learn-mcp-step-08.devmcp.workers.dev/mcp
Route: Semester edition / On my own / FDE Hackathon   (keep one)
Hours: in class ___ · at home ___ · total ___
Defence video: <link>

## What I built and how to run it

<in your own words: what this step added to the server, and how you would explain it to Stockroom>

Commands (from this folder):

- `npm test`: the whole suite (342 tests) against a real Postgres. Needs `TEST_DATABASE_URL` in `.env.test`.
- `npm run typecheck`
- `npm run eval:retrieval -- --test --ci`: the question set with the test embedder, as CI runs it.
- `npm run eval:retrieval -- --cf`: the question set with the real bge-m3, through my cf login.
- `npm run db:migrate:all`: migrations on every company's database.
- `npm run db:seed:step -- <companyId>`, then `npm run embed -- <companyId> <indus-wholesale|margalla-mart> --cf`: sample data and policies for a company.
- `npm run deploy`

## My decisions

<in your own words: the choices you made and why, and anything Claude proposed that you changed, refused or fixed. Choices made in this step that you can explain:>
<- adding product codes and hybrid search (words + meaning) instead of meaning alone>
<- testing against a local Postgres in Docker before Neon was ready>
<- keeping the HNSW index although Postgres doesn't use it at today's size>
<- the threshold of 0.55 (numbers below)>

## Retrieval question set

`evals/retrieval.json`: 12 questions, six per company (Indus Wholesale and Margalla Mart), five that the policies answer and one off-topic question each, written as a salesperson would ask. CI runs it on every push to this step (`.github/workflows/step-08-retrieval.yml`) with the test embedder, and fails if either number drops below `evals/baseline.json`.

| Model | Found in the top three | Correct abstentions | Threshold |
| --- | --- | --- | --- |
| bge-m3 (`@cf/baai/bge-m3`, the deployed model) | 8 of 10 | 2 of 2 | 0.55 |
| Test embedder (`test-lexicon-v1`, CI only) | 6 of 10 | 1 of 2 | 0.30 |

**Threshold chosen: 0.55** (`src/embeddings.ts`). With bge-m3 the highest-scoring off-topic question reached 0.494, and the lowest-scoring expected rule that was in the top three scored 0.599. The first threshold, 0.50, was only 0.006 above the off-topic score; 0.55 sits in the middle of the gap, with about 0.05 of room on each side. Only two off-topic questions back this choice, so more off-topic questions would make it safer.

**The two misses** are ranking misses, which no threshold can fix: the right rule isn't in the top three.

- iw-3, "Can a brand-new shop buy from us on credit?": the answer is Credit terms line 2 (a new customer pays cash on delivery), but the six-month credit rule ranks higher.
- mm-4, the loyalty card question: Discounts line 4 scores 0.603, but three other discount rules score higher.

Fixing them means rewording those rules with the policy owner, not changing the questions.

**Product search.** The question set also holds six product requests: three by code (OIL-SUN-5L, TEA-GRN-25, SPC-GRM-100) and three by meaning. Search by meaning alone ranked the coded product first but scored it 0.35 to 0.44, below the threshold, so `find_products` would have abstained. Migration 0010 added product codes and search by words (Postgres full-text search on the code and name), merged with search by meaning by reciprocal rank fusion; a code in the request always comes first. `test/product-search.test.ts` runs these six requests and all pass.

## EXPLAIN, the HNSW index and cost

Measured on 30 December 2026 on a local Postgres 17 with pgvector, with random vectors in place of real ones.

| Size | How Postgres searches | Time |
| --- | --- | --- |
| Today: about 15 passages a company | Reads the company's rows through the primary key, sorts by distance, keeps 3 | 0.5 ms |
| 50,000 passages, 50 companies, 1,000 in the one searched | Same: reads only that company's rows, ignores HNSW | about 20 ms |
| One company with 50,000 passages, no index | Reads every passage | 501 ms |
| Same, with HNSW | HNSW index scan | 12 ms |

The primary key starts with `org_id`, so a search reads only the signed-in company's passages: the cost grows with the largest company's policies, not with the table. HNSW starts to matter when one company has tens of thousands of passages. Migration 0011 adds HNSW indexes (cosine) on passages and product descriptions, and sets `hnsw.iterative_scan = strict_order` on each database, so a filtered search keeps looking until it has three of the company's own passages. The price of HNSW: it is approximate (it missed an exact match once in the test), slower to write, and bigger than the table (391 MB of index beside 268 MB of table for 50,000 passages).

Cost per 1,000 passages (prices from the Cloudflare and Neon pricing pages, updated 23 December 2026):

| | Per 1,000 passages |
| --- | --- |
| Storage | about 13 MB (5.4 KB table + 7.8 KB HNSW index each): about $0.005 a month at $0.35 per GB-month. Neon's free 1 GB holds about 75,000 |
| Embedding them once | about 25,000 tokens (my rules average 22): about $0.0003 at $0.012 per million tokens, or 27 of the 10,000 free neurons a day |
| 1,000 searches | about 15,000 tokens of questions: about $0.0002 |

## Tenant isolation

- `policy_documents` and `policy_passages` carry `org_id` in every key and have forced row-level security with `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)` (migration 0009). Products' description, embedding and code sit on the same row as `org_id`, under the policy products already had.
- Every search runs inside `forTenant`, with the company from the signed-in user, never from tool input.
- `test/policy-search.test.ts`: the same question gives each company its own rule, and one company's search never returns another company's passage, even when it uses that company's own words.
- `test/product-search.test.ts`: company A can't find company B's product by B's code, name or meaning.
- `test/tenancy/cross-tenant.test.ts` and `test/data-matrix.test.ts`: the new tables are in the forced-RLS check, and the search and add tools are attacked across shared and dedicated companies.
- Bug found by the tests: step 6's `ALTER DEFAULT PRIVILEGES ... REVOKE EXECUTE` also closed pgvector's functions to the connector ("permission denied for function cosine_distance"). Migration 0009 now grants only the vector extension's functions to `stockroom_connector`, after checking that none is `SECURITY DEFINER`.

## Live testing

Company A (shared tier) seeded with the sample data and the Indus Wholesale policies, embedded with bge-m3. Results on the deployed server:

| Request | Result |
| --- | --- |
| How much discount can I give without asking my manager? | Discounts, line 1: up to 10% (similarity 0.774) |
| A shop opened a carton of tea and wants to return it | Returns, line 3: opened cartons are not taken back |
| What's our policy on hiring a part-time delivery driver? | Abstained |
| Something to fry samosas in | Sunflower cooking oil 5 L (OIL-SUN-5L), by meaning |
| Is TEA-GRN-25 available? | Green tea 25 bags, by code, first |

Screenshots: `claude.png` (a cited returns answer in Claude) and `chatgpt.png` (a cited discount answer in ChatGPT, asked in Roman Urdu).

## Practice

Practice:

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
