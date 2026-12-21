BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__payment_routing_rules (
  org_id uuid NOT NULL,
  id uuid NOT NULL,
  priority integer NOT NULL CHECK (priority BETWEEN 1 AND 1000),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 255),
  currency char(3) CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  shipping_country char(2) CHECK (shipping_country IS NULL OR shipping_country ~ '^[A-Z]{2}$'),
  billing_country char(2) CHECK (billing_country IS NULL OR billing_country ~ '^[A-Z]{2}$'),
  min_total_minor bigint CHECK (min_total_minor IS NULL OR min_total_minor >= 0),
  max_total_minor bigint CHECK (max_total_minor IS NULL OR max_total_minor >= 0),
  channel text CHECK (channel IS NULL OR channel IN ('checkout', 'mit_renewal', 'draft_order', 'agent')),
  payment_method_family text CHECK (payment_method_family IS NULL OR payment_method_family IN ('card', 'wallet', 'apm')),
  risk_tag text CHECK (risk_tag IS NULL OR length(risk_tag) BETWEEN 1 AND 64),
  product_tag text CHECK (product_tag IS NULL OR length(product_tag) BETWEEN 1 AND 64),
  on_inactive_target text NOT NULL DEFAULT 'skip_to_next' CHECK (on_inactive_target IN ('skip_to_next', 'refuse')),
  payment_provider text NOT NULL,
  provider_account_id uuid NOT NULL,
  merchant_account_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL,
  retired_at timestamptz,
  PRIMARY KEY (org_id, id),
  CHECK (min_total_minor IS NULL OR max_total_minor IS NULL OR min_total_minor <= max_total_minor),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id),
  FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
    REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS cm__payment_routing_rules_priority_ux
  ON base.cm__payment_routing_rules (org_id, priority) WHERE retired_at IS NULL;
CREATE OR REPLACE TRIGGER cm__payment_routing_rules_immutable BEFORE UPDATE ON base.cm__payment_routing_rules
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('org_id','id','priority','name','currency','shipping_country',
    'billing_country','min_total_minor','max_total_minor','channel','payment_method_family','risk_tag','product_tag',
    'on_inactive_target','payment_provider','provider_account_id','merchant_account_id','created_at','created_by');

CREATE OR REPLACE TRIGGER cm__payment_routing_rules_retired_once BEFORE UPDATE ON base.cm__payment_routing_rules
  FOR EACH ROW WHEN (OLD.retired_at IS NOT NULL) EXECUTE FUNCTION base.refuse_column_change('retired_at');

CREATE OR REPLACE FUNCTION base.cm_payment_routing_rules_cap() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM base.cm__shops WHERE org_id = NEW.org_id FOR UPDATE;
  IF (SELECT count(*) FROM base.cm__payment_routing_rules WHERE org_id = NEW.org_id AND retired_at IS NULL) >= 50 THEN
    RAISE EXCEPTION 'At most 50 active routing rules per shop' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER cm__payment_routing_rules_cap BEFORE INSERT ON base.cm__payment_routing_rules
  FOR EACH ROW WHEN (NEW.retired_at IS NULL) EXECUTE FUNCTION base.cm_payment_routing_rules_cap();

CREATE TABLE IF NOT EXISTS base.cm__payment_routing_fallbacks (
  org_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position IN (1, 2)),
  payment_provider text NOT NULL,
  provider_account_id uuid NOT NULL,
  merchant_account_id uuid NOT NULL,
  PRIMARY KEY (org_id, rule_id, position),
  UNIQUE (org_id, rule_id, merchant_account_id),
  FOREIGN KEY (org_id, rule_id) REFERENCES base.cm__payment_routing_rules (org_id, id),
  FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
    REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id)
);

CREATE OR REPLACE TRIGGER cm__payment_routing_fallbacks_immutable BEFORE UPDATE ON base.cm__payment_routing_fallbacks
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('org_id','rule_id','position','payment_provider',
    'provider_account_id','merchant_account_id');

CREATE OR REPLACE FUNCTION base.cm_payment_routing_distinct_fallback() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM base.cm__payment_routing_rules
             WHERE org_id = NEW.org_id AND id = NEW.rule_id AND merchant_account_id = NEW.merchant_account_id) THEN
    RAISE EXCEPTION 'Fallback must differ from primary MID' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER cm__payment_routing_fallbacks_distinct BEFORE INSERT ON base.cm__payment_routing_fallbacks
  FOR EACH ROW EXECUTE FUNCTION base.cm_payment_routing_distinct_fallback();

DO $$
DECLARE
  target regclass;
BEGIN
  FOREACH target IN ARRAY ARRAY[
    'base.cm__payment_routing_rules'::regclass,
    'base.cm__payment_routing_fallbacks'::regclass
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', target);
    EXECUTE format('DROP POLICY IF EXISTS tenant_org ON %s', target);
    EXECUTE format($policy$
      CREATE POLICY tenant_org ON %s
        USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
    $policy$, target);
  END LOOP;
END;
$$;

COMMIT;
