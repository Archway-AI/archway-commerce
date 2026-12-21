BEGIN;
SET LOCAL lock_timeout = '5s';

-- Replay-safe: the column and the attribution of earlier requests are made once, the first time (cm__gov_requests has no
-- return_line_amounts yet). Run again, the file changes nothing.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'base' AND table_name = 'cm__gov_requests' AND column_name = 'return_line_amounts') THEN
    RETURN;
  END IF;

  ALTER TABLE base.cm__gov_requests ADD COLUMN IF NOT EXISTS return_line_amounts jsonb;

  -- Earlier return requests recorded a single amount. Attribute those amounts to the
  -- received lines in return-line order, taking each line's value at most once.
  WITH received AS (
    SELECT l.org_id, l.return_id, l.order_line_id, l.id,
      greatest(0, round((o.unit_price_minor * o.quantity - o.discount_minor + o.tax_minor)::numeric
        * l.received_quantity / o.quantity)) AS value
    FROM base.cm__return_lines l JOIN base.cm__order_lines o
      ON (o.org_id, o.order_id, o.id) = (l.org_id, l.order_id, l.order_line_id)
  ), lines AS (
    SELECT *, sum(value) OVER (PARTITION BY org_id, return_id ORDER BY id) AS line_end FROM received
  ), prior_requests AS (
    SELECT r.org_id, r.id, r.created_at, r.params ->> 'returnId' AS return_id,
      (r.params ->> 'amountMinor')::numeric AS requested,
      CASE WHEN p.request_id IS NOT NULL THEN p.committed_minor + coalesce(f.amount_minor, 0)
        WHEN r.status IN ('pending', 'approved', 'executed') THEN (r.params ->> 'amountMinor')::numeric
        ELSE 0 END AS credited
    FROM base.cm__gov_requests r
    LEFT JOIN base.cm__refund_plans p ON (p.org_id, p.request_id) = (r.org_id, r.id)
    LEFT JOIN base.cm__refunds f ON (f.org_id, f.id) = (r.org_id, r.id) AND f.status <> 'failed'
    WHERE r.action = 'cm.payment.refund' AND r.params ? 'returnId'
  ), requests AS (
    SELECT *, sum(credited) OVER (PARTITION BY org_id, return_id ORDER BY created_at, id) AS request_end
    FROM prior_requests WHERE credited > 0
  ), amounts AS (
    SELECT r.org_id, r.id, l.order_line_id,
      least(r.request_end, l.line_end) - greatest(r.request_end - r.credited, l.line_end - l.value) AS amount,
      r.credited, r.requested
    FROM requests r JOIN lines l ON l.org_id = r.org_id AND l.return_id::text = r.return_id
  ), allocations AS (
    SELECT org_id, id, jsonb_object_agg(order_line_id, (round((used + amount) * requested / credited) - round(used * requested / credited))::bigint::text) AS lines
    FROM (SELECT *, sum(amount) OVER (PARTITION BY org_id, id ORDER BY order_line_id) - amount AS used
      FROM amounts WHERE amount > 0) partial GROUP BY org_id, id
  )
  UPDATE base.cm__gov_requests r SET return_line_amounts = a.lines
  FROM allocations a WHERE (r.org_id, r.id) = (a.org_id, a.id);
END $$;

COMMIT;
