-- 0011: HNSW indexes for search by meaning (book lesson 19.15).
--
-- What EXPLAIN showed (2026-12-30, local Postgres 17 with pgvector, NOTES.md):
-- * Today, with about 15 passages a company, a search reads the company's own
--   rows through the primary key (it starts with org_id), sorts them by
--   distance and keeps three: under 1 ms. There is nothing for an index to do.
-- * With 50,000 passages from 50 companies, the planner still reads only the
--   company's own rows through the primary key, and ignores HNSW: 1,000
--   passages for one company took about 20 ms. The cost grows with one
--   company's passages, not with the table.
-- * HNSW wins once one company has tens of thousands of passages: searching
--   50,000 vectors took 501 ms without it and 12 ms with it.
--
-- So these indexes cost little today (a few rows) and are ready for the day
-- a company loads a large handbook. Their price: HNSW is approximate (it can
-- miss the true nearest passage; the question set measures that), each
-- insert does more work, and the index is larger than the vectors it holds
-- (391 MB beside a 268 MB table for 50,000 passages).
--
-- vector_cosine_ops: the index must use the same distance as the query
-- (<=>, cosine). An index built for another distance is never used.

CREATE INDEX policy_passages_embedding_hnsw ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX products_description_embedding_hnsw ON products USING hnsw (description_embedding vector_cosine_ops);

-- HNSW finds the nearest vectors across every company first and filters by
-- company after. By default it looks at 40 candidates (hnsw.ef_search), so a
-- small company in a big shared table could get fewer than three of its own
-- passages back, and abstain when it shouldn't. An iterative scan (pgvector
-- 0.8 and later) keeps searching until the query has its rows, in exact
-- distance order with strict_order. Set on the database, so every connection
-- gets it: the Worker's through Hyperdrive, the scripts' and the tests'.
DO $$
BEGIN
	IF string_to_array((SELECT extversion FROM pg_extension WHERE extname = 'vector'), '.')::int[] < ARRAY[0, 8] THEN
		RAISE EXCEPTION 'pgvector % has no iterative scans; it needs 0.8 or later.', (SELECT extversion FROM pg_extension WHERE extname = 'vector');
	END IF;
	EXECUTE format('ALTER DATABASE %I SET hnsw.iterative_scan = strict_order', current_database());
END
$$;
