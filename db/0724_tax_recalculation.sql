-- 0724: tax recalculation for order edits, draft orders and exchanges (lane TAXCALC). Additive. The first of 0724-0732, which no hosted database
-- applied (TAXREC4 round 2, owner fact from the Commerce Director: the demo database is at 0721 and production does not exist), so the chain was
-- rewritten in place: no step of it holds a lock that stops writers while it builds an index, validates a constraint or writes many rows
-- (docs/migrations.md, "Locks taken by 0724-0732"). Once a hosted database applies a file of the chain, that file is never edited again.
-- This file only adds columns, each nullable or with a constant default kept in the catalogue, so no row is rewritten or read: it holds ACCESS
-- EXCLUSIVE on the four tables for an instant, waiting at most 5 s (lock_timeout) for each, in one transaction.
--
--   * cm__orders: the Stripe Tax calculation and transaction of an order that did not come from a checkout (a draft order). A checkout order keeps
--     them on its checkout row (cm__checkouts.tax_calculation_id / tax_transaction_id), as before.
--   * cm__draft_orders: whether the draft is tax exempt (Shopify's DraftOrderInput.taxExempt), and the Stripe Tax calculation its tax came from.
--   * cm__order_edit_sessions: the tax quote for the staged lines (jsonb), written after every staged change and read by the calculation, so the
--     calculation itself never calls Stripe.
--   * cm__order_edits: what the edit did to the order's tax, the calculation it came from, and the tax transaction recorded when its increase was paid.
BEGIN;
SET LOCAL lock_timeout = '5s';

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

ALTER TABLE base.cm__orders
  ADD COLUMN IF NOT EXISTS tax_calculation_id text,
  ADD COLUMN IF NOT EXISTS tax_transaction_id text;

ALTER TABLE base.cm__draft_orders
  ADD COLUMN IF NOT EXISTS tax_exempt boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS tax_calculation_id text;

ALTER TABLE base.cm__order_edit_sessions
  -- {forVersion, forOrderVersion, taxMinor, calculationId|null, error?}: the quote is current only when forVersion is the session's version and forOrderVersion the order's.
  ADD COLUMN IF NOT EXISTS tax_quote jsonb;

ALTER TABLE base.cm__order_edits
  -- Included in price_difference_minor: the edit's total difference is the lines' plus this.
  ADD COLUMN IF NOT EXISTS tax_difference_minor bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_calculation_id text,
  ADD COLUMN IF NOT EXISTS tax_collection_calculation_id text,
  ADD COLUMN IF NOT EXISTS allocated_paid_minor bigint,
  -- The Stripe Tax transaction that recorded the tax of an increase once it was paid. Null until then, and always null for a decrease (its refund reverses the tax).
  ADD COLUMN IF NOT EXISTS tax_transaction_id text,
  -- The money (tax included) the edit's tax transaction recorded: what a later refund can reverse against it.
  ADD COLUMN IF NOT EXISTS tax_recorded_minor bigint NOT NULL DEFAULT 0;

COMMIT;
