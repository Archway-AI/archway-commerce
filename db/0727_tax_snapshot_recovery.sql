-- migrate: no-transaction
-- 0727: cm__order_lines.tax_recovery_state, its index, and the recovery of the paid tax of older lines without rewriting the placed line (lane
-- TAXCALC). Not applied outside lane databases (TAXREC4 round 2, owner fact): rewritten in place so no step holds a lock that stops writers
-- while it reads or writes many rows. The result (schema and recovered rows) is the one the single-transaction text gave.
--   1. The column, nullable with no default: catalogue only, ACCESS EXCLUSIVE for an instant. Its CHECK NOT VALID (an instant), then validated by
--      its own statement under SHARE UPDATE EXCLUSIVE (reads and writes go on). The name is the one the inline CHECK got.
--   2. The backfill: a procedure walks cm__order_lines by its key (org_id, id), 500 lines a batch, runs the five steps on the batch in their
--      order, and commits. Each step reads and writes only the batch's lines (it reads other lines, orders, checkouts, edits and events), and
--      each tests the line's own state first (NULL to pending, pending to known), so a batch gives what the whole-table step gave, and a stopped
--      run is run again from the start. A batch locks its lines' orders and then its lines, each in key order (the order the shop's writers lock in, so
--      neither waits on the other in a cycle), and holds those row locks (ROW EXCLUSIVE on the tables) for one batch.
--   3. The partial index on pending lines, built CONCURRENTLY over the finished rows (SHARE UPDATE EXCLUSIVE: reads and writes go on). An index
--      a stopped build left invalid is renamed (SHARE UPDATE EXCLUSIVE) and dropped CONCURRENTLY first; a valid one is kept.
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
    RAISE EXCEPTION 'db/0727 must run as a role that sees every row (superuser or BYPASSRLS); role % is subject to row-level security on %: nothing was changed',
      current_user, hidden USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$visibility$;

ALTER TABLE base.cm__order_lines ADD COLUMN IF NOT EXISTS tax_recovery_state text;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__order_lines'::regclass AND conname = 'cm__order_lines_tax_recovery_state_check') THEN
    ALTER TABLE base.cm__order_lines ADD CONSTRAINT cm__order_lines_tax_recovery_state_check
      CHECK (tax_recovery_state IN ('known','pending','review')) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__order_lines VALIDATE CONSTRAINT cm__order_lines_tax_recovery_state_check;

