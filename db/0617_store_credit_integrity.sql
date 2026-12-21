-- 0589: the database refuses a store credit debit that names the wrong credit (lane CUS). Applied once, after 0588; never edit it after it is applied.
-- A debit row names the credit it took from (credit_id). It must be a credit row (credit_kind = 'credit'), of the same customer and the same currency.
-- ON UPDATE CASCADE keeps the pair together when a customer merge moves a customer's rows to another customer.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__store_credit_entries ADD COLUMN IF NOT EXISTS credit_kind text;
UPDATE base.cm__store_credit_entries SET credit_kind = 'credit' WHERE kind = 'debit' AND credit_kind IS NULL;
DO $do$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__store_credit_entries'::regclass AND conname = 'cm__store_credit_credit_kind_check') THEN
    ALTER TABLE base.cm__store_credit_entries ADD CONSTRAINT cm__store_credit_credit_kind_check CHECK ((kind = 'debit' AND credit_kind = 'credit') OR (kind = 'credit' AND credit_kind IS NULL));
  END IF;
END $do$;
DO $do$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__store_credit_entries'::regclass AND conname = 'cm__store_credit_entries_pair_key') THEN
    ALTER TABLE base.cm__store_credit_entries ADD CONSTRAINT cm__store_credit_entries_pair_key UNIQUE (org_id, id, customer_id, currency, kind);
  END IF;
END $do$;
ALTER TABLE base.cm__store_credit_entries DROP CONSTRAINT IF EXISTS cm__store_credit_entries_org_id_credit_id_fkey;
DO $do$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__store_credit_entries'::regclass AND conname = 'cm__store_credit_entries_credit_pair_fkey') THEN
    ALTER TABLE base.cm__store_credit_entries
      ADD CONSTRAINT cm__store_credit_entries_credit_pair_fkey FOREIGN KEY (org_id, credit_id, customer_id, currency, credit_kind)
        REFERENCES base.cm__store_credit_entries (org_id, id, customer_id, currency, kind) ON UPDATE CASCADE;
  END IF;
END $do$;

CREATE OR REPLACE FUNCTION base.cm_store_credit_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.org_id, NEW.id, NEW.currency, NEW.kind, NEW.amount_minor, NEW.expires_at, NEW.credit_id, NEW.credit_kind, NEW.request_id, NEW.created_at)
     IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.currency, OLD.kind, OLD.amount_minor, OLD.expires_at, OLD.credit_id, OLD.credit_kind, OLD.request_id, OLD.created_at) THEN
    RAISE EXCEPTION 'store credit rows are never edited; only the owner may change (customer merge)';
  END IF;
  RETURN NEW;
END $$;
COMMIT;
