-- migrate: no-transaction
-- migrate: deploy=expand
-- A replacement destination invalidates IDs held by another checkout tab.
-- Older rows keep their cart-based address ID until the destination changes.
SET lock_timeout = '5s';
ALTER TABLE base.cm__carts ADD COLUMN IF NOT EXISTS delivery_address_id uuid;
RESET lock_timeout;
