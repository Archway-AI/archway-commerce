-- migrate: no-transaction
-- migrate: deploy=expand
-- Leave older links undated. The order status page is safer than a checkout of unknown age.
SET lock_timeout = '5s';
ALTER TABLE base.cm__order_payment_schedules ADD COLUMN IF NOT EXISTS payment_session_expires_at timestamptz;
RESET lock_timeout;
