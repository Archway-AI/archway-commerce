-- migrate: no-transaction
-- 0732: every event of an order's money timeline takes its place from one sequence, base.cm__money_write_seq (db/0517), never from a clock (TAXREC4).
-- Applied once; never edit it after it is applied. Additive: two nullable columns, a column default, and numbers written into rows that had none.
--   * cm__gov_requests.asked_seq: where Base was asked for a refund among the order's money writes, a number taken under the order's lock before Base
--     is called (orders/money-clock.ts baseRefundAskSeq). The late-Base rule (orders/edit-balance.ts) compares it with the other writes' numbers.
--   * cm__payment_transactions.write_seq: a payment's place among the order's money writes, the sequence's next number taken by the column default when
--     the row is inserted, as cm__refunds and cm__order_edits take theirs (db/0517). Every writer of a payment the timeline reads inserts it under the
--     order's lock (the edit payment webhook, mark as paid, an exchange's payment) or with the order it creates (checkout, gift card tender, import).
--   * The rows written before this file with no number. The old schema did not store when such a row took effect against another (a lock wait, Base's
--     round trip, a historic refund repaired later: TAXREV1-4), so this file never guesses an order from timestamps (TAXREC6, docs/migrations.md "0732").
--     LEGACY MONEY HISTORY (base.cm__money_timeline_legacy states the rule once): an order with a row that has no number (an edit or refund from
--     before db/0517, a historic refund, a Base refund request from before db/0731, a payment other than its placement payment) and at least one
--     OTHER row, one of them not a payment. A placement payment is one whose stored columns link it to the order's own checkout (never its time:
--     TAXREV5 P1, TR7-R1); it goes before everything. If any order has it, the file stops after its additive ALTERs and BEFORE it changes a row,
--     and names each order (org, number, row kinds): re-seed the database with this revision's seed (docs/migrations.md "0732"), then run again.
--     Every other order is numbered: its one row with no number (when it has nothing to be ordered against) and its payments other than placement
--     ones (an order of payments only: their order among themselves changes no balance) take the sequence's next numbers, a Base request with no
--     asked_seq counts as asked where it was stored, and the placement payments take numbers below the order's lowest. Such a number can be 0,
--     negative or equal to another order's: harmless, the engine compares numbers within one order only.
--     A row that has a number is never touched.
-- The numbering stays callable: base.cm__money_timeline_number() (scripts/number-money-timeline.ts) numbers a row an old writer stored after this
-- file (the deploy contract was broken), skips an order it cannot number and names it at the end, and removes the engine's "Money timeline has a row with no
-- number" segment from every order that no longer has such a row.
-- Locks: each ALTER waits at most 5 s for its table (ACCESS EXCLUSIVE for a catalogue change: nullable columns, a default set after the column exists,
-- no row rewritten). The numbering takes row locks only: each order's row (FOR UPDATE, as every money writer does) and the rows it numbers, 20
-- orders per transaction, each lock wait bounded by the 5 s lock_timeout. An order whose lock is not got, or that deadlocks, is skipped, the rest
-- of its batch commits, and the CALL ends with an error after the last batch. It is restartable: a re-run picks up the orders that still have a row
-- with no number. Replay-safe.
SET lock_timeout = '5s';

-- The numbering reads and writes every order's money rows. Row-level security that applies to the running role (the forced tenant policies of
-- db/activation/tenant_rls.sql on the owner, a role that does not bypass them) hides rows from it without an error: 0732 would see no legacy
-- history, number nothing and be recorded as applied, and the engine would then refuse the orders it did not see (Codex TAXREV7 P1). So 0732, before
-- it changes anything, and the numbering procedure (the repair), before it reads a row, stop unless the role sees every row of those tables:
-- row_security_active() is false for a superuser, a role with BYPASSRLS, the owner of a table whose row-level security is not forced, and a table
-- with none. The SELECT is scripts/sql/money-timeline-hidden.sql, which --list runs too (legacy-money-rows.test.ts checks the text is the same).
CREATE OR REPLACE FUNCTION base.cm__money_timeline_require_visibility() RETURNS void LANGUAGE plpgsql AS $fn$
DECLARE
  hidden text;
