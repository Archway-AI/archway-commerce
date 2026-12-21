BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__payment_transactions
  ADD COLUMN IF NOT EXISTS provider_payment_id text,
  ADD COLUMN IF NOT EXISTS stripe_session_id text;

-- Older sales and workers have only the original object ID and the event receipt.
CREATE OR REPLACE FUNCTION base.cm__stripe_sale_identity(p_org uuid, p_event text, p_object text)
RETURNS TABLE (payment_id text, session_id text) LANGUAGE sql STABLE AS $$
  SELECT coalesce(s #>> '{payment_intent,id}',
                  CASE WHEN jsonb_typeof(s->'payment_intent') = 'string' THEN s->>'payment_intent' END,
                  p_object),
         coalesce(s->>'id', CASE WHEN starts_with(p_object, 'cs_') THEN p_object END)
  FROM (SELECT (SELECT payload #> '{data,object}' FROM base.cm__provider_events
                WHERE org_id = p_org AND provider = 'stripe' AND event_id = p_event
                  AND type IN ('checkout.session.completed', 'checkout.session.async_payment_succeeded')) AS s) receipt;
$$;

UPDATE base.cm__payment_transactions
SET (provider_payment_id, stripe_session_id) = (
  SELECT payment_id, session_id FROM base.cm__stripe_sale_identity(org_id, provider_event_id, stripe_object_id)
)
WHERE provider = 'stripe' AND kind = 'sale' AND status = 'succeeded' AND provider_payment_id IS NULL;

-- A draft can already know an intent that its first paid receipt omitted.
UPDATE base.cm__payment_transactions t
SET provider_payment_id = o.stripe_payment_intent_id
FROM base.cm__orders o
WHERE t.org_id = o.org_id AND t.order_id = o.id AND t.stripe_session_id = o.stripe_checkout_session_id
  AND t.provider_payment_id = t.stripe_session_id AND starts_with(o.stripe_payment_intent_id, 'pi_')
  AND t.provider = 'stripe' AND t.kind = 'sale' AND t.status = 'succeeded';

-- Either index refuses duplicate historical bookings and rolls the migration back.
-- scripts/check-stripe-sale-duplicates.sql lists conflicting identities before migration.
CREATE UNIQUE INDEX IF NOT EXISTS cm__stripe_sale_payment_once
  ON base.cm__payment_transactions (org_id, provider, provider_payment_id, kind)
  WHERE provider = 'stripe' AND kind = 'sale' AND status = 'succeeded';
CREATE UNIQUE INDEX IF NOT EXISTS cm__stripe_sale_session_once
  ON base.cm__payment_transactions (org_id, provider, stripe_session_id, kind)
  WHERE provider = 'stripe' AND kind = 'sale' AND status = 'succeeded' AND stripe_session_id IS NOT NULL;

CREATE OR REPLACE FUNCTION base.cm__fill_sale_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT payment_id, coalesce(NEW.stripe_session_id, session_id)
    INTO NEW.provider_payment_id, NEW.stripe_session_id
    FROM base.cm__stripe_sale_identity(NEW.org_id, NEW.provider_event_id, NEW.stripe_object_id);
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER cm__fill_sale_identity BEFORE INSERT ON base.cm__payment_transactions
  FOR EACH ROW WHEN (NEW.provider = 'stripe' AND NEW.kind = 'sale' AND NEW.status = 'succeeded' AND NEW.provider_payment_id IS NULL)
  EXECUTE FUNCTION base.cm__fill_sale_identity();

-- A later paid receipt may supply the intent for a session-only sale. The original receipt stays immutable.
DO $install$
BEGIN
  IF to_regprocedure('base.cm__guard_sale_payment()') IS NULL THEN
    CREATE OR REPLACE TRIGGER cm__sale_payment_immutable BEFORE UPDATE OF provider_payment_id ON base.cm__payment_transactions
      FOR EACH ROW WHEN (OLD.stripe_session_id IS NULL OR OLD.provider_payment_id IS DISTINCT FROM OLD.stripe_session_id
                         OR NEW.provider_payment_id IS NULL OR NOT starts_with(NEW.provider_payment_id, 'pi_'))
      EXECUTE FUNCTION base.refuse_column_change('provider_payment_id');
  END IF;
END
$install$;
CREATE OR REPLACE TRIGGER cm__payment_session_immutable BEFORE UPDATE OF stripe_session_id ON base.cm__payment_transactions
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('stripe_session_id');
COMMIT;
