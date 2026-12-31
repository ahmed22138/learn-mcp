-- 0010: product codes, and search by words beside search by meaning (book
-- lesson 19.14, instruction 7).
--
-- The question set showed it: asked for a code such as OIL-SUN-5L, search by
-- meaning ranked the right product first but scored it 0.35 to 0.44, below the
-- 0.55 threshold, so find_products would have abstained. An embedding knows
-- what a text means, not which exact string it is. Search by words finds the
-- code itself. find_products now merges the two lists (src/policy-search.ts).
--
-- * sku: the product's code, unique within a company (the company is in the
--   key, like every key here). Optional: a product added without one is still
--   found by its name and description.
-- * search_words: the code and the name as words for Postgres full-text
--   search, kept up to date by Postgres itself (a generated column). Not the
--   description: meaning covers that, and common words in descriptions
--   ("large", "light") would match nearly anything. 'english' splits a code
--   like OIL-SUN-5L into the whole code and its parts (oil-sun-5l, oil, sun,
--   5l), and drops filler words from questions.
-- * A GIN index finds the words fast once a catalogue is large; at a dozen
--   products Postgres may not use it, and needn't.

-- Separate statements, so each one reads columns that already exist.
ALTER TABLE products ADD COLUMN sku text CHECK (sku ~ '^[A-Z0-9][A-Z0-9-]{1,31}$');
ALTER TABLE products ADD CONSTRAINT products_sku_unique UNIQUE (org_id, sku);
ALTER TABLE products ADD COLUMN search_words tsvector
	GENERATED ALWAYS AS (to_tsvector('english', coalesce(sku, '') || ' ' || name)) STORED;

CREATE INDEX products_search_words_idx ON products USING gin (search_words);

-- The sample products' codes, for every company that has them: category,
-- product, size.
UPDATE products SET sku = CASE name
	WHEN 'Basmati rice 5 kg'          THEN 'RICE-BAS-05'
	WHEN 'Sella rice 10 kg'           THEN 'RICE-SEL-10'
	WHEN 'Chakki atta 10 kg'          THEN 'ATTA-CHK-10'
	WHEN 'Black tea 950 g'            THEN 'TEA-BLK-950'
	WHEN 'Green tea 25 bags'          THEN 'TEA-GRN-25'
	WHEN 'Extra virgin olive oil 1 L' THEN 'OIL-OLV-1L'
	WHEN 'Sunflower cooking oil 5 L'  THEN 'OIL-SUN-5L'
	WHEN 'Red chilli powder 200 g'    THEN 'SPC-CHL-200'
	WHEN 'Garam masala 100 g'         THEN 'SPC-GRM-100'
	WHEN 'Desi ghee 1 kg'             THEN 'DRY-GHE-1KG'
	WHEN 'Sheer khurma mix 1 kg'      THEN 'SEA-SHK-1KG'
END
WHERE sku IS NULL;
