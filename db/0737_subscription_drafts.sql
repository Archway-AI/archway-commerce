-- 0737: a subscription contract's draft (CORE-SUB-1 phase 2), Shopify's SubscriptionDraft. subscriptionContractUpdate opens one with a copy of the
-- contract's note, delivery price and lines; the draft mutations change only this row; subscriptionDraftCommit writes it to the contract (and Stripe)
-- and marks it committed. A draft changes nothing about the contract until then.
-- base_version: the contract's version when the draft was opened. A commit after the contract moved on is refused (STALE_CONTRACT).
-- lines: the contract's lines (cm__subscription_contracts.lines), each with a lineId that stays the same across edits and after the commit.
-- removed_lines: the lines a draft removed, so a second removal of one is told apart from an unknown line.
-- Additive: a new table, written and read only by code deployed after it. Deploy order: run this file, then deploy. Replay-safe.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS base.cm__subscription_drafts (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  contract_id uuid NOT NULL,
  base_version integer NOT NULL,
  status text NOT NULL CHECK (status IN ('open','committed')),
  note text,
  delivery_price_minor bigint NOT NULL CHECK (delivery_price_minor >= 0),
  lines jsonb NOT NULL,
  removed_lines jsonb NOT NULL DEFAULT '[]',
  committed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, contract_id) REFERENCES base.cm__subscription_contracts (org_id, id),
  CHECK ((status = 'committed') = (committed_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS cm__subscription_drafts_contract_ix ON base.cm__subscription_drafts (org_id, contract_id);
COMMIT;
