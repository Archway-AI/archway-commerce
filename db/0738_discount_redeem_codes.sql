-- 0738: a code discount's extra codes (Shopify's discountRedeemCodeBulkAdd). A discount keeps its first code in cm__discount_codes.code; every code
-- added in bulk is a row of cm__discount_redeem_codes that points at the discount. Checkout finds a code in either table, by (org_id, code).
-- A code is upper case, 1 to 255 characters, no line break, and unique in its shop across both tables (the trigger below is the referee: the
-- unique indexes cover one table each). The discount's usage limit applies to each code on its own; used_count is this code's uses.
-- cm__discount_redeem_code_bulk_creations: one row per bulk add, Shopify's DiscountRedeemCodeBulkCreation, with each code's result in `codes`.
-- Additive: new tables and triggers, written and read only by code deployed after it. Deploy order: run this file, then deploy. Replay-safe.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__discount_redeem_code_bulk_creations (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  discount_id uuid NOT NULL,
  codes_count integer NOT NULL CHECK (codes_count >= 0),
  imported_count integer NOT NULL CHECK (imported_count >= 0),
  failed_count integer NOT NULL CHECK (failed_count >= 0),
  done boolean NOT NULL,
  -- [{ code, redeemCodeId | null, errors: [{ field, message, code }] }], in the order sent.
  codes jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, discount_id) REFERENCES base.cm__discount_codes (org_id, id) ON DELETE CASCADE,
  CHECK (codes_count = imported_count + failed_count)
);
CREATE INDEX IF NOT EXISTS cm__discount_redeem_code_bulk_creations_discount_ix ON base.cm__discount_redeem_code_bulk_creations (org_id, discount_id);

CREATE TABLE IF NOT EXISTS base.cm__discount_redeem_codes (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  discount_id uuid NOT NULL,
  code text NOT NULL CHECK (code = upper(code) AND code <> '' AND char_length(code) <= 255 AND code !~ '[\r\n]'),
  used_count integer NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  bulk_creation_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  -- Checkout's lookup by code, and the per-shop uniqueness within this table.
  UNIQUE (org_id, code),
  FOREIGN KEY (org_id, discount_id) REFERENCES base.cm__discount_codes (org_id, id) ON DELETE CASCADE
);
-- The discount's codes connection pages by id within the discount.
CREATE INDEX IF NOT EXISTS cm__discount_redeem_codes_discount_ix ON base.cm__discount_redeem_codes (org_id, discount_id, id);

-- One code per shop across both tables. The advisory lock serializes the shop's code writes (one lock per transaction and shop, however many
-- codes it writes), so a second writer of the same code sees the first's row.
CREATE OR REPLACE FUNCTION base.cm__discount_code_unique_in_shop() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.code IS NULL THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('cm__discount_code:' || NEW.org_id::text, 0));
  IF TG_TABLE_NAME = 'cm__discount_codes' THEN
    PERFORM 1 FROM base.cm__discount_redeem_codes r WHERE r.org_id = NEW.org_id AND r.code = NEW.code;
  ELSE
    PERFORM 1 FROM base.cm__discount_codes d WHERE d.org_id = NEW.org_id AND d.code = NEW.code;
  END IF;
  IF FOUND THEN
    RAISE EXCEPTION 'duplicate key value violates unique constraint "cm__discount_code_unique_in_shop"'
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'cm__discount_code_unique_in_shop', TABLE = TG_TABLE_NAME, SCHEMA = 'base';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS cm__discount_codes_code_unique_in_shop ON base.cm__discount_codes;
CREATE TRIGGER cm__discount_codes_code_unique_in_shop BEFORE INSERT OR UPDATE OF code ON base.cm__discount_codes
  FOR EACH ROW EXECUTE FUNCTION base.cm__discount_code_unique_in_shop();
DROP TRIGGER IF EXISTS cm__discount_redeem_codes_code_unique_in_shop ON base.cm__discount_redeem_codes;
CREATE TRIGGER cm__discount_redeem_codes_code_unique_in_shop BEFORE INSERT OR UPDATE OF code ON base.cm__discount_redeem_codes
  FOR EACH ROW EXECUTE FUNCTION base.cm__discount_code_unique_in_shop();

-- A code's uses stay within its discount's usage limit, as cm__discount_codes' own CHECK keeps the first code's. Raised as a check violation on
-- this table, which checkout already reads as "this code has reached its usage limit".
CREATE OR REPLACE FUNCTION base.cm__discount_redeem_code_within_limit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE lim integer;
BEGIN
  IF NEW.used_count <= OLD.used_count THEN
    RETURN NEW;
  END IF;
  SELECT d.usage_limit INTO lim FROM base.cm__discount_codes d WHERE d.org_id = NEW.org_id AND d.id = NEW.discount_id;
  IF lim IS NOT NULL AND NEW.used_count > lim THEN
    RAISE EXCEPTION 'new row for relation "cm__discount_redeem_codes" violates check constraint "cm__discount_redeem_codes_within_limit"'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'cm__discount_redeem_codes_within_limit', TABLE = 'cm__discount_redeem_codes', SCHEMA = 'base';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS cm__discount_redeem_codes_within_limit ON base.cm__discount_redeem_codes;
CREATE TRIGGER cm__discount_redeem_codes_within_limit BEFORE UPDATE OF used_count ON base.cm__discount_redeem_codes
  FOR EACH ROW EXECUTE FUNCTION base.cm__discount_redeem_code_within_limit();
COMMIT;
