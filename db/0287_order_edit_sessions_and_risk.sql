-- 0287: staged order edits and order risk assessments (lane ORD, which named it 0220; MQ6 numbered it 0287). Applied after 0286. Additive.
--
--   * cm__order_edit_sessions: Shopify's CalculatedOrder. orderEditBegin opens one; every staged change is written to it; commit turns it into
--     one row of cm__order_edits (and into the order's lines, stock and balance), discard closes it. Nothing on the order changes before commit.
--   * cm__order_edits gains what commit records: the session, who is told, the signed balance it left and the payment link for an increase.
--   * cm__order_lines.edit_discount_minor: the discount an edit gave a line, for the quantity the line has now.
--   * cm__order_risk_assessments: Shopify's OrderRiskAssessment, append-only. cm__orders.risk_level holds the latest level for lists and filters.
--   * cm__shops.hold_high_risk_orders: the shop setting that puts an order with a HIGH assessment on hold.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $migration$
BEGIN
  IF to_regclass('base.cm__order_risk_assessments') IS NOT NULL THEN
    RETURN;
  END IF;

CREATE TABLE IF NOT EXISTS base.cm__order_edit_sessions (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  order_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','committed','discarded')),
  actor text NOT NULL,
  -- The order's version when the session began: a commit on a changed order is refused, as Shopify refuses a stale edit.
  base_version integer NOT NULL,
  -- [{id, orderLineId|null, kind: existing|variant|custom, variantId, productId, title, variantTitle, sku, unitPriceMinor, quantity, requiresShipping, restock}]
  lines jsonb NOT NULL DEFAULT '[]',
  -- [{id, lineId, description, kind: percent|fixed, basisPoints?, amountMinor?}]
  discounts jsonb NOT NULL DEFAULT '[]',
  committed_edit_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id)
);
-- One open session per order: two people editing at once would each commit against a base the other changed.
CREATE UNIQUE INDEX IF NOT EXISTS cm__order_edit_sessions_open_ux ON base.cm__order_edit_sessions (org_id, order_id) WHERE status = 'open';

ALTER TABLE base.cm__order_edits
  ADD COLUMN IF NOT EXISTS session_id uuid,
  ADD COLUMN IF NOT EXISTS notify_customer boolean NOT NULL DEFAULT false,
  -- What the edit left to settle, signed: positive, the customer owes it; negative, the shop may refund it; zero, nothing. Null on an edit made before this file.
  ADD COLUMN IF NOT EXISTS balance_minor bigint,
  ADD COLUMN IF NOT EXISTS payment_session_id text,
  ADD COLUMN IF NOT EXISTS payment_url text,
  ADD COLUMN IF NOT EXISTS paid_minor bigint NOT NULL DEFAULT 0 CHECK (paid_minor >= 0),
  ADD COLUMN IF NOT EXISTS paid_at timestamptz,
  ADD COLUMN IF NOT EXISTS paid_by text;

ALTER TABLE base.cm__order_lines ADD COLUMN IF NOT EXISTS edit_discount_minor bigint NOT NULL DEFAULT 0 CHECK (edit_discount_minor >= 0);

CREATE TABLE IF NOT EXISTS base.cm__order_risk_assessments (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  order_id uuid NOT NULL,
  risk_level text NOT NULL CHECK (risk_level IN ('LOW','MEDIUM','HIGH')),
  -- Shopify's provider and facts: [{description, sentiment: NEGATIVE|NEUTRAL|POSITIVE, signal}]. `signal` is ours: the name of the check.
  provider text NOT NULL DEFAULT 'archway',
  facts jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__order_risk_assessments_order_ix ON base.cm__order_risk_assessments (org_id, order_id, created_at DESC);
CREATE TRIGGER cm__order_risk_assessments_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON base.cm__order_risk_assessments
  FOR EACH STATEMENT EXECUTE FUNCTION base.cm__refuse_delete();

-- Order risk reads the charge Stripe reported (cm__provider_events keeps the `charge.succeeded` event whole): by payment intent, and by card fingerprint.
CREATE INDEX IF NOT EXISTS cm__provider_events_charge_pi_ix ON base.cm__provider_events (org_id, ((payload #>> '{data,object,payment_intent}'))) WHERE type = 'charge.succeeded';
CREATE INDEX IF NOT EXISTS cm__provider_events_charge_card_ix ON base.cm__provider_events (org_id, ((payload #>> '{data,object,payment_method_details,card,fingerprint}'))) WHERE type = 'charge.succeeded';

ALTER TABLE base.cm__orders ADD COLUMN IF NOT EXISTS risk_level text CHECK (risk_level IN ('LOW','MEDIUM','HIGH'));
ALTER TABLE base.cm__shops ADD COLUMN IF NOT EXISTS hold_high_risk_orders boolean NOT NULL DEFAULT true;

END
$migration$;
COMMIT;
