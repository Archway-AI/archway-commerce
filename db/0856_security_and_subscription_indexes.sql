-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';

-- base.cm_preorg_domain_owner(text) (0844) is refused to PUBLIC now rather than at activation, as 0849 does for its lookup. EXECUTE goes to the
-- serving logins in the same statement: every role holding UPDATE on cm__gov_keys. db/activation/grant_app_role.sql still grants it to each
-- serving login and db/activation/revoke_public_lookups.sql still lists it.
DO $lookup$
DECLARE
  grantee name;
BEGIN
  REVOKE EXECUTE ON FUNCTION base.cm_preorg_domain_owner(text) FROM PUBLIC;
  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__gov_keys'::regclass AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION base.cm_preorg_domain_owner(text) TO %I', grantee);
  END LOOP;
END
$lookup$;

-- IF NOT EXISTS alone silently accepts a wrong definition or an interrupted build. Move only failed builds aside for concurrent removal (as in 0838).
DO $repair$
DECLARE
  spec record;
  idx regclass;
  staged regclass;
BEGIN
  FOR spec IN SELECT * FROM (VALUES
    ('cm__subscription_contracts_origin_order_ix', 'cm__subscription_contracts', 'org_id, origin_order_id, legacy_id DESC',
      $p$origin_order_id IS NOT NULL$p$),
    ('cm__subscription_contracts_mit_due_ix', 'cm__subscription_contracts', 'org_id, next_billing_at, id',
      $p$billing_engine = 'archway_mit'::text AND status = 'active'::text AND next_billing_at IS NOT NULL$p$),
    ('cm__cycle_charges_mit_sent_lease_ix', 'cm__subscription_cycle_charges', 'org_id, lease_until',
      $p$billing_engine = 'archway_mit'::text AND claim_state = 'sent'::text AND lease_until IS NOT NULL$p$)
  ) AS expected(name, tbl, keys, predicate) LOOP
    idx := to_regclass('base.' || spec.name);
    staged := to_regclass('base.' || spec.name || '_invalid');
    IF staged IS NOT NULL AND (idx IS NOT NULL OR EXISTS (
      SELECT FROM pg_index WHERE indexrelid = staged AND indisvalid AND indisready
    )) THEN
      RAISE EXCEPTION 'Unexpected index in repair slot %', staged;
    END IF;
    IF coalesce(idx, staged) IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT FROM pg_index
        WHERE indexrelid = coalesce(idx, staged) AND indrelid = ('base.' || spec.tbl)::regclass
          AND NOT indisunique
          AND strpos(pg_get_indexdef(indexrelid), ' USING btree (' || spec.keys || ')') > 0
          AND coalesce(pg_get_expr(indpred, indrelid, true), '') = spec.predicate
      ) THEN
        RAISE EXCEPTION 'Unexpected definition for %', coalesce(idx, staged);
      END IF;
      IF EXISTS (SELECT FROM pg_index WHERE indexrelid = idx AND indisvalid AND indisready) THEN
        CONTINUE;
      END IF;
      IF idx IS NOT NULL THEN
        EXECUTE format('ALTER INDEX base.%I RENAME TO %I', spec.name, spec.name || '_invalid');
      END IF;
    END IF;
  END LOOP;
END $repair$;

DROP INDEX CONCURRENTLY IF EXISTS base.cm__subscription_contracts_origin_order_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__subscription_contracts_mit_due_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__cycle_charges_mit_sent_lease_ix_invalid;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__subscription_contracts_origin_order_ix
  ON base.cm__subscription_contracts (org_id, origin_order_id, legacy_id DESC)
  WHERE origin_order_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__subscription_contracts_mit_due_ix
  ON base.cm__subscription_contracts (org_id, next_billing_at, id)
  WHERE billing_engine = 'archway_mit' AND status = 'active' AND next_billing_at IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__cycle_charges_mit_sent_lease_ix
  ON base.cm__subscription_cycle_charges (org_id, lease_until)
  WHERE billing_engine = 'archway_mit' AND claim_state = 'sent' AND lease_until IS NOT NULL;

RESET lock_timeout;
