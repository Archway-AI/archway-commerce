-- 0004: money fixes from the second review of Milestone 1 (round 2). Applied once, after 0003; never edit it after it is applied.
-- Everything here is additive and nullable (or has a default), so it can be applied before the new code is deployed: the old code
-- neither reads nor writes these columns and keeps working. Deploy order: run this file, then deploy.
BEGIN;
DO $migration$
BEGIN
  IF to_regclass('base.cm__checkouts_close_requested_ix') IS NOT NULL THEN
    RETURN;
  END IF;

-- R2. A late payment must not leave a second Stripe session payable. The order that the payment makes does not release the cart's newer
-- open checkout (its Stripe session may be paid in another tab at that very moment); it marks it. The mark means: the cart is paid, so
-- end this checkout's Stripe session. The checkout stays open and keeps its stock and discount hold until Stripe confirms the session is
-- over (the checkout.session.expired event, or a successful expire call); releasing it then clears the open status, which takes the row
-- out of the index. Never cleared by hand.
ALTER TABLE base.cm__checkouts ADD COLUMN close_requested_at timestamptz;
CREATE INDEX cm__checkouts_close_requested_ix ON base.cm__checkouts (close_requested_at) WHERE status = 'open' AND close_requested_at IS NOT NULL;

-- R3. A refund is told to the shopper once per Stripe refund id, however its events arrive and in whatever order. The notice row carries the
-- id (payload.stripeRefundId); a second row with the same id is refused. Rows written before this file have no id and are left alone.
CREATE UNIQUE INDEX cm__outbox_refund_notice_ux ON base.cm__outbox (org_id, (payload ->> 'stripeRefundId')) WHERE topic = 'refunds/create' AND payload ? 'stripeRefundId';

-- R3. Refund events that arrive before their order are kept unprocessed, and the order applies them when it captures the money (not
-- only charge.refunded: a refund's own events too). The partial index serves that lookup by payment intent; same name, wider predicate.
DROP INDEX base.cm__provider_events_early_refund_ix;
CREATE INDEX cm__provider_events_early_refund_ix ON base.cm__provider_events ((payload #>> '{data,object,payment_intent}'))
  WHERE type IN ('charge.refunded', 'refund.updated', 'refund.failed', 'charge.refund.updated') AND processed_at IS NULL;

-- R4. A held order carries through. (a) The currency Stripe reported is kept on each payment transaction, beside the order's own: the two columns
-- differ exactly when a hold says "Stripe currency X differs". Rows written before this file have none (NULL: not recorded, not "the same"). The
-- immutability trigger is made again with the new column in its list.
ALTER TABLE base.cm__payment_transactions ADD COLUMN provider_currency char(3) CHECK (provider_currency ~ '^[A-Z]{3}$');
DROP TRIGGER cm__payment_transactions_immutable ON base.cm__payment_transactions;
CREATE TRIGGER cm__payment_transactions_immutable BEFORE UPDATE ON base.cm__payment_transactions
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('org_id','id','order_id','kind','status','amount_minor','currency','provider_currency','stripe_object_id','provider_event_id','created_at');

-- (b) How a hold ended, who ended it and why. 'released': the order is good, hold_reason is cleared and the confirmation email goes out.
-- 'refunded': the order is not kept; the money goes back through Stripe (its refund events record it), the order is cancelled and its stock freed,
-- and hold_reason stays, so no confirmation is ever sent. The resolver is whoever the admin caller says it is (the API has one shared token).
ALTER TABLE base.cm__orders
  ADD COLUMN hold_resolution text CHECK (hold_resolution IN ('released','refunded')),
  ADD COLUMN hold_resolved_by text,
  ADD COLUMN hold_resolution_note text,
  ADD COLUMN hold_resolved_at timestamptz,
  ADD CONSTRAINT cm__orders_hold_resolution_complete CHECK ((hold_resolution IS NULL) = (hold_resolved_at IS NULL) AND (hold_resolution IS NULL) = (hold_resolved_by IS NULL) AND (hold_resolution IS NULL) = (hold_resolution_note IS NULL));

-- (c) Orders written before the hold existed or before it covered every mismatch: a payment that differs from the order total, or in another
-- currency, must be held. The reason is the one the order already carries.
UPDATE base.cm__orders
SET hold_reason = coalesce(attention_reason, format('Stripe charged %s but the Archway total is %s (minor units)', stripe_amount_total_minor, total_minor))
WHERE hold_reason IS NULL AND hold_resolution IS NULL
  AND (stripe_amount_total_minor <> total_minor OR attention_reason LIKE '%Stripe currency % differs from checkout currency%');
END
$migration$;
COMMIT;
