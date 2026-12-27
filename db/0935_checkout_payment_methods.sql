-- migrate: deploy=expand
SET LOCAL lock_timeout = '5s';

-- Pin the result of checkout-time customization before any grant or wallet redirect.
-- Null preserves sessions opened before customization was installed.
ALTER TABLE base.cm__checkouts ADD COLUMN IF NOT EXISTS payment_methods jsonb;
