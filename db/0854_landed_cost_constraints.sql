-- migrate: no-transaction
SET lock_timeout = '5s';

-- A same-name constraint may be left by a previous run. Compare its catalog
-- definition before trusting it, regardless of whether validation finished.
CREATE OR REPLACE FUNCTION pg_temp.cm_needs_constraint(target regclass, constraint_name text, expected text)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  actual text;
BEGIN
  SELECT regexp_replace(pg_get_constraintdef(oid, true), ' NOT VALID$', '')
    INTO actual FROM pg_constraint WHERE conrelid = target AND conname = constraint_name;
  IF NOT FOUND THEN
    RETURN true;
  END IF;
  IF actual <> expected THEN
    RAISE EXCEPTION 'Unexpected definition for %.%: %', target, constraint_name, actual;
  END IF;
  RETURN false;
END $$;

-- Keep each ADD in its own transaction, in lock order cm__shops -> cm__checkouts -> cm__orders -> cm__refunds.
-- A restart can resume at VALIDATE after a timeout without taking the stronger ADD lock again.

-- cm__shops ----------------------------------------------------------------------------------------------------------
DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__shops', 'cm_shop_landed_cost_fk',
      'FOREIGN KEY (org_id, landed_cost_provider, landed_cost_account_id) REFERENCES base.cm__landed_cost_accounts(org_id, landed_cost_provider, id)') THEN
    ALTER TABLE base.cm__shops ADD CONSTRAINT cm_shop_landed_cost_fk
      FOREIGN KEY (org_id, landed_cost_provider, landed_cost_account_id)
      REFERENCES base.cm__landed_cost_accounts (org_id, landed_cost_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__shops VALIDATE CONSTRAINT cm_shop_landed_cost_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__shops', 'cm_shop_landed_cost_pair',
      'CHECK (num_nonnulls(landed_cost_provider, landed_cost_account_id) = ANY (ARRAY[0, 2]))') THEN
    ALTER TABLE base.cm__shops ADD CONSTRAINT cm_shop_landed_cost_pair
      CHECK (num_nonnulls(landed_cost_provider, landed_cost_account_id) IN (0, 2)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__shops VALIDATE CONSTRAINT cm_shop_landed_cost_pair;

-- cm__checkouts ------------------------------------------------------------------------------------------------------
DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__checkouts', 'cm_checkout_landed_cost_fk',
      'FOREIGN KEY (org_id, landed_cost_provider, landed_cost_account_id) REFERENCES base.cm__landed_cost_accounts(org_id, landed_cost_provider, id)') THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_landed_cost_fk
      FOREIGN KEY (org_id, landed_cost_provider, landed_cost_account_id)
      REFERENCES base.cm__landed_cost_accounts (org_id, landed_cost_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_landed_cost_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__checkouts', 'cm_checkout_landed_cost_pair',
      'CHECK (num_nonnulls(landed_cost_provider, landed_cost_account_id) = ANY (ARRAY[0, 2]))') THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_landed_cost_pair
      CHECK (num_nonnulls(landed_cost_provider, landed_cost_account_id) IN (0, 2)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_landed_cost_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__checkouts', 'cm_checkout_landed_cost_mode',
      $def$CHECK (landed_cost_mode IS NULL OR (landed_cost_mode = ANY (ARRAY['ddp'::text, 'dap'::text])))$def$) THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_landed_cost_mode
      CHECK (landed_cost_mode IS NULL OR landed_cost_mode IN ('ddp', 'dap')) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_landed_cost_mode;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__checkouts', 'cm_checkout_landed_cost_nonneg',
      'CHECK (duty_minor >= 0 AND import_tax_minor >= 0 AND customs_fee_minor >= 0)') THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_landed_cost_nonneg
      CHECK (duty_minor >= 0 AND import_tax_minor >= 0 AND customs_fee_minor >= 0) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_landed_cost_nonneg;

