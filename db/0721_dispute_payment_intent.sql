-- 0721 (MQ7F11, S4): a dispute names the payment intent it is on, so a refund does not ask Stripe for money a dispute has taken or holds.
-- cm__disputes.payment_intent is the Stripe payment intent of the disputed payment: the order's own, or one an order edit's payment link was paid with.
-- Additive and nullable. Disputes seen before this file have none; the order's own payment intent is filled in where the dispute's charge is the
-- order's charge, the rest stay null (a charge of an edit's payment is not stored, so no earlier dispute can be tied to it).
-- Replay-safe: the column is added once, and the backfill only sets a null.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__disputes ADD COLUMN IF NOT EXISTS payment_intent text;

UPDATE base.cm__disputes d SET payment_intent = o.stripe_payment_intent_id
  FROM base.cm__orders o
  WHERE d.payment_intent IS NULL AND d.stripe_charge_id IS NOT NULL
    AND o.org_id = d.org_id AND o.id = d.order_id AND o.stripe_charge_id = d.stripe_charge_id AND o.stripe_payment_intent_id IS NOT NULL;

COMMIT;
