-- migrate: no-transaction
SET lock_timeout = '5s';

-- TAX-02 tax-inclusive pricing (docs/payments-wave3-routing-tax-inclusive-adr.md §2.4). Each statement locks one table in its own
-- transaction and is safe to rerun. The shop default applies only to carts without a market; the snapshots never change after insert.
ALTER TABLE base.cm__shops ADD COLUMN IF NOT EXISTS prices_include_tax boolean NOT NULL DEFAULT false;
ALTER TABLE base.cm__draft_orders ADD COLUMN IF NOT EXISTS taxes_included boolean NOT NULL DEFAULT false;
ALTER TABLE base.cm__subscription_contracts ADD COLUMN IF NOT EXISTS taxes_included boolean NOT NULL DEFAULT false;
CREATE OR REPLACE TRIGGER cm__subscription_contracts_taxes_included_immutable BEFORE UPDATE OF taxes_included ON base.cm__subscription_contracts
  FOR EACH ROW WHEN (OLD.taxes_included IS DISTINCT FROM NEW.taxes_included)
  EXECUTE FUNCTION base.refuse_column_change('taxes_included');
CREATE OR REPLACE TRIGGER cm__orders_taxes_included_immutable BEFORE UPDATE OF taxes_included ON base.cm__orders
  FOR EACH ROW WHEN (OLD.taxes_included IS DISTINCT FROM NEW.taxes_included)
  EXECUTE FUNCTION base.refuse_column_change('taxes_included');
CREATE OR REPLACE TRIGGER cm__checkouts_taxes_included_immutable BEFORE UPDATE OF taxes_included ON base.cm__checkouts
  FOR EACH ROW WHEN (OLD.taxes_included IS DISTINCT FROM NEW.taxes_included)
  EXECUTE FUNCTION base.refuse_column_change('taxes_included');

RESET lock_timeout;