-- I-B1: a DDP checkout takes no destination tax from the tax engine; import VAT/GST lives only in import_tax_minor.
DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__checkouts', 'cm_checkout_landed_cost_partition',
      $def$CHECK ((landed_cost_mode = 'ddp'::text) IS NOT TRUE OR COALESCE(tax_minor, 0::bigint) = 0 AND tax_mode = 'none'::text)$def$) THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_landed_cost_partition
      CHECK ((landed_cost_mode = 'ddp') IS NOT TRUE OR (coalesce(tax_minor, 0) = 0 AND tax_mode = 'none')) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_landed_cost_partition;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__checkouts', 'cm_checkout_landed_cost_zero_unless_ddp',
      $def$CHECK ((landed_cost_mode = 'ddp'::text) IS TRUE OR duty_minor = 0 AND import_tax_minor = 0 AND customs_fee_minor = 0)$def$) THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_landed_cost_zero_unless_ddp
      CHECK ((landed_cost_mode = 'ddp') IS TRUE OR (duty_minor = 0 AND import_tax_minor = 0 AND customs_fee_minor = 0)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_landed_cost_zero_unless_ddp;

-- A checkout references only a quote made for that checkout. MATCH SIMPLE: a NULL quote is not checked (cm_checkout_ddp_quoted covers DDP).
DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__checkouts', 'cm_checkout_landed_cost_quote_fk',
      'FOREIGN KEY (org_id, landed_cost_quote_id, id) REFERENCES base.cm__landed_cost_quotes(org_id, id, checkout_id)') THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_landed_cost_quote_fk
      FOREIGN KEY (org_id, landed_cost_quote_id, id)
      REFERENCES base.cm__landed_cost_quotes (org_id, id, checkout_id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_landed_cost_quote_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__checkouts', 'cm_checkout_ddp_quoted',
      $def$CHECK ((landed_cost_mode = 'ddp'::text AND status <> 'open'::text) IS NOT TRUE OR landed_cost_quote_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_ddp_quoted
      CHECK ((landed_cost_mode = 'ddp' AND status <> 'open') IS NOT TRUE OR landed_cost_quote_id IS NOT NULL) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_ddp_quoted;

-- I-B2. Keep the original total check until its replacement has validated.
DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__checkouts', 'cm_checkout_total_check',
      'CHECK (total_minor IS NULL OR total_minor = (subtotal_minor - discount_minor + COALESCE(shipping_minor, 0::bigint) + COALESCE(tax_minor, 0::bigint) + duty_minor + import_tax_minor + customs_fee_minor))') THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_total_check
      CHECK (total_minor IS NULL OR total_minor = subtotal_minor - discount_minor + coalesce(shipping_minor, 0) + coalesce(tax_minor, 0)
        + duty_minor + import_tax_minor + customs_fee_minor) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_total_check;
ALTER TABLE base.cm__checkouts DROP CONSTRAINT IF EXISTS cm__checkouts_check1;

-- cm__orders ---------------------------------------------------------------------------------------------------------
DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__orders', 'cm_order_landed_cost_fk',
      'FOREIGN KEY (org_id, landed_cost_provider, landed_cost_account_id) REFERENCES base.cm__landed_cost_accounts(org_id, landed_cost_provider, id)') THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm_order_landed_cost_fk
      FOREIGN KEY (org_id, landed_cost_provider, landed_cost_account_id)
      REFERENCES base.cm__landed_cost_accounts (org_id, landed_cost_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_order_landed_cost_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__orders', 'cm_order_landed_cost_pair',
      'CHECK (num_nonnulls(landed_cost_provider, landed_cost_account_id) = ANY (ARRAY[0, 2]))') THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm_order_landed_cost_pair
      CHECK (num_nonnulls(landed_cost_provider, landed_cost_account_id) IN (0, 2)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_order_landed_cost_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__orders', 'cm_order_landed_cost_mode',
      $def$CHECK (landed_cost_mode IS NULL OR (landed_cost_mode = ANY (ARRAY['ddp'::text, 'dap'::text])))$def$) THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm_order_landed_cost_mode
      CHECK (landed_cost_mode IS NULL OR landed_cost_mode IN ('ddp', 'dap')) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_order_landed_cost_mode;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__orders', 'cm_order_landed_cost_nonneg',
      'CHECK (duty_minor >= 0 AND import_tax_minor >= 0 AND customs_fee_minor >= 0)') THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm_order_landed_cost_nonneg
      CHECK (duty_minor >= 0 AND import_tax_minor >= 0 AND customs_fee_minor >= 0) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_order_landed_cost_nonneg;

-- I-B1 on the order. cm__orders has no tax_mode: the checkout's is checked through checkout_id by the landed_cost_partition invariant.
DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__orders', 'cm_order_landed_cost_partition',
      $def$CHECK ((landed_cost_mode = 'ddp'::text) IS NOT TRUE OR tax_minor = 0)$def$) THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm_order_landed_cost_partition
      CHECK ((landed_cost_mode = 'ddp') IS NOT TRUE OR tax_minor = 0) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_order_landed_cost_partition;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__orders', 'cm_order_landed_cost_zero_unless_ddp',
      $def$CHECK ((landed_cost_mode = 'ddp'::text) IS TRUE OR duty_minor = 0 AND import_tax_minor = 0 AND customs_fee_minor = 0)$def$) THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm_order_landed_cost_zero_unless_ddp
      CHECK ((landed_cost_mode = 'ddp') IS TRUE OR (duty_minor = 0 AND import_tax_minor = 0 AND customs_fee_minor = 0)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_order_landed_cost_zero_unless_ddp;

-- I-B2. Keep the original total check until its replacement has validated.
DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__orders', 'cm_order_total_check',
      'CHECK (total_minor = (subtotal_minor - discount_minor + shipping_minor + tax_minor + duty_minor + import_tax_minor + customs_fee_minor))') THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm_order_total_check
      CHECK (total_minor = subtotal_minor - discount_minor + shipping_minor + tax_minor
        + duty_minor + import_tax_minor + customs_fee_minor) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_order_total_check;
