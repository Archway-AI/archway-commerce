-- 0747: a billing attempt retried after it failed (gate finding B-P2-1 on PR #139; design: the lane's DESIGN-retry.md).
-- cm__subscription_cycle_charges is a cycle's claim and its attempt 0. pay_sent_at: when its pay call was started; pay_unanswered_at: when that call
--   ended with no answer, so the next call for the cycle sends the same pay again with the same Stripe key.
-- cm__subscription_cycle_charge_attempts: attempt n >= 1 of a claim, made by a call with a new idempotency key after the attempt before it was
--   declined or failed, while Stripe still holds the invoice open. Its Stripe key is bill-cycle-<claim id>-<n>. One per (claim, n) and per (claim, key).
-- Additive: two nullable columns and a new table; code deployed before it reads and writes as before.
-- Deploy order: run this file, then deploy. Replay-safe.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__subscription_cycle_charges ADD COLUMN IF NOT EXISTS pay_sent_at timestamptz;
ALTER TABLE base.cm__subscription_cycle_charges ADD COLUMN IF NOT EXISTS pay_unanswered_at timestamptz;
CREATE TABLE IF NOT EXISTS base.cm__subscription_cycle_charge_attempts (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  claim_id uuid NOT NULL,
  contract_id uuid NOT NULL,
  attempt_number integer NOT NULL CHECK (attempt_number >= 1),
  idempotency_key text NOT NULL CHECK (idempotency_key <> ''),
  origin_time timestamptz,
  pay_sent_at timestamptz,
  pay_unanswered_at timestamptz,
  pay_error_code text,
  pay_decline_code text,
  pay_error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, claim_id) REFERENCES base.cm__subscription_cycle_charges (org_id, id),
  FOREIGN KEY (org_id, contract_id) REFERENCES base.cm__subscription_contracts (org_id, id),
  UNIQUE (org_id, claim_id, attempt_number),
  UNIQUE (org_id, claim_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS cm__subscription_cycle_charge_attempts_contract_ix ON base.cm__subscription_cycle_charge_attempts (org_id, contract_id);
COMMIT;
