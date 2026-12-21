-- migrate: no-transaction
-- migrate: deploy=expand
-- 0870: Archway Shipping, the managed label account (src/fulfillment/managed-shipping.ts).
--   * base.cm__shipping_accounts: the provider sub-account opened for a shop, one row per mode. At most one row per shop, provider and mode is not
--     disconnected. A disconnected row stays: labels bought through it are voided and audited against it. No column holds a key: the account's API
--     keys are sealed in base.cm__shop_secrets.
--   * base.cm__shipping_label_ledger: what each label cost and what was billed for it, append-only. A void is a second row with the purchase's
--     amounts negated. Labels bought with the shop's own provider key are recorded as `byok`, with no account and no fee.
--   * base.cm_preorg_shipping_account_org: the shop a provider account belongs to, for the platform webhook, which names no shop.
-- base.cm__shipping_labels has the primary key (org_id, id) and no unique key on id alone, so the ledger's foreign keys are composite. They also
-- keep a ledger row, its label and its account in one shop.
--
-- The billed amount is the carrier's cost and the platform's fee, summed by db/0866's ledger equation, which every runtime login can already execute.
--
-- Locks, for a database that is live while this runs: the foreign keys take SHARE ROW EXCLUSIVE on base.cm__shops and base.cm__shipping_labels while
-- the empty tables are made. Every index is built on a new, empty table.
SET lock_timeout = '5s';

