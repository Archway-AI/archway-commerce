-- migrate: no-transaction
-- migrate: deploy=expand
-- Replace cm__checkouts_cart_ix (org_id, cart_id) with cm__checkouts_cart_org_ix (cart_id, org_id):
-- Under cold-org MCV skew (a newly active org before autovacuum ANALYZE), PG18 estimated 1 row for
-- org_id = $1 on both cm__checkouts_pkey (org_id, id) and cm__checkouts_cart_ix (org_id, cart_id),
-- picking cm__checkouts_cart_ix for PK lookups (org_id = $1 AND id = $2) and driving an O(N^2)
-- Nested Loop in lockCheckoutCart (50-178 ms mean, up to 19.5 s / 8.65M buffer hits on a single call,
-- triggering 3,560 ms p95 PG18 lock waits at 500 VU) plus 61 s of cart_id PK lookups in close.ts.
-- Putting cart_id first preserves exact O(1) lookup for prior_cart_payment (org_id = $1 AND cart_id = $2)
-- while preventing PG18 from ever choosing the cart index for (org_id, id) PK queries.
SET lock_timeout = '10s';

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__checkouts_cart_org_ix
  ON base.cm__checkouts (cart_id, org_id);

DROP INDEX CONCURRENTLY IF EXISTS base.cm__checkouts_cart_ix;

RESET lock_timeout;
