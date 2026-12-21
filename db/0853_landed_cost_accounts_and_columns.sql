-- migrate: no-transaction
SET lock_timeout = '5s';

-- A 'waive' row is the audited, terminal resolution of a failed landed-cost commit (docs/payments-wave2-expansion-adr.md §2.7 choice (b)).
-- It is append-only: no UPDATE or DELETE touches it, and no other row becomes one.
CREATE OR REPLACE FUNCTION base.cm__landed_cost_waive_append_only() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.operation = 'waive' OR (TG_OP = 'UPDATE' AND NEW.operation = 'waive') THEN
    RAISE EXCEPTION 'append_only: %.waive', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$$;

-- Publish new tables and tenant policies atomically. Each hot ALTER below commits separately.
DO $rls$
DECLARE
  target regclass;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__landed_cost_accounts (
    org_id uuid NOT NULL,
    id uuid NOT NULL,
    landed_cost_provider text NOT NULL,
    account_ref text NOT NULL,
    live boolean NOT NULL DEFAULT false,
    active boolean NOT NULL DEFAULT true,
    retired_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT cm_landed_cost_account_provider CHECK (landed_cost_provider IN ('zonos')),
    PRIMARY KEY (org_id, id),
    UNIQUE (org_id, landed_cost_provider, id),
    FOREIGN KEY (org_id)
      REFERENCES base.cm__shops (org_id)
  );

  CREATE TABLE IF NOT EXISTS base.cm__landed_cost_quotes (
    org_id uuid NOT NULL,
    id uuid NOT NULL,
    landed_cost_provider text NOT NULL,
    landed_cost_account_id uuid NOT NULL,
    checkout_id uuid NOT NULL,
    remote_quote_id text,
    incoterm text NOT NULL,
    currency char(3) NOT NULL,
    duty_minor bigint NOT NULL,
    import_tax_minor bigint NOT NULL,
    customs_fee_minor bigint NOT NULL,
    line_snapshot jsonb NOT NULL,
    guaranteed boolean NOT NULL DEFAULT false,
    expires_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT cm_landed_cost_quote_incoterm CHECK (incoterm IN ('DDP', 'DAP')),
    CONSTRAINT cm_landed_cost_quote_amounts CHECK (duty_minor >= 0 AND import_tax_minor >= 0 AND customs_fee_minor >= 0),
    PRIMARY KEY (org_id, id),
    -- Target of cm_checkout_landed_cost_quote_fk (db/0854): a checkout references only a quote made for that checkout.
    CONSTRAINT cm_landed_cost_quote_checkout_ux UNIQUE (org_id, id, checkout_id),
    FOREIGN KEY (org_id, landed_cost_provider, landed_cost_account_id)
      REFERENCES base.cm__landed_cost_accounts (org_id, landed_cost_provider, id),
    FOREIGN KEY (org_id, checkout_id)
      REFERENCES base.cm__checkouts (org_id, id)
  );

  CREATE INDEX IF NOT EXISTS cm_landed_cost_quote_checkout_ix
    ON base.cm__landed_cost_quotes (org_id, checkout_id);

  CREATE TABLE IF NOT EXISTS base.cm__landed_cost_operations (
    org_id uuid NOT NULL,
    landed_cost_provider text NOT NULL,
    landed_cost_account_id uuid NOT NULL,
    operation_key text NOT NULL,
    operation text NOT NULL,
    request_digest text NOT NULL,
    state text NOT NULL,
    remote_id text,
    order_id uuid,
    attempt_fence integer NOT NULL DEFAULT 1,
    lease_until timestamptz,
    next_due_at timestamptz,
    last_error_code text,
    -- Audit of the terminal 'waive' resolution. All four are set exactly on 'waive' rows.
    waived_by text,
    waive_reason text,
    waive_refund_id uuid,
    dap_disclosed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT cm_landed_cost_op_state CHECK (state IN ('prepared', 'sent', 'confirmed', 'refused', 'unknown')),
    CONSTRAINT cm_landed_cost_op_kind CHECK (operation IN ('quote', 'commit', 'cancel', 'drawback', 'waive')),
    -- 'waive' is local and terminal: no provider call, born confirmed, always about one order.
    CONSTRAINT cm_landed_cost_op_waive_local CHECK (operation <> 'waive' OR (state = 'confirmed' AND order_id IS NOT NULL AND remote_id IS NULL)),
    -- A waive names a person and a reason, each with a character that is not whitespace (btrim alone keeps tabs and newlines).
    -- Any other row carries none of the four, not even a blank string.
    CONSTRAINT cm_landed_cost_op_waive_audit CHECK (
      num_nonnulls(CASE WHEN waived_by ~ '\S' THEN waived_by END, CASE WHEN waive_reason ~ '\S' THEN waive_reason END, waive_refund_id, dap_disclosed_at)
        = CASE WHEN operation = 'waive' THEN 4 ELSE 0 END
      AND (operation = 'waive' OR (waived_by IS NULL AND waive_reason IS NULL))),
    PRIMARY KEY (org_id, landed_cost_provider, landed_cost_account_id, operation_key),
    FOREIGN KEY (org_id, landed_cost_provider, landed_cost_account_id)
      REFERENCES base.cm__landed_cost_accounts (org_id, landed_cost_provider, id),
    FOREIGN KEY (org_id, order_id)
      REFERENCES base.cm__orders (org_id, id),
    -- The waive's refund belongs to the same order (cm__refunds has UNIQUE (org_id, order_id, id)).
    CONSTRAINT cm_landed_cost_op_waive_refund_fk FOREIGN KEY (org_id, order_id, waive_refund_id)
      REFERENCES base.cm__refunds (org_id, order_id, id)
  );

  CREATE INDEX IF NOT EXISTS cm_landed_cost_op_order_ix
    ON base.cm__landed_cost_operations (org_id, order_id);

  -- At most one waive per order.
  CREATE UNIQUE INDEX IF NOT EXISTS cm_landed_cost_op_waive_once
    ON base.cm__landed_cost_operations (org_id, order_id) WHERE operation = 'waive';

  CREATE OR REPLACE TRIGGER cm__landed_cost_operations_waive_append_only
    BEFORE UPDATE OR DELETE ON base.cm__landed_cost_operations FOR EACH ROW
    EXECUTE FUNCTION base.cm__landed_cost_waive_append_only();

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class
    WHERE oid IN ('base.cm__orders'::regclass, 'base.cm__products'::regclass) AND relforcerowsecurity
  ) THEN
    FOREACH target IN ARRAY ARRAY[
      'base.cm__landed_cost_accounts'::regclass,
      'base.cm__landed_cost_quotes'::regclass,
      'base.cm__landed_cost_operations'::regclass
    ] LOOP
      EXECUTE format('ALTER TABLE ONLY %s ENABLE ROW LEVEL SECURITY', target);
      EXECUTE format('ALTER TABLE ONLY %s FORCE ROW LEVEL SECURITY', target);
      IF NOT EXISTS (SELECT FROM pg_catalog.pg_policy WHERE polrelid = target AND polname = 'tenant_org') THEN
        EXECUTE format($policy$
          CREATE POLICY tenant_org ON %s
            USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
            WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        $policy$, target);
      END IF;
    END LOOP;
  END IF;
