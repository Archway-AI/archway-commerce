-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';

DO $ck$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_attribute
      WHERE attrelid = 'base.cm__checkouts'::regclass AND attname = 'tip_minor' AND NOT attisdropped) THEN
    ALTER TABLE base.cm__checkouts ADD COLUMN IF NOT EXISTS tip_minor bigint NOT NULL DEFAULT 0;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint
      WHERE conrelid = 'base.cm__checkouts'::regclass AND conname = 'cm__checkouts_tip_minor_ck') THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm__checkouts_tip_minor_ck
      CHECK (tip_minor >= 0) NOT VALID;
  END IF;
END
$ck$;

DO $ck$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_attribute
      WHERE attrelid = 'base.cm__orders'::regclass AND attname = 'tip_minor' AND NOT attisdropped) THEN
    ALTER TABLE base.cm__orders ADD COLUMN IF NOT EXISTS tip_minor bigint NOT NULL DEFAULT 0;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint
      WHERE conrelid = 'base.cm__orders'::regclass AND conname = 'cm__orders_tip_minor_ck') THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm__orders_tip_minor_ck
      CHECK (tip_minor >= 0) NOT VALID;
  END IF;
END
$ck$;

ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm__checkouts_tip_minor_ck;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm__orders_tip_minor_ck;

-- Both ledger checks use the same bigint equation in minor units.
CREATE OR REPLACE FUNCTION base.cm_ledger_total_minor(
  subtotal bigint, discount bigint, shipping bigint, tax bigint,
  duty bigint, import_tax bigint, customs_fee bigint, tip bigint
) RETURNS bigint LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN subtotal - discount + shipping + tax + duty + import_tax + customs_fee + tip;

DO $ledger$
DECLARE
  grantee name;
BEGIN
  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__gov_keys'::regclass AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION base.cm_ledger_total_minor(bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint) TO %I', grantee);
  END LOOP;
END
$ledger$;

-- Replace each equation atomically. Release the exclusive lock before validation.
DO $ck$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint
      WHERE conrelid = 'base.cm__checkouts'::regclass AND conname = 'cm_checkout_total_check'
        AND pg_get_constraintdef(oid) ~ '\mtip_minor\M') THEN
    ALTER TABLE base.cm__checkouts
      DROP CONSTRAINT IF EXISTS cm_checkout_total_check,
      ADD CONSTRAINT cm_checkout_total_check CHECK (
        total_minor IS NULL OR total_minor = base.cm_ledger_total_minor(
          subtotal_minor, discount_minor, coalesce(shipping_minor, 0), coalesce(tax_minor, 0),
          duty_minor, import_tax_minor, customs_fee_minor, tip_minor)
      ) NOT VALID;
  END IF;
END
$ck$;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_total_check;

DO $ck$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint
      WHERE conrelid = 'base.cm__orders'::regclass AND conname = 'cm_order_total_check'
        AND pg_get_constraintdef(oid) ~ '\mtip_minor\M') THEN
    ALTER TABLE base.cm__orders
      DROP CONSTRAINT IF EXISTS cm_order_total_check,
      ADD CONSTRAINT cm_order_total_check CHECK (
        total_minor = base.cm_ledger_total_minor(
          subtotal_minor, discount_minor, shipping_minor, tax_minor,
          duty_minor, import_tax_minor, customs_fee_minor, tip_minor)
      ) NOT VALID;
  END IF;
END
$ck$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_order_total_check;

-- The ledger represents the tip as one untaxed order-level sale.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint
    WHERE conrelid = 'base.cm__order_money_entries'::regclass AND conname = 'cm_ome_tip_sale') THEN
    ALTER TABLE base.cm__order_money_entries ADD CONSTRAINT cm_ome_tip_sale CHECK (
      replay_key <> 'sale:tip' OR (kind = 'sale' AND target = 'order' AND tax_minor = 0 AND included_tax_minor = 0)
    ) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__order_money_entries VALIDATE CONSTRAINT cm_ome_tip_sale;

RESET lock_timeout;
