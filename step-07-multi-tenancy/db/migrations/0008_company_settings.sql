-- 0008: each company's own settings (instruction 5). Per-company rules without
-- per-company code (book lesson 19.11): every company runs the same tools, and
-- this row tells them how that company works.
--
-- * No row means the defaults (src/settings.ts), so a new company needs
--   nothing written.
-- * The table is in every tenant database, like the business tables, so a
--   dedicated company's settings live in its own database and are reached
--   through the tenant router.
-- * Forced row-level security, as on every table holding org_id: a company
--   reads and writes only its own row, even if a query forgets its WHERE.
-- * The Worker may read, insert and update its own row, never delete it, and
--   only update_company_settings writes, after checking the caller is an admin.
--   The Worker caches the row in KV under org:<orgId>:settings and deletes
--   that entry after every update.

CREATE TABLE company_settings (
	org_id                   text          PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]+$'),
	-- The currency the company reports in, as an ISO 4217 code. A label for
	-- now: no figure is converted.
	currency                 text          NOT NULL DEFAULT 'PKR' CHECK (currency IN ('PKR', 'USD', 'AED', 'SAR', 'GBP', 'EUR')),
	-- The month the company's fiscal year starts: 7 is July, as in Pakistan.
	fiscal_year_start_month  smallint      NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
	-- A monthly sales target in the company's currency, or NULL for none.
	sales_threshold          numeric(14,2) CHECK (sales_threshold >= 0),
	updated_at               timestamptz   NOT NULL DEFAULT now(),
	-- Who last changed them (a user ID from the verified token), for the audit trail.
	updated_by               text          NOT NULL
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings FOR ALL TO PUBLIC
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_connector;
REVOKE TRUNCATE ON company_settings FROM PUBLIC, stockroom_connector, CURRENT_USER;