END;
$rls$;

-- Existing tables: nullable or constant-default columns only (constraints follow in db/0854), one ALTER per table,
-- in lock order cm__shops -> cm__checkouts -> cm__orders -> cm__refunds.
ALTER TABLE base.cm__shops
  ADD COLUMN IF NOT EXISTS landed_cost_provider text,
  ADD COLUMN IF NOT EXISTS landed_cost_account_id uuid;

ALTER TABLE base.cm__checkouts
  ADD COLUMN IF NOT EXISTS landed_cost_provider text,
  ADD COLUMN IF NOT EXISTS landed_cost_account_id uuid,
  ADD COLUMN IF NOT EXISTS landed_cost_quote_id uuid,
  ADD COLUMN IF NOT EXISTS landed_cost_mode text,
  ADD COLUMN IF NOT EXISTS duty_minor bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS import_tax_minor bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS customs_fee_minor bigint NOT NULL DEFAULT 0;

ALTER TABLE base.cm__orders
  ADD COLUMN IF NOT EXISTS landed_cost_provider text,
  ADD COLUMN IF NOT EXISTS landed_cost_account_id uuid,
  ADD COLUMN IF NOT EXISTS landed_cost_quote_id uuid,
  ADD COLUMN IF NOT EXISTS landed_cost_mode text,
  ADD COLUMN IF NOT EXISTS duty_minor bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS import_tax_minor bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS customs_fee_minor bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS landed_cost_order_ref text,
  ADD COLUMN IF NOT EXISTS landed_cost_guaranteed boolean NOT NULL DEFAULT false;

ALTER TABLE base.cm__refunds
  ADD COLUMN IF NOT EXISTS duty_minor bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS import_tax_minor bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS customs_fee_minor bigint NOT NULL DEFAULT 0;

RESET lock_timeout;
