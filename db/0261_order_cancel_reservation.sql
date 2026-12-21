-- A combined order and subscription cancel asks Stripe between two local steps. The order is reserved for it first: cancel_reserved_by is the governance
-- request that holds the reservation (the request is retried with the same id), cancel_reserved_at starts its lease. Fulfilment and other cancels refuse
-- an order whose lease is live; a lapsed lease is ignored, so a crashed request cannot hold an order for good.
BEGIN;
ALTER TABLE base.cm__orders ADD COLUMN IF NOT EXISTS cancel_reserved_by text, ADD COLUMN IF NOT EXISTS cancel_reserved_at timestamptz;
COMMIT;
