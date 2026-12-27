-- Add table comments for the example loyalty module tables (forward-only, replay-safe).
BEGIN;
SET LOCAL lock_timeout = '5s';
COMMENT ON TABLE base.cm__mod_loyalty_balances IS 'Example loyalty module point balances per customer and shop.';
COMMENT ON TABLE base.cm__mod_loyalty_earned_orders IS 'Example loyalty module idempotency ledger of orders that awarded or reversed points per shop.';
COMMIT;
