-- migrate: deploy=expand
SET LOCAL lock_timeout = '5s';
-- An explicit cart billing address is separate from the rate and tax destination.
ALTER TABLE base.cm__carts ADD COLUMN IF NOT EXISTS billing_address jsonb;
