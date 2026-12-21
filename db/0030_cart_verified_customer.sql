-- 0030: verified signed-in customer session on a cart (H5F). Applied once, after 0029; never edit it after it is applied.
-- A cart grants customer-only discounts only when bound to a verified customer account session; guest emails never set these columns.
BEGIN;
DO $migration$
BEGIN
  IF to_regclass('base.cm__carts_verified_session_ix') IS NOT NULL THEN
    RETURN;
  END IF;

ALTER TABLE base.cm__carts
  ADD COLUMN verified_customer_id uuid,
  ADD COLUMN verified_session_id uuid,
  ADD CONSTRAINT cm__carts_verified_customer_fk FOREIGN KEY (org_id, verified_customer_id) REFERENCES base.cm__customers (org_id, id),
  ADD CONSTRAINT cm__carts_verified_pair CHECK ((verified_customer_id IS NULL) = (verified_session_id IS NULL));
CREATE INDEX cm__carts_verified_session_ix ON base.cm__carts (org_id, verified_session_id) WHERE verified_session_id IS NOT NULL;
END
$migration$;
COMMIT;
