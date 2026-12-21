-- 0031: Stripe disputes (lane EDGEFIX, CHK-24). Applied once, after 0030; never edit it after it is applied. (Lane EDGEFIX named it 0100.) Additive: code that does not know the table
-- neither reads nor writes it.
--
--   * cm__disputes: one row per Stripe dispute of an order's payment: the amount at stake, Stripe's reason and status, the evidence deadline and, once it
--     is closed, the outcome (won, lost or closed). A lost dispute also writes a `dispute` row in cm__payment_transactions for the money taken back.
BEGIN;

CREATE TABLE IF NOT EXISTS base.cm__disputes (
  org_id uuid NOT NULL REFERENCES base.orgs(id),
  id uuid NOT NULL,
  order_id uuid NOT NULL,
  stripe_dispute_id text NOT NULL,
  stripe_charge_id text,
  /** `chargeback`, or `inquiry` for a Stripe warning (a retrieval request that has not become a chargeback). */
  kind text NOT NULL CHECK (kind IN ('chargeback', 'inquiry')),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  currency char(3) NOT NULL,
  reason text NOT NULL,
  /** Stripe's own status: needs_response, under_review, won, lost, warning_needs_response, warning_under_review, warning_closed, prevented. */
  status text NOT NULL,
  /** Set when the dispute closes: won (the money stays), lost (the money was taken back) or closed (an inquiry ended). */
  outcome text CHECK (outcome IN ('won', 'lost', 'closed')),
  evidence_due_by timestamptz,
  opened_at timestamptz NOT NULL,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, stripe_dispute_id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders(org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__disputes_order_ix ON base.cm__disputes (org_id, order_id);

COMMIT;
