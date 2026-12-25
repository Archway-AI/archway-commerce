-- migrate: no-transaction
-- migrate: deploy=expand
-- 0892: back-in-stock waitlist. A shopper subscribes with an email to a tracked variant that is out of stock; when stock comes back the
-- subscription is claimed (waiting -> notified) and a `back_in_stock/notify` outbox row is queued for the restock email.
-- Additive: one new tenant table with forced RLS, and the two email claim indexes of db/0867 rebuilt with the new email topic (one at a time,
-- CONCURRENTLY, exactly as db/0867 did) so deliverEmails' claim predicate (src/email/topics.ts EMAIL_TOPICS) is still provable from them.
SET lock_timeout = '5s';

DO $waitlist$
DECLARE
  new_table boolean := to_regclass('base.cm__back_in_stock_subscriptions') IS NULL;
  grantee name;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__back_in_stock_subscriptions (
    org_id uuid NOT NULL REFERENCES base.orgs (id),
    id uuid NOT NULL,
    variant_id uuid NOT NULL,
    email text NOT NULL,
    email_normalized text NOT NULL,
    locale text,
    status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'notified', 'unsubscribed')),
    notified_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, id),
    FOREIGN KEY (org_id, variant_id) REFERENCES base.cm__variants (org_id, id) ON DELETE CASCADE
  );
  -- One active waitlist entry per shopper and variant.
  CREATE UNIQUE INDEX IF NOT EXISTS cm__back_in_stock_waiting_ux
    ON base.cm__back_in_stock_subscriptions (org_id, variant_id, email_normalized) WHERE status = 'waiting';
  -- Restock fan-out (oldest waiting first) and the admin demand aggregate.
  CREATE INDEX IF NOT EXISTS cm__back_in_stock_variant_status_ix
    ON base.cm__back_in_stock_subscriptions (org_id, variant_id, status, created_at);
  -- Erasure finds a person's rows by address.
  CREATE INDEX IF NOT EXISTS cm__back_in_stock_email_ix
    ON base.cm__back_in_stock_subscriptions (org_id, email_normalized);

  ALTER TABLE ONLY base.cm__back_in_stock_subscriptions ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__back_in_stock_subscriptions FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__back_in_stock_subscriptions'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__back_in_stock_subscriptions
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;

  REVOKE ALL ON TABLE base.cm__back_in_stock_subscriptions FROM PUBLIC;
  IF new_table THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__back_in_stock_subscriptions'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__back_in_stock_subscriptions FROM %I', grantee);
    END LOOP;
  END IF;

  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__products'::regclass AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__back_in_stock_subscriptions TO %I', grantee);
  END LOOP;
END
$waitlist$;

-- The email claim indexes of db/0867 with `back_in_stock/notify` added to the topic list. Rebuild one at a time so a retry also replaces
-- an interrupted concurrent build.
SET lock_timeout = '5s';
DROP INDEX CONCURRENTLY IF EXISTS base.cm__outbox_email_org_claim_ix;
RESET lock_timeout;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__outbox_email_org_claim_ix ON base.cm__outbox (org_id, next_attempt_at, created_at, id)
  WHERE delivered_at IS NULL AND attempts < 12
    AND topic IN ('orders/create', 'orders/edited', 'refunds/create', 'fulfillments/create', 'fulfillments/update', 'checkouts/abandoned', 'disputes/create', 'orders/cancelled', 'returns/receive', 'gift_cards/create', 'draft_orders/update', 'staff_notifications/new_order', 'customer_invites/create', 'staff_notifications/webhook_removed', 'customers/enable', 'returns/request', 'returns/approve', 'returns/decline', 'inventory_levels/low_stock', 'store_credit/credit', 'draft_orders/create', 'orders/paid', 'shipping_labels/return_purchased', 'back_in_stock/notify')
    AND COALESCE(payload ->> 'imported', '') <> 'true'
    and (topic <> 'orders/paid' or payload ->> 'separate_payment' = 'true' or payload ->> 'async_payment' = 'true');

SET lock_timeout = '5s';
DROP INDEX CONCURRENTLY IF EXISTS base.cm__outbox_email_claim_ix;
RESET lock_timeout;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__outbox_email_claim_ix ON base.cm__outbox (next_attempt_at, created_at, id)
  WHERE delivered_at IS NULL AND attempts < 12
    AND topic IN ('orders/create', 'orders/edited', 'refunds/create', 'fulfillments/create', 'fulfillments/update', 'checkouts/abandoned', 'disputes/create', 'orders/cancelled', 'returns/receive', 'gift_cards/create', 'draft_orders/update', 'staff_notifications/new_order', 'customer_invites/create', 'staff_notifications/webhook_removed', 'customers/enable', 'returns/request', 'returns/approve', 'returns/decline', 'inventory_levels/low_stock', 'store_credit/credit', 'draft_orders/create', 'orders/paid', 'shipping_labels/return_purchased', 'back_in_stock/notify')
    AND COALESCE(payload ->> 'imported', '') <> 'true'
    and (topic <> 'orders/paid' or payload ->> 'separate_payment' = 'true' or payload ->> 'async_payment' = 'true');
