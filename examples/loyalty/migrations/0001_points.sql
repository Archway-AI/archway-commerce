-- Loyalty points per customer (the example module). Replay-safe and bounded (lesson 13, MQ7F3): the table is created only when it is missing,
-- and the foreign key's lock on cm__customers waits at most 5s. Edited in place: not on m1/v1.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS base.cm__mod_loyalty_balances (
  org_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  points integer NOT NULL CHECK (points >= 0),
  PRIMARY KEY (org_id, customer_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES base.cm__customers (org_id, id)
);
COMMIT;
