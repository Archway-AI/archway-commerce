BEGIN;
SET LOCAL lock_timeout = '5s';

-- 0808: a shop's order number and legacy id counters move to a row of their own. Taking them from cm__shops held the shop row FOR UPDATE for
-- the whole of an order's transaction: every insert that names the shop by foreign key (a cart, a checkout, a customer) waited for its KEY SHARE,
-- and each order changed the shop row's xmin, which is part of the storefront catalog cache key (0801). Nothing references this table, so a
-- lock on it blocks only another allocation, and changing it leaves cm__shops alone. fillfactor 50 keeps each update in its page (HOT).
-- cm__shops keeps its two columns (additive only); the trigger below carries any write to them (a script, or pre-0808 code still draining)
-- forward into cm__shop_counters, never back. Post-0808 code allocates only from cm__shop_counters and never writes cm__shops' columns.
--
-- SINGLE-VERSION CUTOVER REQUIRED (NO MIXED WRITERS). Never run pre-0808 and post-0808 order or legacy-id writers against the same database at
-- the same time: pre-0808 writers serialize on the cm__shops row, post-0808 writers on the cm__shop_counters row, so a mix of the two can hand
-- out the same order number or legacy id twice. Apply this migration, then stop and drain every pre-0808 writer before starting any post-0808
-- writer.
--
-- ROLLBACK (back to pre-0808 code), only with ALL writers stopped: copy the counters back, never moving either one down, then start the
-- pre-0808 writers:
--   UPDATE base.cm__shops s
--   SET next_order_number = GREATEST(s.next_order_number, c.next_order_number),
--       next_legacy_id = GREATEST(s.next_legacy_id, c.next_legacy_id)
--   FROM base.cm__shop_counters c
--   WHERE c.org_id = s.org_id;
CREATE TABLE IF NOT EXISTS base.cm__shop_counters (
  org_id uuid NOT NULL PRIMARY KEY REFERENCES base.cm__shops (org_id) ON DELETE CASCADE,
  next_order_number integer NOT NULL DEFAULT 1001 CHECK (next_order_number > 0),
  next_legacy_id bigint NOT NULL DEFAULT 1000000000000000 CHECK (next_legacy_id < 9007199254740992)
) WITH (fillfactor = 50);

-- Every new shop gets its row, whoever inserts it (seeds, tests, the platform's shop creation, which is bound to the new org). The triggers
-- run as the writer, not SECURITY DEFINER: every role that writes shops writes tenant rows of the shop it is bound to, and gets the grants below.
CREATE OR REPLACE FUNCTION base.cm_init_shop_counters() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  INSERT INTO base.cm__shop_counters (org_id, next_order_number, next_legacy_id)
    VALUES (NEW.org_id, NEW.next_order_number, NEW.next_legacy_id)
    ON CONFLICT (org_id) DO NOTHING;
  RETURN NULL;
END
$fn$;

-- A write to the old columns (code from before 0808, or a script) moves the counters forward, never back.
CREATE OR REPLACE FUNCTION base.cm_forward_shop_counters() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  INSERT INTO base.cm__shop_counters AS c (org_id, next_order_number, next_legacy_id)
    VALUES (NEW.org_id, NEW.next_order_number, NEW.next_legacy_id)
    ON CONFLICT (org_id) DO UPDATE SET
      next_order_number = greatest(c.next_order_number, excluded.next_order_number),
      next_legacy_id = greatest(c.next_legacy_id, excluded.next_legacy_id)
    WHERE c.next_order_number < excluded.next_order_number OR c.next_legacy_id < excluded.next_legacy_id;
  RETURN NULL;
END
$fn$;

CREATE OR REPLACE TRIGGER cm_shop_counters_init AFTER INSERT ON base.cm__shops
  FOR EACH ROW EXECUTE FUNCTION base.cm_init_shop_counters();
CREATE OR REPLACE TRIGGER cm_shop_counters_forward AFTER UPDATE OF next_order_number, next_legacy_id ON base.cm__shops
  FOR EACH ROW WHEN (NEW.next_order_number IS DISTINCT FROM OLD.next_order_number OR NEW.next_legacy_id IS DISTINCT FROM OLD.next_legacy_id)
  EXECUTE FUNCTION base.cm_forward_shop_counters();

INSERT INTO base.cm__shop_counters (org_id, next_order_number, next_legacy_id)
  SELECT org_id, next_order_number, next_legacy_id FROM base.cm__shops
  ON CONFLICT (org_id) DO NOTHING;

-- The same tenant policy and writers as the other shop tables (0801, 0802). Before activation, db/activation/tenant_rls.sql covers it.
DO $rls$
DECLARE
  writer_role name;
BEGIN
  IF (SELECT relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'base.cm__products'::regclass) THEN
    ALTER TABLE ONLY base.cm__shop_counters ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ONLY base.cm__shop_counters FORCE ROW LEVEL SECURITY;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__shop_counters'::regclass AND polname = 'tenant_org') THEN
      CREATE POLICY tenant_org ON base.cm__shop_counters
        USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
    END IF;
  END IF;
  FOR writer_role IN
    SELECT DISTINCT grantee FROM information_schema.role_table_grants
      WHERE table_schema = 'base' AND table_name = 'cm__products' AND privilege_type = 'UPDATE'
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON base.cm__shop_counters TO %I', writer_role);
  END LOOP;
END
$rls$;

COMMIT;
