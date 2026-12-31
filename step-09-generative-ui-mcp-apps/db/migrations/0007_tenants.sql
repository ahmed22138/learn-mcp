-- 0007: the tenants table, which says where each company's business data lives
-- (TENANCY.md, "Decision").
--
-- * A company with no row here is on the shared tier: shared tables in this
--   database, kept apart by row-level security. That is every company that
--   signs up, so nothing has to be written for them.
-- * A company with tier 'dedicated' has its own Neon database. db_binding names
--   the Worker's Hyperdrive binding for it (cloudflare.config.ts), such as
--   HYPERDRIVE_ENTERPRISE_1. The tenant router (src/db.ts) connects through that
--   binding and nothing else; if the binding is missing it refuses, and never
--   falls back to the shared database.
--
-- The table lives in the shared database, the one the router always reaches
-- first. Like every database, a dedicated one runs this migration too, so all
-- tenant databases have the same schema; there the table stays empty.
--
-- Rows are written by the platform operator, as the owner, with
-- npm run db:tenant:set (scripts/set-tenant.ts). The Worker may only read its
-- own company's row: it gets SELECT and nothing else, under the same forced
-- row-level security as the business tables.

CREATE TABLE tenants (
	org_id     text        PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]+$'),
	tier       text        NOT NULL CHECK (tier IN ('shared', 'dedicated')),
	-- The Hyperdrive binding that reaches this company's database.
	db_binding text        NOT NULL,
	updated_at timestamptz NOT NULL DEFAULT now(),
	-- A shared company always goes through the shared binding, and a dedicated
	-- one through a binding of its own, so a typo can't send a dedicated
	-- company to the shared database or the other way round.
	CONSTRAINT tenants_binding_matches_tier CHECK (
		(tier = 'shared' AND db_binding = 'HYPERDRIVE')
		OR (tier = 'dedicated' AND db_binding ~ '^HYPERDRIVE_[A-Z0-9_]+$')
	)
);

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants FOR ALL TO PUBLIC
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read only for the Worker: a company can't move itself to another tier or
-- point itself at another company's database.
GRANT SELECT ON tenants TO stockroom_connector;
REVOKE TRUNCATE ON tenants FROM PUBLIC, stockroom_connector, CURRENT_USER;
