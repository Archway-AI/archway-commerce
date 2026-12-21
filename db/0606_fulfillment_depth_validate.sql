-- Validates the CHECK constraints db/0522 added NOT VALID. VALIDATE CONSTRAINT takes SHARE UPDATE EXCLUSIVE on the table (cm__fulfillment_orders, cm__fulfillments): it scans the
-- table but does not block reads or writes, and it is in its own transaction (the runner gives each file one) so the ACCESS EXCLUSIVE lock 0522 held
-- for its catalog changes is already gone. Idempotent: validating a validated constraint does nothing.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__fulfillment_orders VALIDATE CONSTRAINT cm__fulfillment_orders_status_check;
ALTER TABLE base.cm__fulfillment_orders VALIDATE CONSTRAINT cm__fulfillment_orders_delivery_method_check;
ALTER TABLE base.cm__fulfillments VALIDATE CONSTRAINT cm__fulfillments_shipment_status_check;
COMMIT;
