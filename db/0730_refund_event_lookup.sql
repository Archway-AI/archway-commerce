-- migrate: no-transaction
-- 0730: a refund's own Stripe events, found by the refund's id. Which Base request a refund leg belongs to is read from the processed Stripe
-- event that reported it (orders/base-refund-reservation.ts, stripeRefundJournalMatch). That read scanned every processed refund event of the
-- shop for each leg, so it grew with the shop's history (35 ms at 40k events, 100 ms at 120k, where its cost estimate also switched on JIT).
-- A refund's own event (refund.updated, refund.failed, charge.refund.updated) holds the refund at data.object: a btree on its id. A
-- charge.refunded event holds the charge, which lists its refunds: it is found by the charge's payment intent, which is the refund's (the
-- webhook finds the order of the event by it). A GIN index on the refund list was tried and not kept: the planner cannot estimate a containment
-- against a value from the outer row, assumes 1% of the events match, and keeps scanning them.
-- Two governance lookups get their own index too: every live refund request of one order, whoever runs it (the lines earlier refunds named,
-- orders/refund.ts refundLinesProblem; 0512 indexes only Base's), and the earlier hand-set tax of one order line
-- (orders/line-tax-review.ts).
-- Additive: deploy order is run this file, then deploy; the old code reads the same rows without the indexes. Not applied outside lane databases
-- (TAXREC4 round 2, owner fact): the repair of an invalid index was a plain DROP INDEX, which queued for ACCESS EXCLUSIVE; it is now done CONCURRENTLY.
SET lock_timeout = '5s';

-- An index a stopped build left invalid is renamed (SHARE UPDATE EXCLUSIVE, an instant) and dropped CONCURRENTLY, so no step queues for ACCESS
-- EXCLUSIVE in front of the shop's writers; a valid index is kept and its CREATE below does nothing.
DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_events_refund_id_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_events_refunded_pi_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__gov_requests_refund_order_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__gov_requests_line_tax_clear_ix_invalid;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index WHERE indexrelid = to_regclass('base.cm__provider_events_refund_id_ix') AND NOT (indisvalid AND indisready)) THEN
    ALTER INDEX base.cm__provider_events_refund_id_ix RENAME TO cm__provider_events_refund_id_ix_invalid;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index WHERE indexrelid = to_regclass('base.cm__provider_events_refunded_pi_ix') AND NOT (indisvalid AND indisready)) THEN
    ALTER INDEX base.cm__provider_events_refunded_pi_ix RENAME TO cm__provider_events_refunded_pi_ix_invalid;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index WHERE indexrelid = to_regclass('base.cm__gov_requests_refund_order_ix') AND NOT (indisvalid AND indisready)) THEN
    ALTER INDEX base.cm__gov_requests_refund_order_ix RENAME TO cm__gov_requests_refund_order_ix_invalid;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index WHERE indexrelid = to_regclass('base.cm__gov_requests_line_tax_clear_ix') AND NOT (indisvalid AND indisready)) THEN
    ALTER INDEX base.cm__gov_requests_line_tax_clear_ix RENAME TO cm__gov_requests_line_tax_clear_ix_invalid;
  END IF;
END $$;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_events_refund_id_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_events_refunded_pi_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__gov_requests_refund_order_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__gov_requests_line_tax_clear_ix_invalid;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_events_refund_id_ix ON base.cm__provider_events (org_id, (payload #>> '{data,object,id}'))
  WHERE provider = 'stripe' AND type IN ('refund.updated', 'refund.failed', 'charge.refund.updated') AND processed_at IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_events_refunded_pi_ix ON base.cm__provider_events (org_id, (payload #>> '{data,object,payment_intent}'))
  WHERE provider = 'stripe' AND type = 'charge.refunded' AND processed_at IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__gov_requests_refund_order_ix ON base.cm__gov_requests
  (org_id, (CASE
    WHEN (params ->> 'idOrNumber') ~ '^[0-9]{1,9}$' THEN 'n:' || ltrim(params ->> 'idOrNumber', '0')
    WHEN (params ->> 'idOrNumber') ~ '^[0-9]{10,18}$' THEN 'l:' || ltrim(params ->> 'idOrNumber', '0')
    ELSE 'u:' || lower(params ->> 'idOrNumber') END))
  WHERE action = 'cm.payment.refund' AND status IN ('pending', 'approved', 'outcome_unknown', 'closed', 'executed');

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__gov_requests_line_tax_clear_ix ON base.cm__gov_requests (org_id, (params ->> 'lineId'))
  WHERE action = 'cm.order.clear_line_tax_review' AND status = 'executed';

-- The planner takes no statistics from a partial index's expressions, so without these it guessed that 0.5% of the shop's events, and of its
-- refund requests, belong to one refund or one order, and costed the read high enough to compile it with JIT. Statistics on the expressions
-- themselves let it see they are nearly unique per refund, payment intent and order.
CREATE STATISTICS IF NOT EXISTS base.cm__provider_events_refund_id_st ON ((payload #>> '{data,object,id}')) FROM base.cm__provider_events;
CREATE STATISTICS IF NOT EXISTS base.cm__provider_events_payment_intent_st ON ((payload #>> '{data,object,payment_intent}')) FROM base.cm__provider_events;
CREATE STATISTICS IF NOT EXISTS base.cm__gov_requests_refund_order_st ON ((CASE
    WHEN (params ->> 'idOrNumber') ~ '^[0-9]{1,9}$' THEN 'n:' || ltrim(params ->> 'idOrNumber', '0')
    WHEN (params ->> 'idOrNumber') ~ '^[0-9]{10,18}$' THEN 'l:' || ltrim(params ->> 'idOrNumber', '0')
    ELSE 'u:' || lower(params ->> 'idOrNumber') END)) FROM base.cm__gov_requests;
ANALYZE base.cm__provider_events;
ANALYZE base.cm__gov_requests;

RESET lock_timeout;
