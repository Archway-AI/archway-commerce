-- 0025: when an app's webhook subscription started failing. Applied after 0024.
-- Additive: code that does not know the column neither reads nor writes it. Deploy order: run this file, then deploy.
--
--   * cm__webhook_subscriptions.failing_since: set at the first failed delivery after a success (or after the subscription was made), cleared by the
--     next successful one. A delivery that runs out of retries at least four hours after this time ends the subscription, as Shopify's does when
--     deliveries keep failing.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_attribute
             WHERE attrelid = 'base.cm__webhook_subscriptions'::regclass AND attname = 'failing_since' AND NOT attisdropped) THEN
    RETURN;
  END IF;

ALTER TABLE base.cm__webhook_subscriptions ADD COLUMN failing_since timestamptz;

-- The limit of tries went from 8 to 9 (the first try and 8 retries). A delivery that had used up the old 8 stays used up.
UPDATE base.cm__webhook_deliveries SET attempts = 9 WHERE delivered_at IS NULL AND attempts = 8;
END
$migration$;

COMMIT;
