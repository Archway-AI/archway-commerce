-- 0586: store credit as a ledger (lane CUS, unit 8). Applied once, after 0585; never edit it after it is applied.
-- A customer's store credit is signed rows. There is no balance column to update.
--   credit  a positive row, with an optional expiry.
--   debit   one negative row for each credit it takes from (credit_id names that credit). A debit takes from the oldest credit that has not expired
--           when it is written. So what is left of a credit is its amount plus its debit rows, and the balance is the sum of what is left of the
--           credits that have not expired. Nothing depends on the order or the clock time of the rows, so a merge can move rows between customers.
-- Rows are never edited or deleted. The one allowed change is the owner: a customer merge moves a merged-away customer's rows to the kept customer.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS base.cm__store_credit_entries (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  customer_id uuid NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  kind text NOT NULL CHECK (kind IN ('credit', 'debit')),
  amount_minor bigint NOT NULL,
  expires_at timestamptz,
  -- For a debit row: the credit it took from.
  credit_id uuid,
  -- The governance request that wrote the row. It holds who asked, who approved, and why. A credit is one row; a debit is one row per credit used.
  request_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, customer_id) REFERENCES base.cm__customers (org_id, id),
  FOREIGN KEY (org_id, credit_id) REFERENCES base.cm__store_credit_entries (org_id, id),
  CHECK ((kind = 'credit' AND amount_minor > 0 AND credit_id IS NULL) OR (kind = 'debit' AND amount_minor < 0 AND expires_at IS NULL AND credit_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS cm__store_credit_credit_request_ux ON base.cm__store_credit_entries (org_id, request_id) WHERE kind = 'credit';
CREATE UNIQUE INDEX IF NOT EXISTS cm__store_credit_debit_request_ux ON base.cm__store_credit_entries (org_id, request_id, credit_id) WHERE kind = 'debit';
CREATE INDEX IF NOT EXISTS cm__store_credit_customer_ix ON base.cm__store_credit_entries (org_id, customer_id, currency, created_at, id);
CREATE INDEX IF NOT EXISTS cm__store_credit_request_ix ON base.cm__store_credit_entries (org_id, request_id);

-- 0589 redefines this function: a replay of this file leaves 0589's body.
DO $do$ BEGIN
  IF to_regprocedure('base.cm_store_credit_immutable()') IS NULL THEN
    CREATE FUNCTION base.cm_store_credit_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF (NEW.org_id, NEW.id, NEW.currency, NEW.kind, NEW.amount_minor, NEW.expires_at, NEW.credit_id, NEW.request_id, NEW.created_at)
         IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.currency, OLD.kind, OLD.amount_minor, OLD.expires_at, OLD.credit_id, OLD.request_id, OLD.created_at) THEN
        RAISE EXCEPTION 'store credit rows are never edited; only the owner may change (customer merge)';
      END IF;
      RETURN NEW;
    END $$;
  END IF;
END $do$;
DROP TRIGGER IF EXISTS cm__store_credit_immutable ON base.cm__store_credit_entries;
CREATE TRIGGER cm__store_credit_immutable BEFORE UPDATE ON base.cm__store_credit_entries
  FOR EACH ROW EXECUTE FUNCTION base.cm_store_credit_immutable();
DROP TRIGGER IF EXISTS cm__store_credit_append_only ON base.cm__store_credit_entries;
CREATE TRIGGER cm__store_credit_append_only BEFORE DELETE OR TRUNCATE ON base.cm__store_credit_entries
  FOR EACH STATEMENT EXECUTE FUNCTION base.cm__refuse_delete();
COMMIT;
