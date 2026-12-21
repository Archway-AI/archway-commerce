-- 0540 (lane RECON1): the daily Stripe reconcile keeps one finding per difference, and a run can be resumed.
-- Additive: code that does not know the new columns and table neither reads nor writes them. Run this file, then deploy. Replay-safe.
--
-- cm__reconcile_runs (db/0171) holds one row per run. Until now a row was written once, when the run ended. A run now starts as `running`, walks the
-- orders and Stripe's lists a page at a time, and keeps where it stopped in `cursor`, so a shop with many orders finishes over several calls.
-- `leased_until` stops two calls from walking the same run at once. Rows that exist today were finished runs: they become `complete`.
--
-- cm__reconcile_findings holds one row per difference between what Stripe holds and what Commerce recorded for an order. A row is never deleted
-- and nothing but this table's own columns changes: the figures are what each side said, `last_seen_at` moves forward each run that still sees the
-- difference, and `resolved_at` is set by the first later run that finds the two sides equal. A difference that comes back after it was resolved is a
-- new row (the open `identity` is unique, the resolved ones are history). The row holds a kind, an order, a Stripe object id and two figures. It holds no
-- customer data, so an agent key without customer_pii may read it.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__reconcile_runs
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'complete',
  ADD COLUMN IF NOT EXISTS finished_at timestamptz,
  ADD COLUMN IF NOT EXISTS cursor jsonb,
  ADD COLUMN IF NOT EXISTS leased_until timestamptz,
  ADD COLUMN IF NOT EXISTS started_by text NOT NULL DEFAULT 'cron';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cm__reconcile_runs_status_ck') THEN
    ALTER TABLE base.cm__reconcile_runs ADD CONSTRAINT cm__reconcile_runs_status_ck CHECK (status IN ('running', 'complete', 'failed'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cm__reconcile_runs_started_by_ck') THEN
    ALTER TABLE base.cm__reconcile_runs ADD CONSTRAINT cm__reconcile_runs_started_by_ck CHECK (started_by IN ('cron', 'owner'));
  END IF;
END $$;

-- Rows from before this file ended when they were written.
UPDATE base.cm__reconcile_runs SET finished_at = ran_at WHERE finished_at IS NULL AND status = 'complete';

-- One run per shop is walked at a time.
CREATE UNIQUE INDEX IF NOT EXISTS cm__reconcile_runs_running_ux ON base.cm__reconcile_runs (org_id) WHERE status = 'running';

CREATE TABLE IF NOT EXISTS base.cm__reconcile_findings (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  -- kind | order id | Stripe object id. Unique among the open findings of a shop, so the same difference seen twice is one row.
  identity text NOT NULL,
  kind text NOT NULL,
  order_id uuid,
  -- The Stripe object the difference is about (a charge, refund, session, dispute or tax transaction id); empty when it names none.
  subject_ref text NOT NULL DEFAULT '',
  commerce_minor bigint,
  stripe_minor bigint,
  commerce_status text,
  stripe_status text,
  currency char(3),
  first_seen_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  resolved_at timestamptz,
  first_run_id uuid NOT NULL,
  last_run_id uuid NOT NULL,
  -- An owner closed the finding by hand ("dismissed"): when, who and why. A dismissed finding is also resolved (resolved_at is the same instant), so
  -- every read of "open" leaves it out, and a difference that is seen again after it is a new row.
  dismissed_at timestamptz,
  dismissed_by_id text,
  dismissed_by_name text,
  dismissed_reason text,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id),
  CONSTRAINT cm__reconcile_findings_kind_ck CHECK (kind IN (
    'payment_without_order', 'order_without_stripe_payment', 'order_amount_differs', 'order_total_differs', 'captured_differs', 'currency_differs',
    'refund_not_in_commerce', 'refund_not_at_stripe', 'refund_status_differs', 'refund_amount_differs', 'refunded_total_differs',
    'dispute_not_in_commerce', 'dispute_not_at_stripe', 'dispute_differs', 'dispute_loss_unbooked',
    'tax_differs', 'tax_sale_missing_at_stripe', 'tax_sale_not_recorded', 'tax_reversal_missing_at_stripe', 'tax_reversal_differs', 'tax_reversal_not_booked')),
  CONSTRAINT cm__reconcile_findings_status_ck CHECK (
    (commerce_status IS NULL OR commerce_status ~ '^[a-z_A-Z ]{1,40}$') AND (stripe_status IS NULL OR stripe_status ~ '^[a-z_A-Z ]{1,40}$')),
  CONSTRAINT cm__reconcile_findings_ref_ck CHECK (subject_ref ~ '^[A-Za-z0-9_:.-]{0,255}$'),
  CONSTRAINT cm__reconcile_findings_identity_ck CHECK (identity ~ '^[A-Za-z0-9_:.|-]+$' AND char_length(identity) <= 400),
  CONSTRAINT cm__reconcile_findings_seen_ck CHECK (last_seen_at >= first_seen_at AND (resolved_at IS NULL OR resolved_at >= first_seen_at)),
  CONSTRAINT cm__reconcile_findings_dismissed_ck CHECK (
    (dismissed_at IS NULL AND dismissed_by_id IS NULL AND dismissed_by_name IS NULL AND dismissed_reason IS NULL)
    OR (dismissed_at IS NOT NULL AND resolved_at IS NOT NULL AND dismissed_by_id IS NOT NULL AND dismissed_reason IS NOT NULL AND char_length(dismissed_reason) BETWEEN 1 AND 500))
);

CREATE UNIQUE INDEX IF NOT EXISTS cm__reconcile_findings_open_ux ON base.cm__reconcile_findings (org_id, identity) WHERE resolved_at IS NULL;
-- The list reads open findings first, newest id first; an order's findings are read when it is rechecked.
CREATE INDEX IF NOT EXISTS cm__reconcile_findings_list_ix ON base.cm__reconcile_findings (org_id, id DESC);
CREATE INDEX IF NOT EXISTS cm__reconcile_findings_open_order_ix ON base.cm__reconcile_findings (org_id, order_id) WHERE resolved_at IS NULL AND order_id IS NOT NULL;

-- A finding is a record of what was seen: it is never deleted.
CREATE OR REPLACE FUNCTION base.cm__reconcile_findings_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'cm__reconcile_findings rows are never deleted' USING ERRCODE = 'restrict_violation';
END $$;
DROP TRIGGER IF EXISTS cm__reconcile_findings_no_delete ON base.cm__reconcile_findings;
CREATE TRIGGER cm__reconcile_findings_no_delete BEFORE DELETE ON base.cm__reconcile_findings FOR EACH ROW EXECUTE FUNCTION base.cm__reconcile_findings_keep();

-- The index the run reads orders by (placed or changed in its window) is db/0541, built concurrently: an index built here would hold a SHARE lock on cm__orders
-- until this transaction commits, and every order insert and update (checkout webhooks, refunds) would wait for it.

COMMIT;
