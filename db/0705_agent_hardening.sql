-- 0705 (0320 on lane FD2): agent checkout hardening (lane FD1: fixes for the PRE7 pre-merge review of lane D1). Additive, org_id on every table.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- HIGH 2: the total, currency and cart contents the agent was last shown on an open checkout. Completion charges only what the agent saw.
-- The contents are a fingerprint, not carts.version: a hold or a release bumps the version without changing what is bought.
ALTER TABLE base.cm__agent_checkouts
  ADD COLUMN IF NOT EXISTS quoted_total_minor bigint,
  ADD COLUMN IF NOT EXISTS quoted_currency text,
  ADD COLUMN IF NOT EXISTS quoted_cart_fingerprint text;

-- HIGH 1: one durable payment attempt per direct (agent) checkout. The provider idempotency key is fixed when the row is written, so a lost
-- response, a retry or a restart replays the same charge. A checkout with an attempt that is not final keeps its stock (release refuses).
--   pending    written, the provider has not answered
--   unknown    the provider call failed or is still processing: the charge may exist
--   succeeded  the provider took the money; the order follows (the row is kept until it does)
--   settled    the order exists
--   declined | canceled | abandoned   final: nothing was or will be taken
CREATE TABLE IF NOT EXISTS base.cm__agent_payment_attempts (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  checkout_id uuid NOT NULL,
  provider_key text NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  currency text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'unknown', 'succeeded', 'settled', 'declined', 'canceled', 'abandoned')),
  provider_payment_id text,
  charge_id text,
  -- What settling the order needs when the agent does not come back (buyer and addresses). Cleared once the order exists, and by customer redaction.
  settlement_context jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, checkout_id),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id),
  FOREIGN KEY (org_id, checkout_id) REFERENCES base.cm__checkouts (org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__agent_payment_attempts_open_ix ON base.cm__agent_payment_attempts (updated_at) WHERE status IN ('pending', 'unknown', 'succeeded');

-- MEDIUM 2: a delegated token is reserved for the attempt that uses it and spent when the outcome is known, so a transient failure does not burn it.
ALTER TABLE base.cm__delegated_payment_tokens ADD COLUMN IF NOT EXISTS reserved_attempt_id uuid;

-- HIGH 9: replay rows say which agent checkout they answered, so customer redaction can remove them; expiry is swept independently of traffic.
ALTER TABLE base.cm__agent_idempotency ADD COLUMN IF NOT EXISTS checkout_id uuid;
CREATE INDEX IF NOT EXISTS cm__agent_idempotency_checkout_ix ON base.cm__agent_idempotency (org_id, checkout_id) WHERE checkout_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS cm__agent_idempotency_expiry_ix ON base.cm__agent_idempotency (expires_at);
CREATE INDEX IF NOT EXISTS cm__delegated_payment_tokens_session_ix ON base.cm__delegated_payment_tokens (org_id, checkout_session_id);

COMMIT;
