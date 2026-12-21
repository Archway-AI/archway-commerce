-- Money fixes from the 2026-12-05 review of Milestone 1 (lane F1). Applied once, after 0001; never edit it after it is applied.
BEGIN;

-- An order whose payment does not match what Archway asked for (a different amount or currency, or no payment for a non-zero total)
-- keeps the money Stripe really took, and is held: no confirmation email goes out until a person clears hold_reason.
-- attention_reason says what is wrong; hold_reason is the part that blocks the email, so a stock note alone does not.
ALTER TABLE base.cm__orders ADD COLUMN IF NOT EXISTS hold_reason text;

-- Every new paid order looks for refund events kept until its payment was captured (applyEarlyRefunds), while holding the shop row's
-- lock, by payment intent inside the stored JSON. The table gains a row per Stripe event, so without an index each order scans them
-- all. Only unprocessed charge.refunded events can be waiting, and there are few of them, so the index is partial.
CREATE INDEX IF NOT EXISTS cm__provider_events_early_refund_ix ON base.cm__provider_events ((payload #>> '{data,object,payment_intent}'))
  WHERE type = 'charge.refunded' AND processed_at IS NULL;

COMMIT;
