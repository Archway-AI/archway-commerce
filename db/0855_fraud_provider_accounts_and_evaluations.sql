-- migrate: no-transaction
SET lock_timeout = '5s';

-- Payments Wave 2 Track C (docs/payments-wave2-expansion-adr.md §3.5): fraud provider accounts, evaluations and outbound operations,
-- and the frozen fraud route on shops and checkouts. Evaluations reuse cm__order_risk_assessments for levels and cm__fulfillment_holds
-- for gate holds; nothing here stores PII (§3.6).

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

-- The evaluation row is its own audit record. Identity, the snapshotted hold_until_decision and a set override never change; overridden
-- and cancelled are terminal; the revision never goes back; a terminal guarantee (won, lost) never regresses; order, case and claim links
-- are written once.
CREATE OR REPLACE FUNCTION base.cm__guard_fraud_evaluation() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF (OLD.org_id, OLD.id, OLD.fraud_provider, OLD.fraud_account_id, OLD.mode, OLD.idempotency_key, OLD.hold_until_decision, OLD.created_at)
      IS DISTINCT FROM
     (NEW.org_id, NEW.id, NEW.fraud_provider, NEW.fraud_account_id, NEW.mode, NEW.idempotency_key, NEW.hold_until_decision, NEW.created_at) THEN
    RAISE EXCEPTION 'immutable_column: %.identity', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD.checkout_id IS NOT NULL AND NEW.checkout_id IS DISTINCT FROM OLD.checkout_id)
      OR (OLD.order_id IS NOT NULL AND NEW.order_id IS DISTINCT FROM OLD.order_id)
      OR (OLD.provider_case_id IS NOT NULL AND NEW.provider_case_id IS DISTINCT FROM OLD.provider_case_id)
      OR (OLD.claim_id IS NOT NULL AND NEW.claim_id IS DISTINCT FROM OLD.claim_id) THEN
    RAISE EXCEPTION 'immutable_column: %.link', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state IN ('overridden', 'cancelled') AND NEW.state IS DISTINCT FROM OLD.state THEN
    RAISE EXCEPTION 'immutable_column: %.state', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.overridden_at IS NOT NULL AND (OLD.override_actor, OLD.override_reason, OLD.overridden_at)
      IS DISTINCT FROM (NEW.override_actor, NEW.override_reason, NEW.overridden_at) THEN
    RAISE EXCEPTION 'immutable_column: %.override', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.revision < OLD.revision OR (NEW.state IS DISTINCT FROM OLD.state AND NEW.revision <= OLD.revision) THEN
    RAISE EXCEPTION 'immutable_column: %.revision', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.guarantee IN ('won', 'lost') AND NEW.guarantee IS DISTINCT FROM OLD.guarantee THEN
    RAISE EXCEPTION 'immutable_column: %.guarantee', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- Publish new tables and tenant policies atomically. Each hot ALTER below commits separately.
