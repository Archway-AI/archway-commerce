-- 0003: hardening, written after the first review of Milestone 1. Put later schema changes in new numbered files.
-- Two parts, in one transaction.
--
-- 1. Catch-up. 0001 gained flat_shipping_minor and cm__carts_token_ix after commit 9829e9b, and a database built from that older 0001
--    never got them (the old migrator skipped every file once cm__shops existed). IF NOT EXISTS makes this a no-op on a database that
--    has them, so a fresh database, a current one and an old one all end in the same state.
-- 2. Append-only means append-only. 0001 refuses UPDATE of the history tables; this refuses DELETE and TRUNCATE too, in a trigger,
--    because the application's own role holds the right to delete and a role grant is not something this file can rely on.
--    base.cm__refuse_delete() is the one function this module defines: the shared base.refuse_column_change() cannot say no to a
--    DELETE (a BEFORE DELETE trigger that returns NEW returns NULL and silently skips the row) or to a TRUNCATE (no row to compare).
--    When the module moves into base-layer, that function moves to core with the rest of the trigger helpers.
--    Tenant erasure is a deliberate privileged step: as the table owner, in one transaction,
--      ALTER TABLE base.<table> DISABLE TRIGGER <table>_append_only; DELETE ...; ALTER TABLE base.<table> ENABLE TRIGGER <table>_append_only;
BEGIN;

ALTER TABLE base.cm__shops ADD COLUMN IF NOT EXISTS flat_shipping_minor bigint NOT NULL DEFAULT 0 CHECK (flat_shipping_minor >= 0);
CREATE INDEX IF NOT EXISTS cm__carts_token_ix ON base.cm__carts (token);

DO $migration$
BEGIN
  IF to_regprocedure('base.cm__refuse_delete()') IS NOT NULL THEN
    RETURN;
  END IF;

CREATE FUNCTION base.cm__refuse_delete() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'append_only: % is not allowed on %', TG_OP, TG_TABLE_NAME USING ERRCODE = 'check_violation';
END
$$;

CREATE TRIGGER cm__inventory_adjustments_append_only BEFORE DELETE OR TRUNCATE ON base.cm__inventory_adjustments
  FOR EACH STATEMENT EXECUTE FUNCTION base.cm__refuse_delete();
CREATE TRIGGER cm__order_lines_append_only BEFORE DELETE OR TRUNCATE ON base.cm__order_lines
  FOR EACH STATEMENT EXECUTE FUNCTION base.cm__refuse_delete();
CREATE TRIGGER cm__order_discounts_append_only BEFORE DELETE OR TRUNCATE ON base.cm__order_discounts
  FOR EACH STATEMENT EXECUTE FUNCTION base.cm__refuse_delete();
CREATE TRIGGER cm__payment_transactions_append_only BEFORE DELETE OR TRUNCATE ON base.cm__payment_transactions
  FOR EACH STATEMENT EXECUTE FUNCTION base.cm__refuse_delete();
END
$migration$;

COMMIT;
