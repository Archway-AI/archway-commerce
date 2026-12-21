-- 0584: customer merge records (lane CUS, unit 6). Applied once, after 0583; never edit it after it is applied.
-- One row per merge (request_id names the governance request, which says who asked): the job Shopify calls customerMerge's `job`. The merged-away customer's row is deleted, so its id is kept here as plain
-- values, not as a foreign key. The merge runs inside one transaction, so a row means the merge is COMPLETED; a failed merge leaves no row.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS base.cm__customer_merges (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  request_id text NOT NULL,
  kept_customer_id uuid NOT NULL,
  removed_customer_id uuid NOT NULL,
  removed_legacy_id bigint NOT NULL,
  status text NOT NULL CHECK (status IN ('completed')),
  -- What moved: counts of orders, addresses, draft orders, subscriptions, consents, and the fields that were taken from the other customer.
  summary jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, request_id),
  FOREIGN KEY (org_id, kept_customer_id) REFERENCES base.cm__customers (org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__customer_merges_kept_ix ON base.cm__customer_merges (org_id, kept_customer_id, created_at);
COMMIT;
