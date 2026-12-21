-- 0762 (lane SECFIX4): a gift card bought on an order that a late high-risk charge holds is disabled until a person releases the hold.
-- `voided_for_order` names that order, so releasing it restores exactly the cards its hold voided, whatever became of their note (staff edit it,
-- an erasure redacts it), and never a card staff disabled themselves. Numbered above 0761, which this branch adds (m1/v1 has reached 0760).
-- Adds a nullable column with no default: no table rewrite. Replay-safe. Deploy order: run this file, then deploy.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__gift_cards ADD COLUMN IF NOT EXISTS voided_for_order uuid;
COMMIT;
