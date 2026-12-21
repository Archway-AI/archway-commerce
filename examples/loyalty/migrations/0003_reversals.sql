-- Reversals (the example module): each earning names its customer and points, and when it was taken back. Replay-safe and bounded (lesson 13,
-- MQ7F3): the columns are added only when missing, the backfill fills only rows that have no customer yet, SET NOT NULL changes nothing the
-- second time, and the locks wait at most 5s. Edited in place: not on m1/v1.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__mod_loyalty_earned_orders
  ADD COLUMN IF NOT EXISTS customer_id uuid,
  ADD COLUMN IF NOT EXISTS points integer NOT NULL DEFAULT 10,
  ADD COLUMN IF NOT EXISTS reversed_at timestamptz;
UPDATE base.cm__mod_loyalty_earned_orders e SET customer_id = o.customer_id
  FROM base.cm__orders o WHERE o.org_id = e.org_id AND o.id = e.order_id AND e.customer_id IS NULL;
ALTER TABLE base.cm__mod_loyalty_earned_orders ALTER COLUMN customer_id SET NOT NULL;
COMMIT;
