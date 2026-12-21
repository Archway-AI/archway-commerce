-- migrate: no-transaction
SET lock_timeout = '5s';

ALTER TABLE base.cm__provider_payouts ADD COLUMN IF NOT EXISTS transactions_synced_at timestamptz;
ALTER TABLE base.cm__provider_balance_transactions ADD COLUMN IF NOT EXISTS type text;
ALTER TABLE base.cm__provider_finance_state
  ADD COLUMN IF NOT EXISTS page_cursor text,
  ADD COLUMN IF NOT EXISTS watermark timestamptz,
  ADD COLUMN IF NOT EXISTS is_owner boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION base.cm__provider_money_timeline_rows(p_org uuid DEFAULT NULL, p_order uuid DEFAULT NULL)
RETURNS TABLE (org_id uuid, order_id uuid, kind text, id uuid, seq bigint, asked bigint, first boolean) LANGUAGE sql STABLE AS $fn$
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
        OR (p.provider IN ('stripe', 'braintree', 'adyen') AND p.provider = o.payment_provider
          AND p.provider_account_id IS NOT NULL AND p.provider_account_id = o.provider_account_id
          AND p.merchant_account_id = o.merchant_account_id AND (
            (o.provider_payment_id IS NOT NULL AND (p.provider_payment_id = o.provider_payment_id OR p.provider_object_id = o.provider_payment_id))
            OR (o.provider_session_id IS NOT NULL AND (p.provider_session_id = o.provider_session_id OR p.provider_object_id = o.provider_session_id))
            OR EXISTS (SELECT FROM base.cm__subscription_cycle_charges c
              WHERE c.org_id = o.org_id AND c.id = o.mit_claim_id AND c.billing_engine = 'archway_mit'
                AND c.payment_provider = o.payment_provider AND c.provider_account_id = o.provider_account_id
                AND c.merchant_account_id = o.merchant_account_id
                AND c.provider_payment_id IN (p.provider_payment_id, p.provider_object_id))))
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
$fn$;

CREATE OR REPLACE VIEW base.cm__order_money_entries_v WITH (security_invoker = true) AS
  SELECT e.*, e.stripe_refundable AS provider_refundable, e.kind = 'stripe_tax' AS external_tax_bucket
  FROM base.cm__order_money_entries e;

CREATE OR REPLACE VIEW base.cm__finance_payouts_v WITH (security_invoker = true) AS
  SELECT * FROM base.cm__provider_payouts;

CREATE OR REPLACE VIEW base.cm__finance_balance_transactions_v WITH (security_invoker = true) AS
  SELECT * FROM base.cm__provider_balance_transactions;

RESET lock_timeout;
