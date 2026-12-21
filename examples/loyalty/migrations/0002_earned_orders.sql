-- The orders that earned points, once each (the example module). Replay-safe and bounded (lesson 13, MQ7F3): the table is created only when it
-- is missing, and the foreign key's lock on cm__orders waits at most 5s. Edited in place: not on m1/v1.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS base.cm__mod_loyalty_earned_orders (
  org_id uuid NOT NULL,
  order_id uuid NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id)
);
COMMIT;