CREATE OR REPLACE PROCEDURE base.cm__tax_snapshot_recovery_0727(batch integer DEFAULT 500)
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

    -- The placed line is immutable. Recover the amount used for edits and returns without rewriting the sale.
    UPDATE base.cm__order_lines l SET tax_recovery_state = 'pending'
    FROM base.cm__orders o
    WHERE (l.org_id, l.id) > (s_org, s_id) AND (l.org_id, l.id) <= (e_org, e_id)
      AND (o.org_id,o.id) = (l.org_id,l.order_id)
      AND l.tax_recovery_state IS NULL AND l.tax_minor = 0 AND l.edited_tax_minor IS NULL AND l.tax_reference IS NULL
      AND ((o.draft_order_id IS NOT NULL AND o.tax_minor - coalesce(o.shipping_tax_minor, 0) > 0 AND l.added_by_edit_id IS NULL)
        OR EXISTS (SELECT 1 FROM base.cm__order_edits e
          WHERE (e.org_id,e.id,e.order_id) = (l.org_id,l.added_by_edit_id,l.order_id)
            AND (e.tax_difference_minor <> 0 OR e.tax_calculation_id IS NOT NULL)));

    -- Automatic Checkout previously kept the combined order tax and discarded the merchandise breakdown: no calculation, or (TAXREV5 P1 2: the
    -- checkout writer before m1/v1 saved only the calculation's id, not its lines) no placed line of the order carries tax. Only the tax charged
    -- on the merchandise counts: the order's tax less its stored shipping tax (TAXREV6 P2 2: an order whose only tax is shipping's has lines whose
    -- 0 is their tax). The same test as src/orders/state.ts unsetLineTaxOwed, which the engine and the sweep run.
    UPDATE base.cm__order_lines l SET tax_recovery_state = 'pending'
    FROM base.cm__orders o JOIN base.cm__checkouts c ON (c.org_id,c.id) = (o.org_id,o.checkout_id)
    WHERE (l.org_id, l.id) > (s_org, s_id) AND (l.org_id, l.id) <= (e_org, e_id)
      AND (o.org_id,o.id) = (l.org_id,l.order_id) AND o.tax_minor - coalesce(o.shipping_tax_minor, 0) > 0
      AND (c.tax_calculation_id IS NULL OR NOT EXISTS (SELECT 1 FROM base.cm__order_lines placed WHERE placed.org_id = l.org_id
        AND placed.order_id = l.order_id AND placed.added_by_edit_id IS NULL AND placed.tax_minor <> 0))
      AND l.added_by_edit_id IS NULL AND l.tax_recovery_state IS NULL
      AND l.tax_minor = 0 AND l.edited_tax_minor IS NULL AND l.tax_reference IS NULL;

    WITH single_line AS (
      SELECT l.org_id,l.id,o.tax_minor,o.shipping_minor,o.stripe_checkout_session_id
      FROM base.cm__order_lines l JOIN base.cm__orders o ON (o.org_id,o.id)=(l.org_id,l.order_id)
      WHERE (l.org_id, l.id) > (s_org, s_id) AND (l.org_id, l.id) <= (e_org, e_id)
        AND l.tax_recovery_state='pending' AND l.added_by_edit_id IS NULL AND o.checkout_id IS NOT NULL
        AND l.edited_quantity IS NULL AND l.edit_discount_minor=0 AND o.tax_minor > 0
        AND NOT EXISTS (SELECT 1 FROM base.cm__order_lines other WHERE (other.org_id,other.order_id)=(l.org_id,l.order_id)
          AND other.id<>l.id AND other.added_by_edit_id IS NULL)
    ), shipping AS (
      SELECT l.org_id,l.id,l.tax_minor,l.shipping_minor,
        min((p.payload #>> '{data,object,shipping_cost,amount_tax}')::numeric) AS min_tax,
        max((p.payload #>> '{data,object,shipping_cost,amount_tax}')::numeric) AS max_tax
      FROM single_line l LEFT JOIN base.cm__provider_events p ON p.org_id=l.org_id AND p.provider='stripe'
        AND p.type IN ('checkout.session.completed','checkout.session.async_payment_succeeded') AND p.processed_at IS NOT NULL
        AND p.payload #>> '{data,object,id}' = l.stripe_checkout_session_id
        AND p.payload #>> '{data,object,total_details,amount_tax}' = l.tax_minor::text
        AND p.payload #>> '{data,object,shipping_cost,amount_subtotal}' = l.shipping_minor::text
        AND p.payload #>> '{data,object,shipping_cost,amount_tax}' ~ '^[0-9]+$'
      GROUP BY l.org_id,l.id,l.tax_minor,l.shipping_minor
    )
    UPDATE base.cm__order_lines l SET tax_recovery_state='known',
      edited_tax_minor=s.tax_minor-CASE WHEN s.shipping_minor=0 THEN 0 ELSE s.min_tax::bigint END
    FROM shipping s WHERE (s.org_id,s.id)=(l.org_id,l.id)
      AND (s.shipping_minor=0 OR (s.min_tax=s.max_tax AND s.min_tax BETWEEN 0 AND s.tax_minor));

    UPDATE base.cm__order_lines l SET tax_recovery_state = 'known', edited_tax_minor = o.tax_minor,
      tax_reference = CASE WHEN o.tax_calculation_id IS NOT NULL THEN 'line-0' END
    FROM base.cm__orders o
    WHERE (l.org_id, l.id) > (s_org, s_id) AND (l.org_id, l.id) <= (e_org, e_id)
      AND (o.org_id,o.id) = (l.org_id,l.order_id) AND o.draft_order_id IS NOT NULL
      AND l.tax_recovery_state = 'pending' AND l.added_by_edit_id IS NULL AND l.edited_quantity IS NULL
      AND l.edit_discount_minor = 0 AND o.shipping_minor = 0 AND o.tax_minor > 0
      AND NOT EXISTS (SELECT 1 FROM base.cm__order_lines other
        WHERE (other.org_id,other.order_id) = (l.org_id,l.order_id) AND other.added_by_edit_id IS NULL AND other.id <> l.id);

    UPDATE base.cm__order_lines l SET tax_recovery_state = 'known', edited_tax_minor = e.tax_difference_minor,
      tax_reference = CASE WHEN e.tax_collection_calculation_id IS NOT NULL THEN l.id::text END
    FROM base.cm__order_edits e
    WHERE (l.org_id, l.id) > (s_org, s_id) AND (l.org_id, l.id) <= (e_org, e_id)
      AND (e.org_id,e.id,e.order_id) = (l.org_id,l.added_by_edit_id,l.order_id) AND l.tax_recovery_state = 'pending'
      AND l.edited_quantity IS NULL AND e.tax_difference_minor > 0 AND jsonb_array_length(e.changes) = 1
      AND e.changes->0->>'op' = 'add' AND e.changes->0->>'lineId' = l.id::text
      AND e.price_difference_minor = l.unit_price_minor*l.quantity - l.discount_minor - l.edit_discount_minor + e.tax_difference_minor;

    COMMIT;
    s_org := e_org;
    s_id := e_id;
    e_org := NULL;
  END LOOP;
END $$;
CALL base.cm__tax_snapshot_recovery_0727();
DROP PROCEDURE IF EXISTS base.cm__tax_snapshot_recovery_0727(integer);

DROP INDEX CONCURRENTLY IF EXISTS base.cm__order_lines_pending_tax_invalid;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('base.cm__order_lines_pending_tax') AND NOT (indisvalid AND indisready)) THEN
    ALTER INDEX base.cm__order_lines_pending_tax RENAME TO cm__order_lines_pending_tax_invalid;
  END IF;
END $$;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__order_lines_pending_tax_invalid;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__order_lines_pending_tax ON base.cm__order_lines (org_id, order_id)
  WHERE tax_recovery_state = 'pending';

RESET lock_timeout;
