-- 0091: customer fields and verified tax-exempt checkouts (lane GAP). Applied once, after 0090; never edit it after it is applied.
-- cm__carts.verified_session_id and cm__carts.verified_customer_id were already added by 0030_cart_verified_customer.sql.
BEGIN;
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'base.cm__checkouts'::regclass AND attname = 'tax_exempt_customer_id' AND NOT attisdropped) THEN
    RETURN;
  END IF;

ALTER TABLE base.cm__customers
  ADD COLUMN tags text[] NOT NULL DEFAULT '{}',
  ADD COLUMN note text,
  ADD COLUMN tax_exempt boolean NOT NULL DEFAULT false;

ALTER TABLE base.cm__checkouts
  ADD COLUMN tax_exempt_customer_id uuid,
  ADD FOREIGN KEY (org_id, tax_exempt_customer_id) REFERENCES base.cm__customers (org_id, id);
END
$migration$;
COMMIT;
