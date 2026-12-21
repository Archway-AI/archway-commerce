-- 0289: which Stripe payment intent a refund was made against (lane FORD, PRE5 ORD 4). Applied once; never edit it after it is applied. Additive.
--
-- An order has its own payment intent (cm__orders.stripe_payment_intent_id). What an order edit collected by payment link was paid with a payment
-- intent of its own, and a refund returns money to the payment that holds it, so a refund can now be several rows (one per payment intent).
-- NULL means the order's own payment intent, which is every row written before this file.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__refunds ADD COLUMN IF NOT EXISTS payment_intent text;
CREATE INDEX IF NOT EXISTS cm__refunds_order_pi_ix ON base.cm__refunds (org_id, order_id, payment_intent);

COMMIT;