BEGIN
  hidden := (
SELECT string_agg(x.t, ', ' ORDER BY x.i) AS hidden
  FROM unnest(ARRAY['base.cm__orders', 'base.cm__order_edits', 'base.cm__refunds', 'base.cm__payment_transactions', 'base.cm__gov_requests'])
    WITH ORDINALITY AS x(t, i)
  WHERE row_security_active(x.t)
);
  IF hidden IS NOT NULL THEN
    RAISE EXCEPTION 'db/0732 and its repair must run as a role that sees every row (superuser or BYPASSRLS); role % is subject to row-level security on %: nothing was changed',
      current_user, hidden USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$fn$;
SELECT base.cm__money_timeline_require_visibility();

-- Every money-timeline row of one order (or of all orders), with its number. `first`: the order's PLACEMENT PAYMENT, a payment whose stored columns
-- link it to the order's own checkout: the checkout's Stripe sale (the order's payment intent or checkout session: src/checkout/orders.ts), a gift
-- card the checkout redeemed (provider_event_id is the checkout's id: src/giftcards/tender.ts), a renewal's sale stored with its invoice's id when
-- no one intent paid it (the order's session is `invoice:<that id>`: subscriptions/webhooks.ts createRecurringOrder; TAXREV6 P2 1), an imported
-- order's sale (importer/writes.ts). No
-- clock decides it (TAXREV5 P1, TR7-R1): an edit's payment link, a cashier's or a mark-as-paid payment is never a placement payment, whatever its time.
CREATE OR REPLACE FUNCTION base.cm__money_timeline_rows(p_org uuid DEFAULT NULL, p_order uuid DEFAULT NULL)
RETURNS TABLE (org_id uuid, order_id uuid, kind text, id uuid, seq bigint, asked bigint, first boolean) LANGUAGE sql STABLE AS $fn$
  SELECT e.org_id, e.order_id, 'edit' AS kind, e.id, e.write_seq AS seq, null::bigint AS asked, false AS first FROM base.cm__order_edits e
    WHERE ($1::uuid IS NULL OR e.org_id = $1::uuid) AND ($2::uuid IS NULL OR e.order_id = $2::uuid)
  UNION ALL
  SELECT f.org_id, f.order_id, 'refund', f.id, f.write_seq, null::bigint, false FROM base.cm__refunds f
    WHERE ($1::uuid IS NULL OR f.org_id = $1::uuid) AND ($2::uuid IS NULL OR f.order_id = $2::uuid)
  UNION ALL
  SELECT p.org_id, p.order_id, 'payment', p.id, (to_jsonb(p) ->> 'write_seq')::bigint, null::bigint,
      coalesce((p.provider = 'stripe' AND (p.stripe_object_id IN (o.stripe_payment_intent_id, o.stripe_checkout_session_id)
          OR p.stripe_session_id = o.stripe_checkout_session_id))
        OR (p.provider = 'stripe' AND p.stripe_object_id = o.stripe_invoice_id AND o.stripe_checkout_session_id = 'invoice:' || o.stripe_invoice_id)
        OR (p.provider = 'gift_card' AND p.provider_event_id = o.checkout_id::text)
        OR (o.source = 'shopify' AND p.stripe_object_id = 'shopify:' || o.source_id || ':sale'), false)
    FROM base.cm__payment_transactions p JOIN base.cm__orders o ON o.org_id = p.org_id AND o.id = p.order_id
    WHERE p.status = 'succeeded' AND p.kind IN ('sale', 'capture', 'manual')
      AND ($1::uuid IS NULL OR p.org_id = $1::uuid) AND ($2::uuid IS NULL OR p.order_id = $2::uuid)
  UNION ALL
  SELECT o.org_id, o.id, 'Base refund request', q.id, (to_jsonb(q) ->> 'write_seq')::bigint, (to_jsonb(q) ->> 'asked_seq')::bigint, false
    FROM base.cm__gov_requests q JOIN base.cm__orders o ON o.org_id = q.org_id
      AND (CASE WHEN q.params ->> 'idOrNumber' ~ '^[0-9]{1,9}$' THEN 'n:' || ltrim(q.params ->> 'idOrNumber', '0')
            WHEN q.params ->> 'idOrNumber' ~ '^[0-9]{10,18}$' THEN 'l:' || ltrim(q.params ->> 'idOrNumber', '0')
            ELSE 'u:' || lower(q.params ->> 'idOrNumber') END) IN ('u:' || o.id, 'n:' || o.number, 'l:' || o.legacy_id)
    WHERE q.action = 'cm.payment.refund' AND q.executor = 'base' AND q.status IN ('pending', 'approved', 'outcome_unknown', 'closed', 'executed')
      AND ($1::uuid IS NULL OR q.org_id = $1::uuid) AND ($2::uuid IS NULL OR o.id = $2::uuid)
$fn$;

-- LEGACY MONEY HISTORY, the one rule: an order with a row with no number, other than its placement payments, that has at least two rows other than
-- its placement payments, at least one of them not a payment (an edit, a refund, a historic refund, a Base refund request). Payments among
-- themselves change no balance (an order whose rows are all payments is numbered: TAXREV5 P2), and placement payments go before everything.
CREATE OR REPLACE FUNCTION base.cm__money_timeline_legacy(p_org uuid DEFAULT NULL, p_order uuid DEFAULT NULL)
RETURNS TABLE (org_id uuid, order_id uuid, number integer, kinds text) LANGUAGE sql STABLE AS $fn$
-- The orders db/0732 refuses (LEGACY MONEY HISTORY), each with the kinds of its rows. One text: db/0732's base.cm__money_timeline_legacy and
-- scripts/number-money-timeline.ts --list (a plain read-only SELECT, $1 org and $2 order or null) run it as it is; its inner SELECT is
-- base.cm__money_timeline_rows (legacy-money-rows.test.ts checks all three are the same text). It reads write_seq and asked_seq through to_jsonb,
-- so it runs on a database that has not applied db/0732.
SELECT r.org_id, r.order_id, o.number,
    CASE WHEN bool_or(r.kind = 'payment' AND NOT r.first) THEN 'payments+edit/refund/request: ' ELSE '' END
      || string_agg(DISTINCT r.kind || CASE WHEN r.seq IS NULL THEN ' (no number)' ELSE '' END, ', ') FILTER (WHERE NOT r.first) AS kinds
  FROM (
  SELECT e.org_id, e.order_id, 'edit' AS kind, e.id, e.write_seq AS seq, null::bigint AS asked, false AS first FROM base.cm__order_edits e
    WHERE ($1::uuid IS NULL OR e.org_id = $1::uuid) AND ($2::uuid IS NULL OR e.order_id = $2::uuid)
  UNION ALL
  SELECT f.org_id, f.order_id, 'refund', f.id, f.write_seq, null::bigint, false FROM base.cm__refunds f
    WHERE ($1::uuid IS NULL OR f.org_id = $1::uuid) AND ($2::uuid IS NULL OR f.order_id = $2::uuid)
  UNION ALL
  SELECT p.org_id, p.order_id, 'payment', p.id, (to_jsonb(p) ->> 'write_seq')::bigint, null::bigint,
      coalesce((p.provider = 'stripe' AND (p.stripe_object_id IN (o.stripe_payment_intent_id, o.stripe_checkout_session_id)
          OR p.stripe_session_id = o.stripe_checkout_session_id))
        OR (p.provider = 'stripe' AND p.stripe_object_id = o.stripe_invoice_id AND o.stripe_checkout_session_id = 'invoice:' || o.stripe_invoice_id)
        OR (p.provider = 'gift_card' AND p.provider_event_id = o.checkout_id::text)
        OR (o.source = 'shopify' AND p.stripe_object_id = 'shopify:' || o.source_id || ':sale'), false)
    FROM base.cm__payment_transactions p JOIN base.cm__orders o ON o.org_id = p.org_id AND o.id = p.order_id
    WHERE p.status = 'succeeded' AND p.kind IN ('sale', 'capture', 'manual')
      AND ($1::uuid IS NULL OR p.org_id = $1::uuid) AND ($2::uuid IS NULL OR p.order_id = $2::uuid)
  UNION ALL
  SELECT o.org_id, o.id, 'Base refund request', q.id, (to_jsonb(q) ->> 'write_seq')::bigint, (to_jsonb(q) ->> 'asked_seq')::bigint, false
    FROM base.cm__gov_requests q JOIN base.cm__orders o ON o.org_id = q.org_id
      AND (CASE WHEN q.params ->> 'idOrNumber' ~ '^[0-9]{1,9}$' THEN 'n:' || ltrim(q.params ->> 'idOrNumber', '0')
            WHEN q.params ->> 'idOrNumber' ~ '^[0-9]{10,18}$' THEN 'l:' || ltrim(q.params ->> 'idOrNumber', '0')
            ELSE 'u:' || lower(q.params ->> 'idOrNumber') END) IN ('u:' || o.id, 'n:' || o.number, 'l:' || o.legacy_id)
    WHERE q.action = 'cm.payment.refund' AND q.executor = 'base' AND q.status IN ('pending', 'approved', 'outcome_unknown', 'closed', 'executed')
      AND ($1::uuid IS NULL OR q.org_id = $1::uuid) AND ($2::uuid IS NULL OR o.id = $2::uuid)
  ) r JOIN base.cm__orders o ON o.org_id = r.org_id AND o.id = r.order_id
  GROUP BY r.org_id, r.order_id, o.number
  HAVING bool_or(NOT r.first AND r.seq IS NULL) AND count(*) FILTER (WHERE NOT r.first) >= 2 AND bool_or(r.kind <> 'payment')
  ORDER BY r.org_id, o.number
$fn$;

-- Stops (raises) when an order has legacy money history, naming every such order. Called before any row is changed. p_repair: one order the
-- repair cannot place (a row an old writer stored after the deploy); base.cm__money_timeline_number catches it, skips the order and reports.
DROP FUNCTION IF EXISTS base.cm__money_timeline_refuse_legacy(uuid, uuid);
CREATE OR REPLACE FUNCTION base.cm__money_timeline_refuse_legacy(p_org uuid DEFAULT NULL, p_order uuid DEFAULT NULL, p_repair boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql AS $fn$
DECLARE
  n integer;
  list text;
BEGIN
  -- The message is what the runners print (scripts/lib/migrate.ts puts it in its error; NOTICEs are dropped): the first 20 orders, then a count.
  SELECT count(*), string_agg(format('org %s order #%s: %s', l.org_id, l.number, l.kinds), E'\n' ORDER BY l.org_id, l.number) FILTER (WHERE l.i <= 20) INTO n, list
    FROM (SELECT x.*, row_number() OVER (ORDER BY x.org_id, x.number) AS i FROM base.cm__money_timeline_legacy(p_org, p_order) x) l;
  IF n > 0 AND p_repair THEN
    RAISE EXCEPTION 'money timeline: a row with no number whose place among the order''s money rows is not stored%', E'\n' || list
      USING ERRCODE = 'restrict_violation';
  ELSIF n > 0 THEN
    RAISE EXCEPTION 'db/0732: % % money history written by an earlier revision whose order cannot be recovered from the stored data. Re-seed the database with this revision''s seed (the demo is synthetic), then run again. No row was changed. Every order: node scripts/number-money-timeline.ts --list%',
      n, CASE WHEN n = 1 THEN 'order carries' ELSE 'orders carry' END,
      E'\n' || list || CASE WHEN n > 20 THEN format(E'\n... and %s more', n - 20) ELSE '' END USING ERRCODE = 'restrict_violation';
  END IF;
END
$fn$;

ALTER TABLE base.cm__gov_requests ADD COLUMN IF NOT EXISTS asked_seq bigint;
ALTER TABLE base.cm__payment_transactions ADD COLUMN IF NOT EXISTS write_seq bigint;
ALTER TABLE base.cm__payment_transactions ALTER COLUMN write_seq SET DEFAULT nextval('base.cm__money_write_seq');
-- An old writer's Base refund request (it does not know the column) takes its number when it is stored; this revision's writer always names the value.
ALTER TABLE base.cm__gov_requests ALTER COLUMN write_seq SET DEFAULT nextval('base.cm__money_write_seq');

-- The stop: after the columns exist (so a person can number a listed order's rows by hand, its payments too), before any row is changed.
SELECT base.cm__money_timeline_refuse_legacy();

-- Numbers one order that has no legacy money history (it stops if the order has). Under the order's lock, as every money writer takes it.
DROP FUNCTION IF EXISTS base.cm__money_timeline_number_order(uuid, uuid);
CREATE OR REPLACE FUNCTION base.cm__money_timeline_number_order(p_org uuid, p_order uuid, p_repair boolean DEFAULT false) RETURNS void LANGUAGE plpgsql AS $fn$
DECLARE
  o base.cm__orders%ROWTYPE;
  r record;
  s bigint;
  lo bigint;
  k integer;
  i integer := 0;
  flag text;
  unnumbered constant text := 'Money timeline has a row with no number';
BEGIN
  SELECT * INTO o FROM base.cm__orders WHERE org_id = p_org AND id = p_order FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM base.cm__money_timeline_refuse_legacy(p_org, p_order, p_repair);
  -- With no legacy history, a row with no number that is not a placement payment is the order's only such row, or a payment of an order of
  -- payments only: the next number.
  FOR r IN SELECT t.kind, t.id FROM base.cm__money_timeline_rows(p_org, p_order) t WHERE t.seq IS NULL AND NOT t.first
      AND NOT (p_repair AND t.kind = 'refund') LOOP
    s := nextval('base.cm__money_write_seq');
    IF r.kind = 'edit' THEN UPDATE base.cm__order_edits SET write_seq = s WHERE org_id = p_org AND id = r.id;
    ELSIF r.kind = 'refund' THEN UPDATE base.cm__refunds SET write_seq = s WHERE org_id = p_org AND id = r.id;
    ELSIF r.kind = 'payment' THEN UPDATE base.cm__payment_transactions SET write_seq = s WHERE org_id = p_org AND id = r.id;
    ELSE UPDATE base.cm__gov_requests SET write_seq = s WHERE org_id = p_org AND id = r.id;
    END IF;
  END LOOP;
  -- A Base request with no recorded ask counts as asked where it was stored (as the engine read it before).
  UPDATE base.cm__gov_requests q SET asked_seq = q.write_seq FROM base.cm__money_timeline_rows(p_org, p_order) t
    WHERE t.kind = 'Base refund request' AND q.org_id = p_org AND q.id = t.id AND q.asked_seq IS NULL AND q.write_seq IS NOT NULL;
  -- The placement payments go before every other row: numbers below the order's lowest (the sequence's next when it has none).
  SELECT min(least(t.seq, t.asked)) INTO lo FROM base.cm__money_timeline_rows(p_org, p_order) t WHERE t.seq IS NOT NULL;
  SELECT count(*) INTO k FROM base.cm__money_timeline_rows(p_org, p_order) t WHERE t.seq IS NULL AND t.first;
  FOR r IN SELECT t.id FROM base.cm__money_timeline_rows(p_org, p_order) t WHERE t.seq IS NULL AND t.first ORDER BY t.id LOOP
    i := i + 1;
    UPDATE base.cm__payment_transactions SET write_seq = CASE WHEN lo IS NULL THEN nextval('base.cm__money_write_seq') ELSE lo - k + i - 1 END
      WHERE org_id = p_org AND id = r.id;
  END LOOP;
  flag := nullif(array_to_string(ARRAY(SELECT x FROM unnest(string_to_array(o.attention_reason, '; ')) x WHERE x NOT LIKE unnumbered || '%'), '; '), '');
  IF flag IS DISTINCT FROM o.attention_reason THEN
    UPDATE base.cm__orders SET attention_reason = flag, updated_at = now(), version = version + 1 WHERE org_id = p_org AND id = p_order;
  END IF;
END
$fn$;

-- Numbers every order that has a timeline row with no number, 20 orders per transaction, after it has checked that no order has legacy money
-- history. p_repair (the default: scripts/number-money-timeline.ts after this file ran): a refund with no number is a historic refund its one
-- writer stores so by design (checkout/backfill-refunds.ts; the engine counts it first), so it is neither numbered nor a reason to stop (TR7-R1
-- P3 2); an order is refused only when the row an old writer left cannot be placed: it is skipped (its savepoint rolls back), the rest are numbered,
-- and the procedure ends with the repair's own message naming every such order. This file calls it with false: it checks every order first and stops. An order whose lock is not got (lock_timeout, a deadlock) is left for the next run: its batch's other orders commit, and the procedure
-- ends with an error naming how many were left. Then it removes the engine's segment from every order that has no row with no number any more (a
-- Base request that failed, was rejected or expired needs no number: TAXREV4 P3).
DROP PROCEDURE IF EXISTS base.cm__money_timeline_number(integer);
CREATE OR REPLACE PROCEDURE base.cm__money_timeline_number(batch integer DEFAULT 20, p_repair boolean DEFAULT true) LANGUAGE plpgsql AS $proc$
DECLARE
  todo record;
  done integer := 0;
  left_over integer := 0;
  refused integer := 0;
  numbered integer := 0;
  skipped text[] := '{}';
  unnumbered constant text := 'Money timeline has a row with no number';
BEGIN
  PERFORM base.cm__money_timeline_require_visibility();
  IF NOT p_repair THEN PERFORM base.cm__money_timeline_refuse_legacy(); END IF;
  IF to_regclass('pg_temp.cm__tl_todo') IS NOT NULL THEN DROP TABLE pg_temp.cm__tl_todo; END IF;
  CREATE TEMP TABLE cm__tl_todo AS SELECT DISTINCT t.org_id, t.order_id FROM base.cm__money_timeline_rows() t
    WHERE (t.seq IS NULL AND NOT (p_repair AND t.kind = 'refund')) OR (t.kind = 'Base refund request' AND t.asked IS NULL);
  FOR todo IN SELECT * FROM cm__tl_todo ORDER BY org_id, order_id LOOP
    BEGIN
      -- Counted only when the order still has a row to number once this call holds its lock: a repair running beside this one may have numbered
      -- it while this one waited (Codex TAXREV8 P3 (b)). Each statement reads what was committed before it, so the check sees that run's numbers.
      PERFORM 1 FROM base.cm__orders WHERE org_id = todo.org_id AND id = todo.order_id FOR UPDATE;
      IF EXISTS (SELECT 1 FROM base.cm__money_timeline_rows(todo.org_id, todo.order_id) t
          WHERE (t.seq IS NULL AND NOT (p_repair AND t.kind = 'refund')) OR (t.kind = 'Base refund request' AND t.asked IS NULL)) THEN
        PERFORM base.cm__money_timeline_number_order(todo.org_id, todo.order_id, p_repair);
        numbered := numbered + 1;
      END IF;
    EXCEPTION WHEN deadlock_detected OR lock_not_available THEN
      left_over := left_over + 1;
    WHEN restrict_violation THEN
      -- The repair skips an order it cannot place (its savepoint is rolled back) and goes on; it names them all at the end. This file's own run
      -- checked every order before this loop, so it never gets here.
      IF NOT p_repair THEN RAISE; END IF;
      refused := refused + 1;
      skipped := skipped || ARRAY(SELECT format('org %s order #%s: %s', l.org_id, l.number, l.kinds)
        FROM base.cm__money_timeline_legacy(todo.org_id, todo.order_id) l);
    END;
    done := done + 1;
    IF done % batch = 0 THEN COMMIT; END IF;
  END LOOP;
  COMMIT;
  DROP TABLE cm__tl_todo;
  FOR todo IN SELECT o.org_id, o.id FROM base.cm__orders o WHERE strpos(coalesce(o.attention_reason, ''), unnumbered) > 0
      AND NOT EXISTS (SELECT 1 FROM base.cm__money_timeline_rows(o.org_id, o.id) t WHERE t.seq IS NULL AND NOT (p_repair AND t.kind = 'refund')) LOOP
    BEGIN
      UPDATE base.cm__orders o SET attention_reason = nullif(array_to_string(ARRAY(SELECT x FROM unnest(string_to_array(o.attention_reason, '; ')) x
          WHERE x NOT LIKE unnumbered || '%'), '; '), ''), updated_at = now(), version = o.version + 1
        WHERE o.org_id = todo.org_id AND o.id = todo.id;
    EXCEPTION WHEN deadlock_detected OR lock_not_available THEN
      left_over := left_over + 1;
    END;
    COMMIT;
  END LOOP;
  -- The orders this run skipped, collected above (not the legacy rule run again over the database, which also names a healthy order with a
  -- historic refund: Codex TAXREV7 P3). The other orders were numbered and committed; a skipped order keeps its missing numbers. The engine
  -- refuses its money with 409 only while it has a numbered edit beside an unnumbered edit, payment or Base request (orders/edit-balance.ts),
  -- and otherwise reads it (Codex TAXREV8 P3 (a)): that is the guard, not a flag.
  IF refused > 0 THEN
    RAISE EXCEPTION 'money timeline: the repair numbered % % and skipped % % whose row with no number cannot be placed among the order''s money rows. A skipped order keeps its missing numbers. The engine refuses its money (409) only when the order has a numbered edit beside an unnumbered edit, payment or Base refund request; otherwise it reads the order (docs/migrations.md "0732").%',
      numbered, CASE WHEN numbered = 1 THEN 'order' ELSE 'orders' END, refused, CASE WHEN refused = 1 THEN 'order' ELSE 'orders' END,
      E'\n' || array_to_string(skipped[1:20], E'\n') || CASE WHEN refused > 20 THEN format(E'\n... and %s more', refused - 20) ELSE '' END
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF left_over > 0 THEN
    RAISE EXCEPTION 'money timeline: % order(s) were locked by another transaction and are not numbered yet; run again', left_over USING ERRCODE = 'lock_not_available';
  END IF;
END
$proc$;

-- Flags the order of a live Base refund request stored with no number after this file ran (a request that failed, was rejected or expired is not
-- on the timeline, as base.cm__money_timeline_rows reads it, and needs no number). The engine refuses to read that order's money
-- (orders/edit-balance.ts); base.cm__money_timeline_number() removes the segment once the order has no row with no number.
CREATE OR REPLACE FUNCTION base.cm__money_timeline_unnumbered() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE
  segment constant text := 'Money timeline has a row with no number: an un-numbered money row on an order whose money rows are numbered: '
    || 're-run the numbering (db/0732''s procedure is restartable: node scripts/number-money-timeline.ts)';
BEGIN
  UPDATE base.cm__orders o SET attention_reason = concat_ws('; ', nullif(o.attention_reason, ''), segment), updated_at = now(), version = o.version + 1
  WHERE o.org_id = NEW.org_id AND strpos(coalesce(o.attention_reason, ''), segment) = 0
    AND (CASE WHEN NEW.params ->> 'idOrNumber' ~ '^[0-9]{1,9}$' THEN 'n:' || ltrim(NEW.params ->> 'idOrNumber', '0')
              WHEN NEW.params ->> 'idOrNumber' ~ '^[0-9]{10,18}$' THEN 'l:' || ltrim(NEW.params ->> 'idOrNumber', '0')
              ELSE 'u:' || lower(NEW.params ->> 'idOrNumber') END) IN ('u:' || o.id, 'n:' || o.number, 'l:' || o.legacy_id);
  RETURN NULL;
END
$fn$;
DROP TRIGGER IF EXISTS cm__gov_requests_unnumbered ON base.cm__gov_requests;
CREATE TRIGGER cm__gov_requests_unnumbered AFTER INSERT OR UPDATE OF write_seq ON base.cm__gov_requests FOR EACH ROW
  WHEN (NEW.action = 'cm.payment.refund' AND NEW.executor = 'base' AND NEW.write_seq IS NULL
    AND NEW.status IN ('pending', 'approved', 'outcome_unknown', 'closed', 'executed')) EXECUTE FUNCTION base.cm__money_timeline_unnumbered();

DROP PROCEDURE IF EXISTS base.cm__money_timeline_0732(integer);
DROP FUNCTION IF EXISTS base.cm__money_timeline_0732_order(uuid, uuid);
CALL base.cm__money_timeline_number(20, false);
RESET lock_timeout;
