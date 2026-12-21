-- 0743: a billing cycle of a subscription contract claimed by subscriptionBillingAttemptCreate (CORE-SUB-2 item 4).
-- One row per (org, contract, cycle index): the first call for a cycle claims it, and every later call for that cycle, with any idempotency key,
-- is answered with this row and asks Stripe for nothing. An invoice is claimed at most once (the second unique key).
-- stripe_invoice_id: the open Stripe invoice of the cycle that the claim pays once (POST /v1/invoices/:id/pay), or, for a cycle Stripe has not invoiced
--   yet, the invoice that Stripe's own schedule makes for it, linked when its event arrives. Null until then.
-- idempotency_key and origin_time: the first caller's, as Shopify shows them. pay_error_*: a decline Stripe answered the pay call with.
-- Additive: a new table, written and read only by code deployed after it. Deploy order: run this file, then deploy. Replay-safe.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS base.cm__subscription_cycle_charges (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  contract_id uuid NOT NULL,
  cycle_index integer NOT NULL CHECK (cycle_index >= 0),
  idempotency_key text NOT NULL CHECK (idempotency_key <> ''),
  origin_time timestamptz,
  stripe_invoice_id text,
  pay_error_code text,
  pay_decline_code text,
  pay_error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, contract_id) REFERENCES base.cm__subscription_contracts (org_id, id),
  UNIQUE (org_id, contract_id, cycle_index),
  UNIQUE (org_id, contract_id, stripe_invoice_id)
);
COMMIT;
