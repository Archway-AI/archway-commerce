-- migrate: no-transaction
-- 0728: renewal lines that need a tax breakdown from their paid invoice, and the invoice lookup index (lane TAXCALC). Not applied outside lane
-- databases (TAXREC4 round 2, owner fact): rewritten in place so no step holds a lock that stops writers while it builds an index or writes
-- many rows. The result (schema and rows) is the one the single-transaction text gave.
--   1. The invoice lookup index is built CONCURRENTLY under a working name (SHARE UPDATE EXCLUSIVE on cm__subscription_billing_attempts: a
--      renewal's write goes on). A working index left by a stopped run is dropped CONCURRENTLY first.
--   2. One transaction (the DO block) upgrades the old Checkout-only recovery once, as before: only when the index's own name does not exist
--      yet, it puts the recurring lines in review back to pending, and gives the working index its own name (ALTER INDEX RENAME, SHARE UPDATE
--      EXCLUSIVE). The name is the mark that the upgrade ran, so a later run leaves a review staff closed alone. The UPDATE holds the row locks
--      of the review lines only (ROW EXCLUSIVE on cm__order_lines); it is the one write not done in batches, because it must commit with the mark.
--      On a later run the working index is a copy: it is dropped CONCURRENTLY.
--   3. A procedure walks cm__order_lines by its key, 500 lines a batch, and commits each: renewal lines written after 0727 with zero tax go to
--      pending, and the invoice line id is attached to a sole renewal line 0727 proved. A batch locks its lines' orders and then its lines, in key
--      order, as the shop's writers do. Each tests the line's own state, so a stopped run is
--      run again from the start.
-- Statements run one at a time with no transaction (src/db/migration-sql.ts). Each waits at most 5 s for a lock and is safe to repeat.
SET lock_timeout = '5s';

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
    RAISE EXCEPTION 'db/0728 must run as a role that sees every row (superuser or BYPASSRLS); role % is subject to row-level security on %: nothing was changed',
      current_user, hidden USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$visibility$;

DROP INDEX CONCURRENTLY IF EXISTS base.cm__billing_attempts_renewal_invoice_0728;
CREATE INDEX CONCURRENTLY cm__billing_attempts_renewal_invoice_0728 ON base.cm__subscription_billing_attempts (org_id,order_id,stripe_invoice_id)
  WHERE status='success';
DO $$
BEGIN
  IF to_regclass('base.cm__billing_attempts_renewal_invoice') IS NULL THEN
    PERFORM 1 FROM base.cm__orders o JOIN base.cm__checkouts c ON (c.org_id,c.id)=(o.org_id,o.checkout_id)
      WHERE c.mode='recurring' AND o.tax_minor>0 AND EXISTS (SELECT 1 FROM base.cm__order_lines l WHERE (l.org_id,l.order_id)=(o.org_id,o.id)
        AND l.added_by_edit_id IS NULL AND l.tax_recovery_state='review' AND l.tax_minor=0 AND l.tax_reference IS NULL AND l.edited_tax_minor IS NULL)
      ORDER BY o.org_id, o.id FOR UPDATE OF o;
    UPDATE base.cm__order_lines l SET tax_recovery_state='pending'
    FROM base.cm__orders o JOIN base.cm__checkouts c ON (c.org_id,c.id)=(o.org_id,o.checkout_id)
    WHERE (l.org_id,l.order_id)=(o.org_id,o.id) AND c.mode='recurring' AND o.tax_minor>0
      AND l.added_by_edit_id IS NULL AND l.tax_recovery_state='review' AND l.tax_minor=0
      AND l.tax_reference IS NULL AND l.edited_tax_minor IS NULL;
    ALTER INDEX base.cm__billing_attempts_renewal_invoice_0728 RENAME TO cm__billing_attempts_renewal_invoice;
  END IF;
END $$;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__billing_attempts_renewal_invoice_0728;

CREATE OR REPLACE PROCEDURE base.cm__renewal_tax_recovery_0728(batch integer DEFAULT 500)
LANGUAGE plpgsql AS $$
DECLARE
  s_org uuid := '00000000-0000-0000-0000-000000000000';
  s_id uuid := '00000000-0000-0000-0000-000000000000';
  e_org uuid;
  e_id uuid;
BEGIN
  LOOP
    SELECT b.org_id, b.id INTO e_org, e_id FROM (
      SELECT org_id, id FROM base.cm__order_lines WHERE (org_id, id) > (s_org, s_id) ORDER BY org_id, id LIMIT batch
    ) b ORDER BY b.org_id DESC, b.id DESC LIMIT 1;
    EXIT WHEN e_org IS NULL;

    -- The batch's orders first, then its lines, each in key order: the order the shop's writers lock in (an order FOR UPDATE, then its lines), so
    -- a writer waits for the batch instead of crossing it in a deadlock.
    PERFORM 1 FROM base.cm__orders o
      WHERE (o.org_id, o.id) IN (SELECT l.org_id, l.order_id FROM base.cm__order_lines l WHERE (l.org_id, l.id) > (s_org, s_id) AND (l.org_id, l.id) <= (e_org, e_id))
      ORDER BY o.org_id, o.id FOR UPDATE OF o;
    PERFORM 1 FROM base.cm__order_lines l WHERE (l.org_id, l.id) > (s_org, s_id) AND (l.org_id, l.id) <= (e_org, e_id) ORDER BY l.org_id, l.id FOR UPDATE OF l;

    -- Renewals created after 0727 ran still wrote zero line tax.
    UPDATE base.cm__order_lines l SET tax_recovery_state='pending'
    FROM base.cm__orders o JOIN base.cm__checkouts c ON (c.org_id,c.id)=(o.org_id,o.checkout_id)
    WHERE (l.org_id, l.id) > (s_org, s_id) AND (l.org_id, l.id) <= (e_org, e_id)
      AND (l.org_id,l.order_id)=(o.org_id,o.id) AND c.mode='recurring' AND o.tax_minor>0
      AND l.added_by_edit_id IS NULL AND l.tax_recovery_state IS NULL AND l.tax_minor=0
      AND l.tax_reference IS NULL AND l.edited_tax_minor IS NULL;

    -- 0727 proved the amount on a sole line with free shipping. Attach its invoice line ID without interrupting credits.
    WITH receipts AS (
      SELECT a.org_id,a.order_id,p.payload #> '{data,object}' AS invoice
      FROM base.cm__subscription_billing_attempts a
      JOIN base.cm__provider_events p ON (p.org_id,p.event_id)=(a.org_id,a.event_id)
      WHERE a.status='success' AND p.provider='stripe' AND p.type='invoice.paid' AND p.processed_at IS NOT NULL
        AND p.payload #>> '{data,object,id}'=a.stripe_invoice_id
    )
    UPDATE base.cm__order_lines l SET tax_reference=r.invoice #>> '{lines,data,0,id}'
    FROM base.cm__orders o JOIN base.cm__checkouts c ON (c.org_id,c.id)=(o.org_id,o.checkout_id)
    JOIN receipts r ON (r.org_id,r.order_id)=(o.org_id,o.id) AND r.invoice->>'id'=o.stripe_invoice_id
    WHERE (l.org_id, l.id) > (s_org, s_id) AND (l.org_id, l.id) <= (e_org, e_id)
      AND (l.org_id,l.order_id)=(o.org_id,o.id) AND c.mode='recurring' AND o.shipping_minor=0 AND o.tax_minor>0
      AND l.added_by_edit_id IS NULL AND l.tax_recovery_state='known' AND l.tax_minor=0
      AND l.tax_reference IS NULL AND l.edited_quantity IS NULL AND l.edit_discount_minor=0 AND l.edited_tax_minor=o.tax_minor
      AND jsonb_array_length(c.lines)=1 AND o.subtotal_minor=l.unit_price_minor*l.quantity AND o.total_minor=o.subtotal_minor+o.tax_minor
      AND r.invoice->>'total'=o.total_minor::text AND coalesce(r.invoice #>> '{lines,has_more}','false')='false'
      AND jsonb_array_length(r.invoice #> '{lines,data}')=1 AND nullif(r.invoice #>> '{lines,data,0,id}','') IS NOT NULL
      AND r.invoice #>> '{lines,data,0,quantity}'=l.quantity::text AND r.invoice #>> '{lines,data,0,amount}'=o.subtotal_minor::text;

    COMMIT;
    s_org := e_org;
    s_id := e_id;
    e_org := NULL;
  END LOOP;
END $$;
CALL base.cm__renewal_tax_recovery_0728();
DROP PROCEDURE IF EXISTS base.cm__renewal_tax_recovery_0728(integer);

RESET lock_timeout;
