-- 0033: an order may have no email and no customer (lane EDGEFIX, CHK-26). Applied once, after 0032; never edit it after it is applied. (Lane EDGEFIX named it 0102.)
-- A paid Stripe session that carries no email anywhere (rare: Stripe's page always asks) used to fail its webhook for ever, with the money taken and no order.
-- It now makes the order with `email` and `customer_id` null and a note in `attention_reason`. The lowercase check on `email` stays (null passes it).
BEGIN;

ALTER TABLE base.cm__orders ALTER COLUMN email DROP NOT NULL;
ALTER TABLE base.cm__orders ALTER COLUMN customer_id DROP NOT NULL;

COMMIT;
