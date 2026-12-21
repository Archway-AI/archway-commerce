-- A refund of an order whose tax was recorded with Stripe Tax (a gift card checkout: the calculation is standalone and recorded as a tax transaction
-- once the order is paid) is reversed against that transaction. This column holds the reversal's id, so a refund is reversed once.
BEGIN;
ALTER TABLE base.cm__refunds ADD COLUMN IF NOT EXISTS tax_reversal_id text;
COMMIT;
