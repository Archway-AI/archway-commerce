-- 0735: a customer's saved cards (CORE-SUB-1 phase 1b), Shopify's CustomerPaymentMethod with a CustomerCreditCard instrument. One row per Stripe
-- payment method of a card type that Stripe attached to the Stripe customer of one of the shop's subscription contracts. It is written only by
-- Stripe's payment_method.attached, .updated and .detached events (src/subscriptions/payment-methods.ts); the Admin GraphQL API reads it, and
-- each change queues customer_payment_methods/create, /update or /revoke.
-- It keeps what a receipt shows: the brand, the last four digits, the expiry and the name on the card. Never the full number (Stripe never sends
-- it), never Stripe's fingerprint, never a secret. stripe_customer_id names the contracts the card pays for (cm__subscription_contracts.stripe_customer_id).
-- revoked_at: Stripe detached the card. revoked_reason is Shopify's CustomerPaymentMethodRevocationReason.
-- Additive: a new table, written and read only by code deployed after it. Deploy order: run this file, then deploy. Replay-safe.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS base.cm__customer_payment_methods (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  customer_id uuid NOT NULL,
  stripe_payment_method_id text NOT NULL,
  stripe_customer_id text NOT NULL,
  brand text NOT NULL,
  last4 text NOT NULL CHECK (length(last4) = 4),
  exp_month integer NOT NULL CHECK (exp_month BETWEEN 1 AND 12),
  exp_year integer NOT NULL CHECK (exp_year BETWEEN 1900 AND 9999),
  cardholder_name text,
  revoked_at timestamptz,
  revoked_reason text CHECK (revoked_reason IN ('MANUALLY_REVOKED')),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, stripe_payment_method_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES base.cm__customers (org_id, id),
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);
CREATE INDEX IF NOT EXISTS cm__customer_payment_methods_customer_ix ON base.cm__customer_payment_methods (org_id, customer_id, created_at);
COMMIT;
