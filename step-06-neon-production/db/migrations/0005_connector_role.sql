-- 0005: the connector role, the only role the Worker connects as.
--
-- Two roles, two jobs:
-- * The owner (neondb_owner on Neon) owns the tables and runs these
--   migrations and the seed script. On Neon it has BYPASSRLS, so it skips
--   every row-level security policy. The Worker must never connect as it.
-- * stockroom_connector reads and writes business rows and nothing else: it
--   can't create, alter or drop anything, owns nothing, and has NOBYPASSRLS,
--   so the policies in a later migration apply to every query it runs.
--
-- Why SQL and not the Neon console: a role made in the console or through the
-- API joins neon_superuser and gets BYPASSRLS, which skips every policy. A role
-- made with CREATE ROLE gets only what is granted below. test/roles.test.ts
-- fails the build if the role ever has BYPASSRLS or joins neon_superuser.
--
-- No password here: this file is committed, and your fork is public. The role
-- is created without one (so nobody can sign in as it yet), and
-- npm run db:connector-password:dev / :step sets a random one from your own
-- terminal (scripts/set-connector-password.ts).
--
-- Roles belong to the whole Postgres server (a Neon branch), not to one
-- database, and the tests create several databases on your dev branch. So the
-- role is created only if it isn't there yet; the grants below are per
-- database and run every time.

DO $$
BEGIN
	IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
		CREATE ROLE stockroom_connector
			LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
			-- A dropped connection must not leave sessions piling up.
			CONNECTION LIMIT 50;
	END IF;
END
$$;

-- The owner may switch to the connector role (SET ROLE), but doesn't inherit
-- its rights. The tests use this to create a short-lived login role per run
-- that is a member of stockroom_connector (test/pg-databases.ts). On Postgres
-- 16 and later the role's creator already has ADMIN on it, which allows this.
GRANT stockroom_connector TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;

DO $$
BEGIN
	EXECUTE format('GRANT CONNECT ON DATABASE %I TO stockroom_connector', current_database());
END
$$;

-- Use the schemas, but never CREATE in them: that is what "can't change the
-- schema" means. (Postgres 15 and later already take CREATE on public away
-- from everyone; this says so explicitly.)
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public, staging TO stockroom_connector;

-- The business tables: read and write rows. Not TRUNCATE, which ignores
-- row-level security and would empty every company's rows at once, and not
-- REFERENCES or TRIGGER.
GRANT SELECT, INSERT, UPDATE, DELETE ON customers, categories, products, orders, order_items TO stockroom_connector;

-- New rows take their IDs from these identity sequences.
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO stockroom_connector;

-- The staging tables are the client's original spreadsheet and its 1NF and
-- 2NF versions, kept for compare_designs: read only.
GRANT SELECT ON ALL TABLES IN SCHEMA staging TO stockroom_connector;

-- Nothing here for schema_migrations: only the owner's migration runner needs
-- it. There is deliberately no ALTER DEFAULT PRIVILEGES either, so a table a
-- later migration adds gets no rights until that migration grants them.