DO $rls$
DECLARE
  target regclass;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__fraud_accounts (
    org_id uuid NOT NULL,
    id uuid NOT NULL,
    fraud_provider text NOT NULL,
    account_ref text NOT NULL,
    live boolean NOT NULL DEFAULT false,
    active boolean NOT NULL DEFAULT true,
    retired_at timestamptz,
    guarantee_enabled boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT cm_fraud_account_provider CHECK (fraud_provider IN ('signifyd', 'nofraud')),
    PRIMARY KEY (org_id, id),
    UNIQUE (org_id, fraud_provider, id),
    FOREIGN KEY (org_id)
      REFERENCES base.cm__shops (org_id)
  );

  CREATE OR REPLACE TRIGGER cm__fraud_accounts_immutable
    BEFORE UPDATE ON base.cm__fraud_accounts FOR EACH ROW
    EXECUTE FUNCTION base.refuse_column_change('org_id', 'id', 'fraud_provider', 'account_ref', 'live');

  CREATE UNIQUE INDEX IF NOT EXISTS cm_fraud_active_account
    ON base.cm__fraud_accounts (org_id, fraud_provider, live) WHERE retired_at IS NULL;

  CREATE TABLE IF NOT EXISTS base.cm__fraud_evaluations (
    org_id uuid NOT NULL,
    id uuid NOT NULL,
    fraud_provider text NOT NULL,
    fraud_account_id uuid NOT NULL,
    checkout_id uuid,
    order_id uuid,
    risk_assessment_id uuid,
    mode text NOT NULL,
    state text NOT NULL,
    idempotency_key text NOT NULL,
    provider_case_id text,
    decision text,
    guarantee text,
    score integer,
    reason_codes text[] NOT NULL DEFAULT '{}',
    revision integer NOT NULL DEFAULT 0,
    -- Decision series (Signifyd decision.createdAt, NoFraud updated_at). Claims keep their own series below.
    provider_revision text,
    claim_id text,
    claim_revision text,
    hold_applied boolean NOT NULL DEFAULT false,
    decided_at timestamptz,
    -- Snapshotted from the shop's fraud.holdUntilDecision when the evaluation is created; never updated (§3.3).
    hold_until_decision boolean NOT NULL,
    -- Audited operator override (§3.3). Set exactly when state = 'overridden', and absent otherwise.
    override_actor text,
    override_reason text,
    overridden_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT cm_fraud_eval_mode CHECK (mode IN ('pre_auth', 'post_auth')),
    CONSTRAINT cm_fraud_eval_state CHECK (state IN ('queued', 'submitted', 'decided', 'failed', 'cancelled', 'overridden')),
    CONSTRAINT cm_fraud_eval_override_audit CHECK (
      (state = 'overridden' AND override_actor IS NOT NULL AND btrim(override_actor) <> ''
        AND override_reason IS NOT NULL AND btrim(override_reason) <> '' AND overridden_at IS NOT NULL)
      OR (state <> 'overridden' AND override_actor IS NULL AND override_reason IS NULL AND overridden_at IS NULL)),
    CONSTRAINT cm_fraud_eval_decision CHECK (decision IS NULL OR decision IN ('approve', 'review', 'decline')),
    CONSTRAINT cm_fraud_eval_decided CHECK (state <> 'decided' OR (decision IS NOT NULL AND decided_at IS NOT NULL)),
    CONSTRAINT cm_fraud_eval_guarantee CHECK (guarantee IS NULL OR guarantee IN ('pending', 'approved', 'declined', 'submitted', 'won', 'lost')),
    CONSTRAINT cm_fraud_eval_subject CHECK (checkout_id IS NOT NULL OR order_id IS NOT NULL),
    CONSTRAINT cm_fraud_eval_post_auth_order CHECK (mode <> 'post_auth' OR order_id IS NOT NULL),
    CONSTRAINT cm_fraud_eval_reasons CHECK (cardinality(reason_codes) <= 32),
    -- Every element matches [A-Za-z0-9_.:-]+. The comma count proves no element holds a comma or is NULL
    -- (array_to_string skips NULLs), so the joined string maps back to the array exactly.
    CONSTRAINT cm_fraud_eval_reason_format CHECK (
      array_to_string(reason_codes, ',') ~ '^([A-Za-z0-9_.:-]+(,[A-Za-z0-9_.:-]+)*)?$'
      AND length(array_to_string(reason_codes, ',')) - length(replace(array_to_string(reason_codes, ','), ',', ''))
          = greatest(cardinality(reason_codes) - 1, 0)),
    PRIMARY KEY (org_id, id),
    UNIQUE (org_id, fraud_account_id, idempotency_key),
    FOREIGN KEY (org_id, fraud_provider, fraud_account_id)
      REFERENCES base.cm__fraud_accounts (org_id, fraud_provider, id),
    FOREIGN KEY (org_id, order_id)
      REFERENCES base.cm__orders (org_id, id),
    FOREIGN KEY (org_id, checkout_id)
      REFERENCES base.cm__checkouts (org_id, id),
    FOREIGN KEY (org_id, risk_assessment_id)
      REFERENCES base.cm__order_risk_assessments (org_id, id)
  );

  CREATE UNIQUE INDEX IF NOT EXISTS cm_fraud_eval_case_ux
    ON base.cm__fraud_evaluations (org_id, fraud_account_id, provider_case_id) WHERE provider_case_id IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS cm_fraud_eval_order_post_ux
    ON base.cm__fraud_evaluations (org_id, fraud_account_id, order_id) WHERE mode = 'post_auth' AND order_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS cm_fraud_eval_due_ix
    ON base.cm__fraud_evaluations (org_id, state, updated_at) WHERE state IN ('queued', 'submitted');
  -- fraudGate(tx, order) lookup.
  CREATE INDEX IF NOT EXISTS cm_fraud_eval_order_ix
    ON base.cm__fraud_evaluations (org_id, order_id) WHERE order_id IS NOT NULL;

  CREATE OR REPLACE TRIGGER cm__fraud_evaluations_guard
    BEFORE UPDATE ON base.cm__fraud_evaluations FOR EACH ROW
    EXECUTE FUNCTION base.cm__guard_fraud_evaluation();
  CREATE OR REPLACE TRIGGER cm__fraud_evaluations_append_only
    BEFORE DELETE OR TRUNCATE ON base.cm__fraud_evaluations
    FOR EACH STATEMENT EXECUTE FUNCTION base.cm__refuse_delete();

  CREATE TABLE IF NOT EXISTS base.cm__fraud_operations (
    org_id uuid NOT NULL,
    fraud_provider text NOT NULL,
    fraud_account_id uuid NOT NULL,
    operation_key text NOT NULL,
    operation text NOT NULL,
    request_digest text NOT NULL,
    state text NOT NULL,
    remote_id text,
    evaluation_id uuid,
    attempt_fence integer NOT NULL DEFAULT 1,
    lease_until timestamptz,
    next_due_at timestamptz,
    last_error_code text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT cm_fraud_op_state CHECK (state IN ('prepared', 'sent', 'confirmed', 'refused', 'unknown')),
    CONSTRAINT cm_fraud_op_kind CHECK (operation IN ('pre_auth', 'sale', 'fulfillment', 'return', 'cancellation', 'claim', 'retrieve', 'erasure')),
    PRIMARY KEY (org_id, fraud_provider, fraud_account_id, operation_key),
    FOREIGN KEY (org_id, fraud_provider, fraud_account_id)
      REFERENCES base.cm__fraud_accounts (org_id, fraud_provider, id),
    FOREIGN KEY (org_id, evaluation_id)
      REFERENCES base.cm__fraud_evaluations (org_id, id)
  );

  CREATE INDEX IF NOT EXISTS cm_fraud_op_due_ix
    ON base.cm__fraud_operations (org_id, next_due_at) WHERE state IN ('prepared', 'unknown');

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class
    WHERE oid IN ('base.cm__orders'::regclass, 'base.cm__products'::regclass) AND relforcerowsecurity
  ) THEN
    FOREACH target IN ARRAY ARRAY[
      'base.cm__fraud_accounts'::regclass,
      'base.cm__fraud_evaluations'::regclass,
      'base.cm__fraud_operations'::regclass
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

-- Existing tables, in lock order: shops, then checkouts. Columns only; constraints follow NOT VALID + VALIDATE.
ALTER TABLE base.cm__shops
  ADD COLUMN IF NOT EXISTS fraud_provider text,
  ADD COLUMN IF NOT EXISTS fraud_account_id uuid;

ALTER TABLE base.cm__checkouts
  ADD COLUMN IF NOT EXISTS fraud_provider text,
  ADD COLUMN IF NOT EXISTS fraud_account_id uuid;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__shops', 'cm_shop_fraud_fk',
      'FOREIGN KEY (org_id, fraud_provider, fraud_account_id) REFERENCES base.cm__fraud_accounts(org_id, fraud_provider, id)') THEN
    ALTER TABLE base.cm__shops ADD CONSTRAINT cm_shop_fraud_fk
      FOREIGN KEY (org_id, fraud_provider, fraud_account_id)
      REFERENCES base.cm__fraud_accounts (org_id, fraud_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__shops VALIDATE CONSTRAINT cm_shop_fraud_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__shops', 'cm_shop_fraud_pair',
      'CHECK (num_nonnulls(fraud_provider, fraud_account_id) = ANY (ARRAY[0, 2]))') THEN
    ALTER TABLE base.cm__shops ADD CONSTRAINT cm_shop_fraud_pair
      CHECK (num_nonnulls(fraud_provider, fraud_account_id) IN (0, 2)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__shops VALIDATE CONSTRAINT cm_shop_fraud_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__shops', 'cm_shop_fraud_provider',
      'CHECK (fraud_provider = ANY (ARRAY[''signifyd''::text, ''nofraud''::text]))') THEN
    ALTER TABLE base.cm__shops ADD CONSTRAINT cm_shop_fraud_provider
      CHECK (fraud_provider IN ('signifyd', 'nofraud')) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__shops VALIDATE CONSTRAINT cm_shop_fraud_provider;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__checkouts', 'cm_checkout_fraud_fk',
      'FOREIGN KEY (org_id, fraud_provider, fraud_account_id) REFERENCES base.cm__fraud_accounts(org_id, fraud_provider, id)') THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_fraud_fk
      FOREIGN KEY (org_id, fraud_provider, fraud_account_id)
      REFERENCES base.cm__fraud_accounts (org_id, fraud_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_fraud_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__checkouts', 'cm_checkout_fraud_pair',
      'CHECK (num_nonnulls(fraud_provider, fraud_account_id) = ANY (ARRAY[0, 2]))') THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_fraud_pair
      CHECK (num_nonnulls(fraud_provider, fraud_account_id) IN (0, 2)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_fraud_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__checkouts', 'cm_checkout_fraud_provider',
      'CHECK (fraud_provider = ANY (ARRAY[''signifyd''::text, ''nofraud''::text]))') THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_fraud_provider
      CHECK (fraud_provider IN ('signifyd', 'nofraud')) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_fraud_provider;

-- The checkout snapshot freezes its fraud route like its payment route (§3.3 device fingerprinting): the CSP cannot change mid-session.
CREATE OR REPLACE TRIGGER cm__checkouts_fraud_immutable
  BEFORE UPDATE ON base.cm__checkouts FOR EACH ROW
  WHEN (OLD.fraud_provider IS NOT NULL AND
    (OLD.fraud_provider, OLD.fraud_account_id) IS DISTINCT FROM (NEW.fraud_provider, NEW.fraud_account_id))
  EXECUTE FUNCTION base.refuse_column_change('fraud_provider', 'fraud_account_id');

RESET lock_timeout;
