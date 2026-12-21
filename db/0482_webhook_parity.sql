-- 0482 (lane WHK; the branch named it 0470, MQ7A renumbered it): Shopify webhook parity. Applied once, after 0481; never edit it after it is applied. Additive: code that does not know these columns
-- neither reads nor writes them. Deploy order: run this file, then deploy.
--
--   * cm__webhook_subscriptions.filter   Shopify's `filter` (search syntax over the payload); a delivery whose payload does not match is not sent.
--   * cm__webhook_subscriptions.name     Shopify's `name`, sent as X-Shopify-Name.
--   * cm__webhook_deliveries.body        the exact bytes of the first try, so every retry sends the same body under the same signature.
--   * cm__webhook_deliveries.response_code / last_attempt_at   what the receiver answered on the last try, and when that try ended.
--   * cm__webhook_deliveries.suppressed_at   the filter said no: the delivery is never tried (the log shows it as filtered).
--   * cm__apps.compliance_urls   the three addresses of Shopify's mandatory compliance webhooks, as {"customers/data_request": url, ...}.
--   * cm__webhook_subscriptions: one subscription per (topic, address) is now per owner. The shop's own (installation_id null) keep the old rule; an app
--     installation has its own, so an app is never refused, or told, because another app or the shop uses an address (Shopify counts per app).
--   * cm__webhook_deliveries_body_ix   finds stored bodies old enough to drop (30 days after the last try; the erasure of a customer drops theirs at once).
--   * cm__webhook_deliveries_tryable_ix   the claim scan reads only deliveries that can still be tried (not filtered, not out of tries).
--
-- The signing secret of a subscription that no app owns is now one per shop (Shopify has no per-subscription secret), where 0481 derived one per
-- subscription. A receiver that holds the old per-subscription secret fails verification after this file is deployed: read the shop's secret again
-- (Settings > Notifications > Webhooks, or GET /webhooks/signing-secret) and give it to the receiver. Subscriptions of an app are not affected: they
-- are signed with the app's client secret.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__webhook_subscriptions
  ADD COLUMN IF NOT EXISTS filter text CHECK (filter IS NULL OR length(filter) <= 1000),
  ADD COLUMN IF NOT EXISTS name text CHECK (name IS NULL OR length(name) <= 100);

ALTER TABLE base.cm__webhook_subscriptions DROP CONSTRAINT IF EXISTS cm__webhook_subscriptions_org_id_topic_callback_url_key;
CREATE UNIQUE INDEX IF NOT EXISTS cm__webhook_subscriptions_shop_address_ux ON base.cm__webhook_subscriptions (org_id, topic, callback_url) WHERE installation_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS cm__webhook_subscriptions_app_address_ux ON base.cm__webhook_subscriptions (org_id, installation_id, topic, callback_url) WHERE installation_id IS NOT NULL;

ALTER TABLE base.cm__webhook_deliveries
  ADD COLUMN IF NOT EXISTS body text,
  ADD COLUMN IF NOT EXISTS response_code integer,
  ADD COLUMN IF NOT EXISTS last_attempt_at timestamptz,
  ADD COLUMN IF NOT EXISTS suppressed_at timestamptz;

CREATE INDEX IF NOT EXISTS cm__webhook_deliveries_body_ix ON base.cm__webhook_deliveries (last_attempt_at) WHERE body IS NOT NULL;
-- MAX_ATTEMPTS (src/events/webhooks.ts) is 9: a row with 9 tries is out of tries and stays in the older due index until it is deleted.
CREATE INDEX IF NOT EXISTS cm__webhook_deliveries_tryable_ix ON base.cm__webhook_deliveries (next_attempt_at)
  WHERE delivered_at IS NULL AND suppressed_at IS NULL AND attempts < 9;

ALTER TABLE base.cm__apps
  ADD COLUMN IF NOT EXISTS compliance_urls jsonb NOT NULL DEFAULT '{}'::jsonb;

COMMIT;
