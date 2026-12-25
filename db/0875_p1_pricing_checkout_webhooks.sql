-- migrate: no-transaction
-- migrate: deploy=expand
-- Generic non-discountable products/lines, server-to-server checkout session redirect URLs,
-- and native commit-time UUID webhook subscriptions (`payload_format = 'archway_v1'`) with immutable outbox snapshots.
-- Note: draft order lines are stored in `base.cm__draft_orders.lines` jsonb (no separate `cm__draft_order_lines` table exists),
-- so per-line `attributes` live inside `cm__draft_orders.lines` jsonb and copy verbatim to `cm__order_lines.attributes` on completion.
SET lock_timeout = '5s';

ALTER TABLE base.cm__products
  ADD COLUMN IF NOT EXISTS discountable boolean NOT NULL DEFAULT true;

ALTER TABLE base.cm__cart_lines
  ADD COLUMN IF NOT EXISTS discountable boolean NOT NULL DEFAULT true;

ALTER TABLE base.cm__carts
  ADD COLUMN IF NOT EXISTS success_url text,
  ADD COLUMN IF NOT EXISTS cancel_url text,
  ADD COLUMN IF NOT EXISTS expires_at timestamptz;

ALTER TABLE base.cm__webhook_subscriptions
  ADD COLUMN IF NOT EXISTS payload_format text NOT NULL DEFAULT 'shopify';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'cm__webhook_subscriptions_payload_format_ck'
      AND conrelid = 'base.cm__webhook_subscriptions'::regclass
  ) THEN
    ALTER TABLE base.cm__webhook_subscriptions
      ADD CONSTRAINT cm__webhook_subscriptions_payload_format_ck
      CHECK (payload_format IN ('shopify', 'archway_v1')) NOT VALID;
  END IF;
END $$;

ALTER TABLE base.cm__webhook_subscriptions
  VALIDATE CONSTRAINT cm__webhook_subscriptions_payload_format_ck;

ALTER TABLE base.cm__outbox
  ADD COLUMN IF NOT EXISTS snapshot jsonb;

RESET lock_timeout;
