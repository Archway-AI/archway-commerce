-- A governed refund commits its gift card credits and a pending Stripe refund (cm__refunds, id = the governance request id) in one transaction
-- BEFORE it calls Stripe. This row marks that commit and keeps the answer the request gives, so a re-run of the same request (Stripe timed out, or
-- the report back to governance died) resumes where it stopped and returns the same result instead of failing on its own ledger rows.
BEGIN;
CREATE TABLE IF NOT EXISTS base.cm__refund_plans (
  org_id uuid NOT NULL REFERENCES base.orgs(id),
  request_id uuid NOT NULL,
  order_id uuid NOT NULL,
  /** Gift card credits made by this request (replacement cards included), in minor units. */
  committed_minor bigint NOT NULL CHECK (committed_minor >= 0),
  /** The Stripe share, in minor units. Zero when the cards took it all. */
  stripe_minor bigint NOT NULL CHECK (stripe_minor >= 0),
  /** The ExecResult body the request answers with, without anything shown once. */
  result jsonb NOT NULL,
  /** A replacement gift card this request made (its original card could not take money back). Its code is made when the request ends, not when the
      card is: a run that stops in between (Stripe timed out) never showed one, so the run that finishes the request makes it and shows it once. */
  replacement_gift_card_id uuid,
  code_shown boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, request_id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders(org_id, id)
);
COMMIT;
