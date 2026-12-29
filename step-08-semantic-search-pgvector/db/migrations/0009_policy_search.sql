-- 0009: search by meaning (book lessons 19.13 to 19.16, field guide F4).
--
-- * pgvector adds the vector type and the cosine distance operator <=> to
--   Postgres, so passages and their embeddings live in the same database as
--   the sales data, under the same row-level security. No separate vector
--   database, and no second place to keep companies apart.
-- * One passage per numbered rule: a rule is what an answer cites, as
--   "<document title>, line <n>".
-- * The company is on the same row as the embedding. A search filters and
--   orders in one step, so it can't pick its nearest rows across every
--   company first and throw most of them away afterwards (lesson 19.13).
-- * Every embedding stores the model that made it. Numbers from two models
--   can't be compared, so the search reads only rows from today's model and
--   says so when they differ (lesson 19.16).
-- * vector(1024) because bge-m3 (@cf/baai/bge-m3 on Workers AI) makes 1,024
--   numbers. The code checks that too, and fails loudly if not.
-- * No vector index yet: at a few dozen rows a full scan is exact and fast.
--   Instruction 8 adds HNSW and checks it with EXPLAIN.
--
-- Like every migration, npm run db:migrate:all runs this in the shared
-- database and in each dedicated company's database, so the extension and
-- the tables exist wherever a company's rows live. It runs as the owner
-- (BYPASSRLS on Neon), which is why the UPDATE below reaches every company.

-- The extension belongs to one database, not to the Neon project.
CREATE EXTENSION IF NOT EXISTS vector;

-- Migration 0006 closed every function created from then on to the connector
-- (ALTER DEFAULT PRIVILEGES ... REVOKE EXECUTE), so a SECURITY DEFINER
-- function can't slip past the policies unnoticed. That includes the
-- functions pgvector just created: without this grant, <=> fails with
-- "permission denied for function cosine_distance". Grant exactly the
-- extension's own functions, to the connector only, and only after checking
-- that none of them runs with its owner's rights, so 0006's rule still holds.
DO $$
DECLARE
	f regprocedure;
BEGIN
	IF EXISTS (
		SELECT 1 FROM pg_proc AS p
		JOIN pg_depend AS d ON d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
		JOIN pg_extension AS e ON e.oid = d.refobjid AND e.extname = 'vector'
		WHERE p.prosecdef
	) THEN
		RAISE EXCEPTION 'The vector extension has a SECURITY DEFINER function; not granting it to the connector.';
	END IF;
	FOR f IN
		SELECT p.oid::regprocedure FROM pg_proc AS p
		JOIN pg_depend AS d ON d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
		JOIN pg_extension AS e ON e.oid = d.refobjid AND e.extname = 'vector'
	LOOP
		EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO stockroom_connector', f);
	END LOOP;
END
$$;

CREATE TABLE policy_documents (
	org_id       text        NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]+$'),
	-- A short, stable name such as discounts or credit-terms. The citation
	-- shows the title; the ID is how a new version replaces the old one.
	document_id  text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
	title        text        NOT NULL CHECK (btrim(title) <> '' AND length(title) <= 120),
	-- Raised by one each time add_policy_document replaces the document.
	version      integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
	updated_at   timestamptz NOT NULL DEFAULT now(),
	-- Who last loaded it (a user ID from the verified token, or the embed script).
	updated_by   text        NOT NULL,
	PRIMARY KEY (org_id, document_id)
);

CREATE TABLE policy_passages (
	org_id           text         NOT NULL,
	document_id      text         NOT NULL,
	-- The rule's number in its document: the "line" a citation names.
	line             integer      NOT NULL CHECK (line BETWEEN 1 AND 500),
	-- One rule. Long enough for a real rule, short enough to stay one idea.
	content          text         NOT NULL CHECK (btrim(content) <> '' AND length(content) <= 1000),
	embedding        vector(1024) NOT NULL,
	-- Which model made the embedding, such as @cf/baai/bge-m3.
	embedding_model  text         NOT NULL CHECK (btrim(embedding_model) <> ''),
	PRIMARY KEY (org_id, document_id, line),
	-- The company is in the key, so a passage can only belong to a document
	-- of its own company. Deleting a document deletes its passages.
	FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products by meaning: one plain sentence of what the product is for, and its
-- embedding. Both may be empty: a product added later without a description
-- is simply not found by find_products until it has one. The embedding and
-- its model are set together (npm run embed), or not at all.
ALTER TABLE products
	ADD COLUMN description text CHECK (btrim(description) <> '' AND length(description) <= 500),
	ADD COLUMN description_embedding vector(1024),
	ADD COLUMN description_embedding_model text,
	ADD CONSTRAINT products_embedding_with_model CHECK ((description_embedding IS NULL) = (description_embedding_model IS NULL));

-- The sample products (0001) get their sentences here, for every company that
-- has them. Written about what each product is for, not its name, so a
-- search in the user's own words has something to find.
UPDATE products SET description = CASE name
	WHEN 'Basmati rice 5 kg'          THEN 'Long-grain aromatic rice for biryani, pulao and everyday family meals.'
	WHEN 'Sella rice 10 kg'           THEN 'Parboiled rice that stays firm and separate, in a large bag for restaurants and caterers.'
	WHEN 'Chakki atta 10 kg'          THEN 'Stone-ground whole wheat flour for making roti, chapati and paratha at home.'
	WHEN 'Black tea 950 g'            THEN 'Strong loose black tea for doodh patti and milky chai, in a large family pack.'
	WHEN 'Green tea 25 bags'          THEN 'Light green tea in single-cup bags, often drunk after meals for digestion.'
	WHEN 'Extra virgin olive oil 1 L' THEN 'Cold-pressed olive oil for salads, light cooking and massaging hair and skin.'
	WHEN 'Sunflower cooking oil 5 L'  THEN 'Light cooking oil for deep frying pakoras and samosas, in a large can.'
	WHEN 'Red chilli powder 200 g'    THEN 'Ground hot red chillies that add heat and colour to curries and marinades.'
	WHEN 'Garam masala 100 g'         THEN 'A warm blend of ground spices sprinkled on curries and meat dishes at the end of cooking.'
	WHEN 'Desi ghee 1 kg'             THEN 'Clarified butter for frying parathas, tempering daal and making traditional sweets.'
	WHEN 'Sheer khurma mix 1 kg'      THEN 'A ready mix of vermicelli, dates and dry fruit for the sweet milk dessert served on Eid morning.'
END
WHERE description IS NULL;

ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_documents FOR ALL TO PUBLIC
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_passages FOR ALL TO PUBLIC
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The Worker searches both tables and, through add_policy_document (admins
-- only, checked in code), replaces a document's passages in one transaction.
-- products already has row-level security and its grants (0005, 0006).
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_connector;
REVOKE TRUNCATE ON policy_documents, policy_passages FROM PUBLIC, stockroom_connector, CURRENT_USER;
