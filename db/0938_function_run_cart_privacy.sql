-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';

-- A cart can have a run per enabled Function per read. Only look through
-- diagnostics that still need scrubbing, even for shops with many carts.
DO $repair$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('base.cm__function_runs_cart_payload_ix')
      AND NOT (indisvalid AND indisready)) THEN
    ALTER INDEX base.cm__function_runs_cart_payload_ix RENAME TO cm__function_runs_cart_payload_ix_invalid;
  END IF;
END
$repair$;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__function_runs_cart_payload_ix_invalid;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__function_runs_cart_payload_ix
  ON base.cm__function_runs (org_id, cart_id)
  WHERE cart_id IS NOT NULL AND (input_json IS NOT NULL OR output_json IS NOT NULL OR logs <> '' OR error_message IS NOT NULL);

-- Erasure can locate a cart by its present buyer or an order. Scrub the
-- previous buyer's payloads while the cart lock still protects that link.
CREATE OR REPLACE FUNCTION base.cm_scrub_cart_function_runs() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  UPDATE base.cm__function_runs
  SET input_json = NULL, output_json = NULL, logs = '', error_message = NULL
  WHERE org_id = OLD.org_id AND cart_id = OLD.id
    AND (input_json IS NOT NULL OR output_json IS NOT NULL OR logs <> '' OR error_message IS NOT NULL);
  RETURN NEW;
END
$fn$;

CREATE OR REPLACE TRIGGER cm__carts_scrub_buyer_runs
  AFTER UPDATE OF buyer_email, buyer_phone, verified_customer_id, email_holder_id ON base.cm__carts
  FOR EACH ROW WHEN (
    (OLD.buyer_email IS NOT NULL AND lower(btrim(OLD.buyer_email)) IS DISTINCT FROM lower(btrim(NEW.buyer_email))) OR
    (OLD.buyer_phone IS NOT NULL AND OLD.buyer_phone IS DISTINCT FROM NEW.buyer_phone) OR
    (OLD.verified_customer_id IS NOT NULL AND OLD.verified_customer_id IS DISTINCT FROM NEW.verified_customer_id) OR
    (OLD.email_holder_id IS NOT NULL AND OLD.email_holder_id IS DISTINCT FROM NEW.email_holder_id)
  ) EXECUTE FUNCTION base.cm_scrub_cart_function_runs();

RESET lock_timeout;
