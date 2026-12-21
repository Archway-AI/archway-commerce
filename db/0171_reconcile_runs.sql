-- 0171 (placeholder number, lane OPS): the daily Stripe reconcile's record. Applied once, after 0170; never edit it after it is applied.
-- Additive: code that does not know the table neither reads nor writes it. Deploy order: run this file, then deploy.
--
-- One row per shop per run of /internal/cron/reconcile-stripe. `difference_count` is what the health route reports (reconcileDifferences, from each
-- shop's latest run) so a poller alerts on any difference; `differences` keeps the first lines of what differed (an order number, a Stripe id,
-- the amounts: no customer data), for the person who answers the alert.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__reconcile_runs (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  ran_at timestamptz NOT NULL DEFAULT now(),
  since_at timestamptz NOT NULL,
  until_at timestamptz NOT NULL,
  environment text NOT NULL,
  sessions integer NOT NULL CHECK (sessions >= 0),
  charges integer NOT NULL CHECK (charges >= 0),
  orders integer NOT NULL CHECK (orders >= 0),
  difference_count integer NOT NULL CHECK (difference_count >= 0),
  differences jsonb NOT NULL DEFAULT '[]',
  PRIMARY KEY (org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__reconcile_runs_latest_ix ON base.cm__reconcile_runs (org_id, ran_at DESC);

COMMIT;
