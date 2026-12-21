-- The row steps of 0727, 0728 and 0732 read and write these tables through the running role's row visibility. Row-level security that applies to
-- the role (the forced tenant policies of db/activation/tenant_rls.sql on the owner) hides their rows without an error: the steps would run over
-- nothing and the runner would record the file (Fable and Codex TAXREV8). Stop first, unless the role sees every row: row_security_active() is
-- false for a superuser, a role with BYPASSRLS, the owner of a table whose row-level security is not forced, and a table with none. A table not
-- created yet hides nothing. One text at the top of db/0724, the chain's first file, and of db/0727 and db/0728, with the file's name; db/0732 raises
-- the same message (legacy-money-rows.test.ts compares them).
DO $visibility$
DECLARE
  hidden text;
BEGIN
  SELECT string_agg(x.t, ', ' ORDER BY x.i) INTO hidden
    FROM unnest(ARRAY['base.cm__orders', 'base.cm__order_lines', 'base.cm__order_edits', 'base.cm__checkouts', 'base.cm__provider_events',
      'base.cm__subscription_billing_attempts', 'base.cm__refunds', 'base.cm__payment_transactions', 'base.cm__gov_requests'])
      WITH ORDINALITY AS x(t, i)
    WHERE CASE WHEN to_regclass(x.t) IS NULL THEN false ELSE row_security_active(to_regclass(x.t)) END;
  IF hidden IS NOT NULL THEN
    RAISE EXCEPTION 'db/0724 must run as a role that sees every row (superuser or BYPASSRLS); role % is subject to row-level security on %: nothing was changed',
      current_user, hidden USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$visibility$;
