-- The orders db/0732 refuses (LEGACY MONEY HISTORY), each with the kinds of its rows. One text: db/0732's base.cm__money_timeline_legacy and
-- scripts/number-money-timeline.ts --list (a plain read-only SELECT, $1 org and $2 order or null) run it as it is; its inner SELECT is
-- base.cm__money_timeline_rows (legacy-money-rows.test.ts checks all three are the same text). It reads write_seq and asked_seq through to_jsonb,
-- so it runs on a database that has not applied db/0732.
SELECT r.org_id, r.order_id, o.number,
    CASE WHEN bool_or(r.kind = 'payment' AND NOT r.first) THEN 'payments+edit/refund/request: ' ELSE '' END
      || string_agg(DISTINCT r.kind || CASE WHEN r.seq IS NULL THEN ' (no number)' ELSE '' END, ', ') FILTER (WHERE NOT r.first) AS kinds
  FROM (
  SELECT e.org_id, e.order_id, 'edit' AS kind, e.id, e.write_seq AS seq, null::bigint AS asked, false AS first FROM base.cm__order_edits e
    WHERE ($1::uuid IS NULL OR e.org_id = $1::uuid) AND ($2::uuid IS NULL OR e.order_id = $2::uuid)
  UNION ALL
  SELECT f.org_id, f.order_id, 'refund', f.id, f.write_seq, null::bigint, false FROM base.cm__refunds f
    WHERE ($1::uuid IS NULL OR f.org_id = $1::uuid) AND ($2::uuid IS NULL OR f.order_id = $2::uuid)
  UNION ALL
  SELECT p.org_id, p.order_id, 'payment', p.id, (to_jsonb(p) ->> 'write_seq')::bigint, null::bigint,
      coalesce((p.provider = 'stripe' AND (p.stripe_object_id IN (o.stripe_payment_intent_id, o.stripe_checkout_session_id)
          OR p.stripe_session_id = o.stripe_checkout_session_id))
        OR (p.provider = 'stripe' AND p.stripe_object_id = o.stripe_invoice_id AND o.stripe_checkout_session_id = 'invoice:' || o.stripe_invoice_id)
        OR (p.provider = 'gift_card' AND p.provider_event_id = o.checkout_id::text)
        OR (o.source = 'shopify' AND p.stripe_object_id = 'shopify:' || o.source_id || ':sale'), false)
    FROM base.cm__payment_transactions p JOIN base.cm__orders o ON o.org_id = p.org_id AND o.id = p.order_id
    WHERE p.status = 'succeeded' AND p.kind IN ('sale', 'capture', 'manual')
      AND ($1::uuid IS NULL OR p.org_id = $1::uuid) AND ($2::uuid IS NULL OR p.order_id = $2::uuid)
  UNION ALL
  SELECT o.org_id, o.id, 'Base refund request', q.id, (to_jsonb(q) ->> 'write_seq')::bigint, (to_jsonb(q) ->> 'asked_seq')::bigint, false
    FROM base.cm__gov_requests q JOIN base.cm__orders o ON o.org_id = q.org_id
      AND (CASE WHEN q.params ->> 'idOrNumber' ~ '^[0-9]{1,9}$' THEN 'n:' || ltrim(q.params ->> 'idOrNumber', '0')
            WHEN q.params ->> 'idOrNumber' ~ '^[0-9]{10,18}$' THEN 'l:' || ltrim(q.params ->> 'idOrNumber', '0')
            ELSE 'u:' || lower(q.params ->> 'idOrNumber') END) IN ('u:' || o.id, 'n:' || o.number, 'l:' || o.legacy_id)
    WHERE q.action = 'cm.payment.refund' AND q.executor = 'base' AND q.status IN ('pending', 'approved', 'outcome_unknown', 'closed', 'executed')
      AND ($1::uuid IS NULL OR q.org_id = $1::uuid) AND ($2::uuid IS NULL OR o.id = $2::uuid)
  ) r JOIN base.cm__orders o ON o.org_id = r.org_id AND o.id = r.order_id
  GROUP BY r.org_id, r.order_id, o.number
  HAVING bool_or(NOT r.first AND r.seq IS NULL) AND count(*) FILTER (WHERE NOT r.first) >= 2 AND bool_or(r.kind <> 'payment')
  ORDER BY r.org_id, o.number
