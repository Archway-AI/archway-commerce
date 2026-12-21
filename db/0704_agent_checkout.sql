-- 0704 (0290 on lane FD2): agent checkout (lane D1: UCP Checkout MCP, ACP Checkout API, delegated payment, and order provenance).
-- Additive: code that does not know these columns or tables neither reads nor writes them.
-- Every table carries org_id and every foreign key ties org_id to org_id (docs/multi-shop.md).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__checkouts
  ADD COLUMN IF NOT EXISTS agent_source text CHECK (agent_source IS NULL OR agent_source IN ('ucp', 'acp')),
  ADD COLUMN IF NOT EXISTS agent_profile_url text;

ALTER TABLE base.cm__orders
  ADD COLUMN IF NOT EXISTS agent_source text CHECK (agent_source IS NULL OR agent_source IN ('ucp', 'acp')),
  ADD COLUMN IF NOT EXISTS agent_profile_url text;

CREATE TABLE IF NOT EXISTS base.cm__agent_checkouts (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  cart_id uuid NOT NULL,
  protocol text NOT NULL CHECK (protocol IN ('ucp', 'acp')),
  key_sha256 text NOT NULL CHECK (key_sha256 ~ '^[0-9a-f]{64}$'),
  agent_profile_url text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'canceled')),
  buyer_first_name text,
  buyer_last_name text,
  buyer_phone text,
  selected_shipping_option_id text,
  fulfillment_destination_id text,
  consent jsonb NOT NULL DEFAULT '{}'::jsonb,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  canceled_snapshot jsonb,
  order_id uuid,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id),
  FOREIGN KEY (org_id, cart_id) REFERENCES base.cm__carts (org_id, id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id)
);

CREATE INDEX IF NOT EXISTS cm__agent_checkouts_cart_ix ON base.cm__agent_checkouts (org_id, cart_id);
CREATE INDEX IF NOT EXISTS cm__agent_checkouts_order_ix ON base.cm__agent_checkouts (org_id, order_id) WHERE order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS base.cm__agent_idempotency (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  scope text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'in_flight' CHECK (status IN ('in_flight', 'done')),
  http_status integer,
  response_body jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, scope, idempotency_key),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

-- Test-mode delegated payment vault tokens (ACP delegate_payment stub adapter).
-- Never stores raw PAN or CVC; holds only the allowance and test outcome.
CREATE TABLE IF NOT EXISTS base.cm__delegated_payment_tokens (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id text NOT NULL,
  checkout_session_id text NOT NULL,
  merchant_id text NOT NULL,
  max_amount_minor bigint NOT NULL CHECK (max_amount_minor >= 0),
  currency char(3) NOT NULL,
  outcome text NOT NULL DEFAULT 'succeed' CHECK (outcome IN ('succeed', 'decline')),
  card_brand text,
  card_last4 text,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

COMMIT;
