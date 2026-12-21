BEGIN;
SET LOCAL lock_timeout = '5s';

-- Replay-safe: the columns and both corrections are made once, the first time (cm__orders has no shipping_tax_minor yet). Run again, the
-- file changes nothing, so a correction is never applied over rows that later code wrote.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'base' AND table_name = 'cm__orders' AND column_name = 'shipping_tax_minor') THEN
    RETURN;
  END IF;

  ALTER TABLE base.cm__checkouts ADD COLUMN IF NOT EXISTS shipping_tax_minor bigint
    CHECK (shipping_tax_minor BETWEEN 0 AND tax_minor);
  ALTER TABLE base.cm__orders ADD COLUMN IF NOT EXISTS shipping_tax_minor bigint
    CHECK (shipping_tax_minor BETWEEN 0 AND tax_minor);

  -- Restore the shipping tax when the completed session is still available.
  -- A checkout with a separate Tax Calculation took its tax from that calculation.
  WITH charges AS (
    SELECT DISTINCT ON (org_id, payload #>> '{data,object,id}')
      org_id, payload #>> '{data,object,id}' AS session_id,
      (payload #>> '{data,object,shipping_cost,amount_tax}')::numeric AS shipping_tax
    FROM base.cm__provider_events
    WHERE provider = 'stripe' AND type = 'checkout.session.completed' AND processed_at IS NOT NULL
      AND (payload #>> '{data,object,shipping_cost,amount_tax}') ~ '^[0-9]+$'
    ORDER BY org_id, payload #>> '{data,object,id}', received_at, event_id
  )
  UPDATE base.cm__orders o SET shipping_tax_minor = charges.shipping_tax
  FROM charges JOIN base.cm__checkouts c ON c.org_id = charges.org_id
    AND c.stripe_session_id = charges.session_id AND c.tax_calculation_id IS NULL
  WHERE o.org_id = c.org_id AND o.checkout_id = c.id
    AND charges.shipping_tax BETWEEN 0 AND o.tax_minor;

  -- Older line plans stored the calculated merchandise subtotal as the amount,
  -- even when a restocking fee reduced the payment. Keep the calculated subtotal.
  WITH lines AS (
    SELECT l.org_id, l.refund_id, l.order_line_id, l.subtotal_minor,
      (p.result #>> '{refund,amountMinor}')::numeric
        - (p.result #>> '{refund,shippingMinor}')::numeric
        - (p.result #>> '{refund,taxMinor}')::numeric AS paid,
      sum(l.subtotal_minor) OVER (PARTITION BY l.org_id,l.refund_id) AS total,
      sum(l.subtotal_minor) OVER (PARTITION BY l.org_id,l.refund_id ORDER BY l.order_line_id) AS cumulative
    FROM base.cm__refund_lines l
    JOIN base.cm__refunds f ON (f.org_id,f.id) = (l.org_id,l.refund_id)
    LEFT JOIN base.cm__payment_transactions t ON (t.org_id,t.id) = (f.org_id,f.gift_transaction_id)
    JOIN base.cm__refund_plans p ON p.org_id = l.org_id AND p.order_id = l.order_id
      AND (p.request_id = f.id OR p.request_id::text = t.provider_event_id)
    WHERE p.result ? 'refundLineItems'
  )
  UPDATE base.cm__refund_lines l
  SET amount_minor = round(lines.paid * lines.cumulative / lines.total)
    - round(lines.paid * (lines.cumulative - lines.subtotal_minor) / lines.total)
  FROM lines
  WHERE (l.org_id,l.refund_id,l.order_line_id) = (lines.org_id,lines.refund_id,lines.order_line_id)
    AND lines.paid >= 0 AND lines.paid < lines.total;
END $$;

COMMIT;
