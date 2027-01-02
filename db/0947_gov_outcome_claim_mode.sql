-- migrate: deploy=expand
-- 0947: Mode-filtered governance outcome outbox claim (`base.cm_gov_outcome_claim_for_mode`).
--
-- Filters pending due rows in `base.cm__gov_outcome_outbox` by originating governance mode
-- (`action_ledger` vs `base`, derived from `base.cm__gov_requests.base_request_id`) BEFORE
-- applying `LIMIT`, so a backlog of legacy Base reports cannot starve Action Ledger outcome
-- delivery (or vice versa).
--
-- Lock safety and replay safety: `CREATE OR REPLACE FUNCTION` and `REVOKE`/`GRANT` update
-- catalog metadata only, are idempotent, and are bounded by `lock_timeout = '5s'`.
SET LOCAL lock_timeout = '5s';

DO $gov_claim_mode$
DECLARE
  new_lookup boolean := to_regprocedure('base.cm_gov_outcome_claim_for_mode(uuid, timestamptz, timestamptz, bigint, uuid, text)') IS NULL;
  grantee name;
BEGIN
  CREATE OR REPLACE FUNCTION base.cm_gov_outcome_claim_for_mode(
    p_claim_id uuid,
    p_now timestamptz,
    p_leased_until timestamptz,
    p_limit bigint,
    p_org_id uuid,
    p_mode text
  )
  RETURNS TABLE (org_id uuid, request_id uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    IF p_mode IS NULL OR p_mode NOT IN ('base', 'action_ledger') THEN
      RAISE EXCEPTION 'invalid governance mode: %', coalesce(p_mode, '<null>') USING ERRCODE = '22023';
    END IF;
    PERFORM base.cm_require_org_in_scope(p_org_id);
    PERFORM base.cm_require_all_rows('base.cm__gov_outcome_outbox');
    PERFORM base.cm_require_all_rows('base.cm__gov_requests');
    RETURN QUERY
      UPDATE base.cm__gov_outcome_outbox o SET claim_id = p_claim_id, next_attempt_at = p_leased_until, updated_at = p_now
      FROM (
        SELECT d.org_id, d.request_id
        FROM base.cm__gov_outcome_outbox d
        JOIN base.cm__gov_requests r ON r.org_id = d.org_id AND r.id = d.request_id
        WHERE d.state = 'pending'
          AND d.next_attempt_at <= p_now
          AND (p_org_id IS NULL OR d.org_id = p_org_id)
          AND (
            (p_mode = 'action_ledger' AND r.base_request_id ~ '^al:[A-Za-z0-9_.-]{1,128}:[0-9a-f]{64}$')
            OR
            (p_mode = 'base' AND (r.base_request_id IS NULL OR r.base_request_id !~ '^al:[A-Za-z0-9_.-]{1,128}:[0-9a-f]{64}$'))
          )
        ORDER BY d.next_attempt_at, d.created_at
        LIMIT p_limit
        FOR UPDATE OF d SKIP LOCKED
      ) due
      WHERE o.org_id = due.org_id AND o.request_id = due.request_id
      RETURNING o.org_id, o.request_id;
  END
  $fn$;

  REVOKE ALL ON FUNCTION base.cm_gov_outcome_claim_for_mode(uuid, timestamptz, timestamptz, bigint, uuid, text) FROM PUBLIC;
  IF new_lookup THEN
    FOR grantee IN
      SELECT r.rolname
      FROM pg_catalog.pg_proc p
      CROSS JOIN LATERAL aclexplode(p.proacl) a
      JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE p.oid = 'base.cm_gov_outcome_claim_for_mode(uuid, timestamptz, timestamptz, bigint, uuid, text)'::regprocedure
        AND a.grantee <> p.proowner
    LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION base.cm_gov_outcome_claim_for_mode(uuid, timestamptz, timestamptz, bigint, uuid, text) FROM %I', grantee);
    END LOOP;
  END IF;

  FOR grantee IN
    SELECT DISTINCT r.rolname
    FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL aclexplode(c.relacl) a
    JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
    WHERE c.oid = 'base.cm__gov_keys'::regclass
      AND a.privilege_type = 'UPDATE'
      AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION base.cm_gov_outcome_claim_for_mode(uuid, timestamptz, timestamptz, bigint, uuid, text) TO %I', grantee);
  END LOOP;
END
$gov_claim_mode$;