DO $shipping$
DECLARE
  new_accounts boolean := to_regclass('base.cm__shipping_accounts') IS NULL;
  new_ledger boolean := to_regclass('base.cm__shipping_label_ledger') IS NULL;
  new_lookup boolean := to_regprocedure('base.cm_preorg_shipping_account_org(text, text, text)') IS NULL;
  grantee name;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__shipping_accounts (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    org_id uuid NOT NULL REFERENCES base.cm__shops (org_id),
    provider text NOT NULL CHECK (provider IN ('easypost_managed')),
    external_account_id text NOT NULL CHECK (length(external_account_id) BETWEEN 1 AND 200),
    mode text NOT NULL CHECK (mode IN ('test', 'live')),
    billing_mode text NOT NULL DEFAULT 'merchant_wallet' CHECK (billing_mode IN ('merchant_wallet', 'platform_consolidated')),
    markup_bps integer NOT NULL DEFAULT 0 CHECK (markup_bps BETWEEN 0 AND 5000),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'disconnected')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    disconnected_at timestamptz,
    UNIQUE (org_id, id),
    CONSTRAINT cm__shipping_accounts_disconnected_at CHECK ((status = 'disconnected') = (disconnected_at IS NOT NULL))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS cm__shipping_accounts_one_open ON base.cm__shipping_accounts (org_id, provider, mode)
    WHERE status <> 'disconnected';
  CREATE UNIQUE INDEX IF NOT EXISTS cm__shipping_accounts_external_open ON base.cm__shipping_accounts (provider, mode, external_account_id)
    WHERE status <> 'disconnected';

  CREATE TABLE IF NOT EXISTS base.cm__shipping_label_ledger (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    org_id uuid NOT NULL REFERENCES base.cm__shops (org_id),
    shipping_label_id uuid NOT NULL,
    shipping_account_id uuid,
    entry_type text NOT NULL CHECK (entry_type IN ('purchase', 'void_refund', 'carrier_adjustment')),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    carrier_cost_minor bigint NOT NULL,
    platform_fee_minor bigint NOT NULL DEFAULT 0,
    billed_minor bigint NOT NULL,
    billing_mode text NOT NULL CHECK (billing_mode IN ('byok', 'merchant_wallet', 'platform_consolidated')),
    provider_reference text CHECK (provider_reference IS NULL OR length(provider_reference) BETWEEN 1 AND 200),
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT cm__shipping_label_ledger_billed CHECK (billed_minor = base.cm_ledger_total_minor(carrier_cost_minor, 0, 0, 0, 0, 0, platform_fee_minor, 0)),
    CONSTRAINT cm__shipping_label_ledger_byok CHECK ((billing_mode = 'byok') = (shipping_account_id IS NULL)
      AND (billing_mode <> 'byok' OR platform_fee_minor = 0)),
    FOREIGN KEY (org_id, shipping_label_id) REFERENCES base.cm__shipping_labels (org_id, id),
    FOREIGN KEY (org_id, shipping_account_id) REFERENCES base.cm__shipping_accounts (org_id, id)
  );
  CREATE INDEX IF NOT EXISTS cm__shipping_label_ledger_created_idx ON base.cm__shipping_label_ledger (org_id, created_at DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS cm__shipping_label_ledger_once ON base.cm__shipping_label_ledger (org_id, shipping_label_id, entry_type)
    WHERE entry_type IN ('purchase', 'void_refund');

  CREATE OR REPLACE TRIGGER cm__shipping_label_ledger_immutable BEFORE UPDATE ON base.cm__shipping_label_ledger
    FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('id', 'org_id', 'shipping_label_id', 'shipping_account_id', 'entry_type', 'currency',
      'carrier_cost_minor', 'platform_fee_minor', 'billed_minor', 'billing_mode', 'provider_reference', 'created_at');
  CREATE OR REPLACE TRIGGER cm__shipping_label_ledger_append_only BEFORE DELETE OR TRUNCATE ON base.cm__shipping_label_ledger
    FOR EACH STATEMENT EXECUTE FUNCTION base.cm__refuse_delete();

  -- Tenant isolation is forced from the start, before db/activation/tenant_rls.sql runs.
  ALTER TABLE ONLY base.cm__shipping_accounts ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__shipping_accounts FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__shipping_accounts'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__shipping_accounts
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;
  ALTER TABLE ONLY base.cm__shipping_label_ledger ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__shipping_label_ledger FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__shipping_label_ledger'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__shipping_label_ledger
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;

  REVOKE ALL ON TABLE base.cm__shipping_accounts, base.cm__shipping_label_ledger FROM PUBLIC;
  IF new_accounts THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__shipping_accounts'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__shipping_accounts FROM %I', grantee);
    END LOOP;
  END IF;
  IF new_ledger THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__shipping_label_ledger'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__shipping_label_ledger FROM %I', grantee);
    END LOOP;
  END IF;

  -- The open account's shop. A provider reports refunds and tracking after a shop disconnects, so a disconnected account still answers when every
  -- such row names one shop; an account that names two answers none.
  CREATE OR REPLACE FUNCTION base.cm_preorg_shipping_account_org(p_provider text, p_mode text, p_external_account_id text)
  RETURNS uuid
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $fn$
  DECLARE
    found_org uuid;
    past uuid[];
  BEGIN
    PERFORM base.cm_require_all_rows('base.cm__shipping_accounts');
    SELECT a.org_id INTO found_org FROM base.cm__shipping_accounts a
      WHERE a.provider = p_provider AND a.mode = p_mode AND a.external_account_id = p_external_account_id AND a.status <> 'disconnected';
    IF FOUND THEN
      RETURN found_org;
    END IF;
    SELECT array_agg(DISTINCT a.org_id) INTO past FROM base.cm__shipping_accounts a
      WHERE a.provider = p_provider AND a.mode = p_mode AND a.external_account_id = p_external_account_id;
    RETURN CASE WHEN cardinality(past) = 1 THEN past[1] END;
  END
  $fn$;

  REVOKE ALL ON FUNCTION base.cm_preorg_shipping_account_org(text, text, text) FROM PUBLIC;
  IF new_lookup THEN
    FOR grantee IN
      SELECT r.rolname FROM pg_catalog.pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE p.oid = 'base.cm_preorg_shipping_account_org(text, text, text)'::regprocedure AND a.grantee <> p.proowner
    LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION base.cm_preorg_shipping_account_org(text, text, text) FROM %I', grantee);
    END LOOP;
  END IF;

  -- An account is disconnected, never deleted, and a ledger row is never changed: the runtime logins get no more than that needs.
  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__gov_keys'::regclass AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE base.cm__shipping_accounts TO %I', grantee);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE base.cm__shipping_label_ledger TO %I', grantee);
    EXECUTE format('GRANT EXECUTE ON FUNCTION base.cm_preorg_shipping_account_org(text, text, text) TO %I', grantee);
  END LOOP;
END
$shipping$;

RESET lock_timeout;
