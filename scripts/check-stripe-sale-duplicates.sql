-- Read-only preflight for 0624. Each row is an identity shared by two or more sales.
WITH receipts AS (
  SELECT t.org_id, t.order_id,
    coalesce(e.payload #>> '{data,object,payment_intent,id}',
      CASE WHEN jsonb_typeof(e.payload #> '{data,object,payment_intent}') = 'string'
           THEN e.payload #>> '{data,object,payment_intent}' END,
      t.stripe_object_id) AS payment_id,
    coalesce(e.payload #>> '{data,object,id}',
      CASE WHEN starts_with(t.stripe_object_id, 'cs_') THEN t.stripe_object_id END) AS session_id
  FROM base.cm__payment_transactions t
  LEFT JOIN base.cm__provider_events e
    ON e.org_id = t.org_id AND e.provider = t.provider AND e.event_id = t.provider_event_id
    AND e.type IN ('checkout.session.completed', 'checkout.session.async_payment_succeeded')
  WHERE t.provider = 'stripe' AND t.kind = 'sale' AND t.status = 'succeeded'
), sales AS (
  SELECT r.org_id, r.session_id,
    CASE WHEN r.payment_id = r.session_id AND r.session_id = o.stripe_checkout_session_id
                   AND starts_with(o.stripe_payment_intent_id, 'pi_')
         THEN o.stripe_payment_intent_id ELSE r.payment_id END AS payment_id
  FROM receipts r JOIN base.cm__orders o ON o.org_id = r.org_id AND o.id = r.order_id
)
SELECT org_id, identity_type, identity, count(*) AS sale_rows
FROM sales
CROSS JOIN LATERAL (VALUES ('payment', payment_id), ('session', session_id)) AS keys(identity_type, identity)
WHERE identity IS NOT NULL
GROUP BY org_id, identity_type, identity
HAVING count(*) > 1
ORDER BY org_id, identity_type, identity;
