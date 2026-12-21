-- 0736: a billing attempt keeps the card's decline code, and may be challenged (CORE-SUB-4).
-- decline_code: Stripe's decline code from the payment intent's last_payment_error (insufficient_funds), beside error_code (card_declined) and
-- error_message, which already hold that error's code and message. Null on a success, on a challenged attempt, and when Stripe gave none.
-- status 'challenged': Stripe's invoice.payment_action_required, a renewal whose payment needs the customer to authenticate (3-D Secure). It has no
-- order, like a failure.
-- Additive: a nullable column, and a CHECK that allows one more value (every existing row passes it). Code deployed before it never writes either.
-- Deploy order: run this file, then deploy. Replay-safe.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__subscription_billing_attempts ADD COLUMN IF NOT EXISTS decline_code text;
ALTER TABLE base.cm__subscription_billing_attempts DROP CONSTRAINT IF EXISTS cm__subscription_billing_attempts_status_check;
ALTER TABLE base.cm__subscription_billing_attempts ADD CONSTRAINT cm__subscription_billing_attempts_status_check CHECK (status IN ('success','failure','challenged'));
COMMIT;
