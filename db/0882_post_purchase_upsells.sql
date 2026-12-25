-- migrate: deploy=expand
-- 0882: one-click post-purchase offers (src/checkout/post-purchase.ts). One row per accept of a thank-you `upsell_offer` block in
-- `one_click_order_amend` mode: the offer a shopper took on a paid order, what it cost, and how its off-session charge ended.
--
-- The row is the accept's whole state. `pending` holds stock committed for it (cm__inventory_adjustments, ref_type 'post_purchase_offer')
-- while the payment provider is asked outside any transaction. `charged` names the order line, the order edit and the payment the accept
-- made. `requires_action`, `failed` and `expired` hold no stock and changed nothing on the order. A row of those whose error_code is
-- `refund_due` or `refunded` names a payment that was charged and that no order took: `refund_due` until the provider has the refund (the
-- sweep asks again), `refunded` after. A `failed` one is a charge the order could not take; an `expired` one, a charge that landed after the
-- accept was closed.
--
-- (org_id, order_id, idempotency_key) is unique, so a double click or a retry converges on one row and one charge.
-- Additive: a new table, written and read only by code deployed after it. Deploy order: run this file, then deploy. Replay-safe.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $post_purchase_offers$
DECLARE
  created boolean := to_regclass('base.cm__post_purchase_offers') IS NULL;
  grantee name;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__post_purchase_offers (
    org_id uuid NOT NULL REFERENCES base.cm__shops (org_id),
    id uuid NOT NULL,
    order_id uuid NOT NULL,
    checkout_id uuid NOT NULL,
    block_id text NOT NULL,
    variant_id uuid NOT NULL,
    quantity integer NOT NULL CHECK (quantity > 0),
    unit_minor bigint NOT NULL CHECK (unit_minor >= 0),
    tax_minor bigint NOT NULL CHECK (tax_minor >= 0),
    total_minor bigint NOT NULL CHECK (total_minor > 0),
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'charged', 'requires_action', 'failed', 'expired')),
    provider text NOT NULL,
    provider_payment_id text,
    order_line_id uuid,
    edit_id uuid,
    error_code text,
    created_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz,
    PRIMARY KEY (org_id, id),
    FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id),
    CONSTRAINT cm__post_purchase_offers_idempotency_ux UNIQUE (org_id, order_id, idempotency_key),
    CONSTRAINT cm__post_purchase_offers_charged_ck CHECK (status <> 'charged'
      OR (provider_payment_id IS NOT NULL AND order_line_id IS NOT NULL AND edit_id IS NOT NULL)),
    CONSTRAINT cm__post_purchase_offers_completed_ck CHECK ((status = 'pending') = (completed_at IS NULL))
  );
  -- The sweep's read: accepts still waiting on the provider, oldest first.
  CREATE INDEX IF NOT EXISTS cm__post_purchase_offers_pending_ix
    ON base.cm__post_purchase_offers (created_at) WHERE status = 'pending';
  -- The sweep's second read: charges no order took whose refund has not reached the provider yet.
  CREATE INDEX IF NOT EXISTS cm__post_purchase_offers_refund_due_ix
    ON base.cm__post_purchase_offers (completed_at) WHERE error_code = 'refund_due';

  ALTER TABLE ONLY base.cm__post_purchase_offers ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__post_purchase_offers FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__post_purchase_offers'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__post_purchase_offers
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;

  REVOKE ALL ON TABLE base.cm__post_purchase_offers FROM PUBLIC;
  IF created THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__post_purchase_offers'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__post_purchase_offers FROM %I', grantee);
    END LOOP;
  END IF;

  -- The app's non-owner roles: whoever may write the governance keys writes here. Rows are history, so no DELETE.
  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__gov_keys'::regclass AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE base.cm__post_purchase_offers TO %I', grantee);
  END LOOP;
END
$post_purchase_offers$;

COMMIT;
