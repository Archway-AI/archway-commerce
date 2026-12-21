-- 0170 (placeholder number, lane OPS): the failed payment attempts of a checkout. Applied once; never edit it after it is applied.
-- Additive: code that does not know the table neither reads nor writes it. Deploy order: run this file, then deploy.
--
-- One row per Stripe `payment_intent.payment_failed` event of a checkout this shop owns (a declined card, a failed bank debit). The checkout stays
-- open after one, since the shopper retries on the same session; the row is the history a person reads to see why a cart did not convert.
-- event_id is the Stripe event id, so a redelivery or a replay records the attempt once. order_id is set when the checkout already has an order
-- (a delayed payment method that fails after the session completed).
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__payment_attempts (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  checkout_id uuid NOT NULL,
  order_id uuid,
  event_id text NOT NULL,
  stripe_payment_intent_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('failed')),
  error_code text,
  decline_code text,
  error_message text,
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  terminal boolean NOT NULL DEFAULT false,
  attempted_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, event_id),
  FOREIGN KEY (org_id, checkout_id) REFERENCES base.cm__checkouts (org_id, id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__payment_attempts_checkout_ix ON base.cm__payment_attempts (org_id, checkout_id, attempted_at DESC);

COMMIT;
