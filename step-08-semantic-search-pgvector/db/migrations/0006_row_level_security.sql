-- 0006: row-level security on every business table (book lessons 19.8 to 19.10).
--
-- Until now only our own WHERE org_id = $1 kept one company's rows from
-- another. One forgotten clause would leak. From here Postgres enforces it
-- too: a query sees, and may write, only the rows of the company set for its
-- transaction with set_config('app.tenant_id', <company>, true) (forTenant in
-- src/db.ts, and the seed script).
--
-- * ENABLE turns the policies on. FORCE applies them to the table's owner as
--   well, so no role we connect as skips them by accident. (Roles with
--   BYPASSRLS, such as Neon's neondb_owner, still skip them: that is why the
--   Worker connects as stockroom_connector, which has NOBYPASSRLS.)
-- * One policy per table, for every role (TO PUBLIC), not only the connector:
--   a policy for one role would leave every other role seeing nothing, and a
--   later policy for another role could widen access without anyone noticing.
-- * USING decides which rows a query may see, update or delete; WITH CHECK
--   decides which rows it may insert or update into. Both compare with the
--   company set for this transaction.
-- * current_setting('app.tenant_id', true) is NULL when no company is set
--   (and '' on a connection where one was set by an earlier transaction).
--   org_id is never NULL or '', so a query with no company sees no rows:
--   it fails closed, not open.

DO $$
DECLARE
	t text;
BEGIN
	FOREACH t IN ARRAY ARRAY[
		'public.customers', 'public.categories', 'public.products', 'public.orders', 'public.order_items',
		'staging.flat_sales', 'staging.order_lines_1nf', 'staging.orders_2nf', 'staging.order_lines_2nf'
	] LOOP
		EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
		EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
		EXECUTE format(
			$sql$CREATE POLICY tenant_isolation ON %s FOR ALL TO PUBLIC
			     USING (org_id = current_setting('app.tenant_id', true))
			     WITH CHECK (org_id = current_setting('app.tenant_id', true))$sql$,
			t
		);
	END LOOP;
END
$$;

-- TRUNCATE ignores row-level security: one TRUNCATE would empty every
-- company's rows at once. Nobody needs it, so no role keeps it, the owner
-- included (an owner's rights are ordinary grants it can give up).
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public, staging FROM PUBLIC, stockroom_connector, CURRENT_USER;

-- A SECURITY DEFINER function runs with its owner's rights, and so skips the
-- policies (lesson 19.10). There are none today; make sure a function added
-- later can't be called by the connector until someone grants it on purpose.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
