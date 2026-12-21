-- 0014: the thank-you page shows the card an order was paid with (brand and last four), read from the stored `charge.succeeded` event of the order's
-- payment intent. The event is kept whether it arrives before or after its order, so the page reads it at render time and no column is added.
-- This index serves that lookup by payment intent, as cm__provider_events_early_refund_ix does for refund events. Additive: deploy order is
-- run this file, then deploy; code that does not read charges is unaffected.
BEGIN;
CREATE INDEX IF NOT EXISTS cm__provider_events_charge_ix ON base.cm__provider_events (org_id, (payload #>> '{data,object,payment_intent}'))
  WHERE type = 'charge.succeeded';
COMMIT;
