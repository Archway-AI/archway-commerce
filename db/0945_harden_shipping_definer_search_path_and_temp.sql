-- migrate: deploy=expand
-- 0945: Pin pg_temp last in search_path on functions missing it and revoke database
-- TEMPORARY privileges from PUBLIC and non-owner runtime logins.
--
-- PostgreSQL implicitly searches pg_temp before pg_catalog whenever pg_temp is omitted
-- from search_path. Appending pg_temp closes temp-schema shadowing inside the
-- SECURITY DEFINER lookup base.cm_preorg_shipping_account_org (db/0870) and the
-- fraud evaluation guard trigger base.cm__guard_fraud_evaluation (db/0855). Revoking
-- TEMPORARY on the current database from PUBLIC and runtime logins adds defense in
-- depth so runtime sessions cannot create objects in pg_temp.
--
-- Lock safety and replay safety: ALTER FUNCTION updates pg_proc metadata only and
-- REVOKE TEMPORARY updates pg_database ACL metadata only; both are idempotent and
-- bounded by lock_timeout = '5s'.
SET LOCAL lock_timeout = '5s';

ALTER FUNCTION base.cm_preorg_shipping_account_org(text, text, text)
  SET search_path = pg_catalog, pg_temp;

ALTER FUNCTION base.cm__guard_fraud_evaluation()
  SET search_path = pg_catalog, pg_temp;

DO $temp$
DECLARE
  db_name name := current_database();
  db_owner oid := (SELECT datdba FROM pg_catalog.pg_database WHERE datname = db_name);
  grantee name;
BEGIN
  IF pg_catalog.pg_has_role(current_user, db_owner, 'USAGE') THEN
    EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', db_name);
    FOR grantee IN
      SELECT DISTINCT r.rolname
      FROM pg_catalog.pg_class c
      CROSS JOIN LATERAL aclexplode(c.relacl) a
      JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__gov_keys'::regclass
        AND a.privilege_type = 'UPDATE'
        AND a.grantee <> c.relowner
        AND NOT r.rolsuper
        AND NOT starts_with(r.rolname, 'pg_')
        AND r.oid <> db_owner
    LOOP
      EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM %I', db_name, grantee);
    END LOOP;
  END IF;
END
$temp$;