ALTER TABLE base.cm__orders DROP CONSTRAINT IF EXISTS cm__orders_check1;

-- cm__refunds --------------------------------------------------------------------------------------------------------
DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__refunds', 'cm_refund_landed_cost_nonneg',
      'CHECK (duty_minor >= 0 AND import_tax_minor >= 0 AND customs_fee_minor >= 0)') THEN
    ALTER TABLE base.cm__refunds ADD CONSTRAINT cm_refund_landed_cost_nonneg
      CHECK (duty_minor >= 0 AND import_tax_minor >= 0 AND customs_fee_minor >= 0) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__refunds VALIDATE CONSTRAINT cm_refund_landed_cost_nonneg;

-- Immutability (docs/payments-wave2-expansion-adr.md §2.6) ------------------------------------------------------------
-- A checkout's landed-cost route and mode freeze once the mode is chosen, like its payment route.
CREATE OR REPLACE TRIGGER cm__checkouts_landed_cost_immutable
  BEFORE UPDATE ON base.cm__checkouts FOR EACH ROW
  WHEN (OLD.landed_cost_mode IS NOT NULL AND
    (OLD.landed_cost_provider, OLD.landed_cost_account_id, OLD.landed_cost_mode) IS DISTINCT FROM
    (NEW.landed_cost_provider, NEW.landed_cost_account_id, NEW.landed_cost_mode))
  EXECUTE FUNCTION base.refuse_column_change('landed_cost_provider', 'landed_cost_account_id', 'landed_cost_mode');

-- Its quote and amounts may be replaced by a requote while it is open, and freeze once it is completed or expired.
CREATE OR REPLACE TRIGGER cm__checkouts_landed_cost_quote_immutable
  BEFORE UPDATE ON base.cm__checkouts FOR EACH ROW
  WHEN (OLD.status <> 'open' AND
    (OLD.landed_cost_quote_id, OLD.duty_minor, OLD.import_tax_minor, OLD.customs_fee_minor) IS DISTINCT FROM
    (NEW.landed_cost_quote_id, NEW.duty_minor, NEW.import_tax_minor, NEW.customs_fee_minor))
  EXECUTE FUNCTION base.refuse_column_change('landed_cost_quote_id', 'duty_minor', 'import_tax_minor', 'customs_fee_minor');

-- An order exists only after payment: every landed-cost column but the commit's results freezes once the mode is set.
CREATE OR REPLACE TRIGGER cm__orders_landed_cost_immutable
  BEFORE UPDATE ON base.cm__orders FOR EACH ROW
  WHEN (OLD.landed_cost_mode IS NOT NULL AND
    (OLD.landed_cost_provider, OLD.landed_cost_account_id, OLD.landed_cost_quote_id, OLD.landed_cost_mode,
      OLD.duty_minor, OLD.import_tax_minor, OLD.customs_fee_minor) IS DISTINCT FROM
    (NEW.landed_cost_provider, NEW.landed_cost_account_id, NEW.landed_cost_quote_id, NEW.landed_cost_mode,
      NEW.duty_minor, NEW.import_tax_minor, NEW.customs_fee_minor))
  EXECUTE FUNCTION base.refuse_column_change('landed_cost_provider', 'landed_cost_account_id', 'landed_cost_quote_id', 'landed_cost_mode',
    'duty_minor', 'import_tax_minor', 'customs_fee_minor');

-- The provider's order reference is set once, by the confirmed commit, and never changes after.
CREATE OR REPLACE TRIGGER cm__orders_landed_cost_order_ref_immutable
  BEFORE UPDATE ON base.cm__orders FOR EACH ROW
  WHEN (OLD.landed_cost_order_ref IS NOT NULL AND OLD.landed_cost_order_ref IS DISTINCT FROM NEW.landed_cost_order_ref)
  EXECUTE FUNCTION base.refuse_column_change('landed_cost_order_ref');

RESET lock_timeout;
