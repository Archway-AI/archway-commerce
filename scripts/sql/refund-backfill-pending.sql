-- Succeeded Stripe refund transactions that have no refund row of their own: a refund row carries its transaction's Stripe object id, one row per
-- id, so of n transactions that carry one id, n less the id's row (0 or 1) have none. What scripts/backfill-refund-records.ts --apply writes, and
-- the refunds it cannot record (one charge's partial refunds under the charge's id: src/checkout/backfill-refunds.ts). Read by
-- scripts/number-money-timeline.ts --list.
SELECT coalesce(sum(g.n - CASE WHEN EXISTS (SELECT 1 FROM base.cm__refunds r WHERE r.org_id = g.org_id AND r.stripe_refund_id = g.id) THEN 1 ELSE 0 END), 0) AS pending
  FROM (SELECT pt.org_id, pt.stripe_object_id AS id, count(*) AS n FROM base.cm__payment_transactions pt
    WHERE pt.provider = 'stripe' AND pt.kind = 'refund' AND pt.status = 'succeeded' GROUP BY pt.org_id, pt.stripe_object_id) g
