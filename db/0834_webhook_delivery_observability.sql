-- migrate: no-transaction
-- WEBHOOK-DELIVERY-OBS1: two observability columns on webhook deliveries.
--   * first_response_category: the category of the first try that actually finished (an HTTP answer, a transport error, a failed render or a failed
--     pre-send step). Written once; later tries never change it, so a delivery that failed and then got through still shows why its first try failed.
--     A bounded, low-cardinality label: never a receiver body, header or address.
--   * acked_at: when the sender saw the receiver's 2xx, read after the HTTP call returns. delivered_at on rows from before this migration may hold the
--     batch's start time; rows with acked_at hold the true post-ack time.
-- Lock safety: ADD COLUMN with no default rewrites nothing. The CHECK is added NOT VALID (no scan) and validated separately under SHARE UPDATE EXCLUSIVE,
-- so deliveries go on being written while it scans; every existing row is null, so it passes.
SET lock_timeout = '5s';

ALTER TABLE base.cm__webhook_deliveries ADD COLUMN IF NOT EXISTS first_response_category text;
ALTER TABLE base.cm__webhook_deliveries ADD COLUMN IF NOT EXISTS acked_at timestamptz;

DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__webhook_deliveries'::regclass AND conname = 'cm__webhook_deliveries_first_response_category_check') THEN
    ALTER TABLE base.cm__webhook_deliveries ADD CONSTRAINT cm__webhook_deliveries_first_response_category_check CHECK (
      first_response_category IS NULL OR first_response_category IN (
        'http_2xx', 'http_3xx', 'http_410', 'http_429', 'http_4xx', 'http_5xx', 'http_other', 'timeout', 'network_error', 'render_failed', 'prepare_failed')) NOT VALID;
  END IF;
END
$do$;
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__webhook_deliveries'::regclass AND conname = 'cm__webhook_deliveries_first_response_category_check' AND NOT convalidated) THEN
    ALTER TABLE base.cm__webhook_deliveries VALIDATE CONSTRAINT cm__webhook_deliveries_first_response_category_check;
  END IF;
END
$do$;

RESET lock_timeout;
