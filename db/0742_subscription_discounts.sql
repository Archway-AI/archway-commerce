-- 0742: a shop discount code on a subscription contract (CORE-SUB-2 item 3: subscriptionDraftDiscountCodeApply, subscriptionDraftDiscountRemove).
-- cm__discount_codes.recurring_cycle_limit: Shopify's recurringCycleLimit, the billing cycles a code discounts on a subscription (0: every cycle).
--   Null: not set. Such a code is refused on a contract (Shopify's documentation names no default).
-- cm__subscription_discounts: a code applied to a contract. A draft applies it ('pending', draft_id is that draft); the draft's commit makes it
--   'active' on the contract; a later draft's commit takes it off ('removed'). terms: what the code was when it was applied (the pricing engine's
--   discount, as it stays for the contract whatever later happens to the code). amount_minor and allocations: what it takes off a cycle of the
--   contract's lines, and off each line, as the pricing engine worked it out at the commit; Stripe's coupon is that amount. usage_count: the paid cycles
--   it discounted. spent_at: it reached recurring_cycle_limit. stripe_detached_at: the Stripe subscription no longer carries its coupon.
-- cm__subscription_drafts.removed_discount_ids: the contract discounts a draft takes off at its commit.
-- Additive: one nullable column, one column with a default, a new table; code deployed before it reads and writes as before.
-- Deploy order: run this file, then deploy. Replay-safe.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__discount_codes ADD COLUMN IF NOT EXISTS recurring_cycle_limit integer CHECK (recurring_cycle_limit >= 0);
ALTER TABLE base.cm__subscription_drafts ADD COLUMN IF NOT EXISTS removed_discount_ids uuid[] NOT NULL DEFAULT '{}';
CREATE TABLE IF NOT EXISTS base.cm__subscription_discounts (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  contract_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  discount_code_id uuid NOT NULL,
  code text NOT NULL,
  terms jsonb NOT NULL,
  recurring_cycle_limit integer NOT NULL CHECK (recurring_cycle_limit >= 0),
  usage_count integer NOT NULL DEFAULT 0 CHECK (usage_count >= 0),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  allocations jsonb NOT NULL,
  stripe_coupon_id text,
  status text NOT NULL CHECK (status IN ('pending','active','removed')),
  spent_at timestamptz,
  stripe_detached_at timestamptz,
  committed_at timestamptz,
  removed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, contract_id) REFERENCES base.cm__subscription_contracts (org_id, id),
  FOREIGN KEY (org_id, draft_id) REFERENCES base.cm__subscription_drafts (org_id, id),
  FOREIGN KEY (org_id, discount_code_id) REFERENCES base.cm__discount_codes (org_id, id),
  CHECK ((status = 'pending') = (committed_at IS NULL)),
  CHECK ((status = 'removed') = (removed_at IS NOT NULL)),
  CHECK (status <> 'active' OR stripe_coupon_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS cm__subscription_discounts_contract_ix ON base.cm__subscription_discounts (org_id, contract_id);
-- One discount on a contract at a time: Stripe carries it as the subscription's one coupon.
CREATE UNIQUE INDEX IF NOT EXISTS cm__subscription_discounts_one_active ON base.cm__subscription_discounts (org_id, contract_id) WHERE status = 'active';
COMMIT;
