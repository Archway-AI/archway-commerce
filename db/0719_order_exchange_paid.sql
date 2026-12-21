-- migrate: no-transaction
-- 0719 (MQ7F3, Fable item 3): an exchange's balance, once paid, is money the order took.
-- cm__orders.exchange_paid_minor is the sum of the order's exchange charges that succeeded (cm__return_settlements, direction 'charge'). It is in
-- captured_minor and in the order's current total (src/orders/edit.ts currentTotal), and each charge is a succeeded sale in cm__payment_transactions
-- named by its payment intent (provider_event_id 'exchange:<settlement id>'), which is how Finance links the payout's balance transaction to the order.
-- MQ7F4 (Opus): the file no longer holds ACCESS EXCLUSIVE on cm__orders through the backfill (4.3 s at 100k orders), and the backfill sets the
-- order's financial_status from its money, as src/returns/exchange.ts bookExchangeCharge does (an order refunded in full and then paid a balance is
-- partially refunded). Not a transaction, so each statement is safe to repeat and the file can stop part way and run again from the top:
--   * the column is added alone: a constant default is a catalog change, so the table lock is held for no scan or rewrite;
--   * its CHECK is added NOT VALID (a moment's lock) and validated after (SHARE UPDATE EXCLUSIVE: orders are still written meanwhile);
--   * the backfill runs in keyset batches of 1000 settlements, each committed. A batch books the succeeded charges that have no 'exchange:<id>' sale
--     yet and adds to each order only what it inserted, so a batch run again, or a charge the code booked already, adds nothing. Each batch locks
--     its orders first, in key order, as every writer of an order's money does.
-- db/0624 (m1/v1): a Stripe sale is claimed by its payment (provider_payment_id) and its Checkout Session (stripe_session_id), each unique among succeeded
-- sales. The backfill sets both, as bookExchangeCharge does (recordStripeSale). Only its own key ('exchange:<id>') is skipped on conflict: a charge whose
-- payment another sale holds already makes the unique index refuse it, and the file stops, rather than leave a real charge off the order.
-- Edited in place until it lands on m1/v1.
SET lock_timeout = '5s';
ALTER TABLE base.cm__orders ADD COLUMN IF NOT EXISTS exchange_paid_minor bigint NOT NULL DEFAULT 0;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__orders'::regclass AND conname = 'cm__orders_exchange_paid_minor_check') THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm__orders_exchange_paid_minor_check CHECK (exchange_paid_minor >= 0) NOT VALID;
  END IF;
END
$$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm__orders_exchange_paid_minor_check;
-- Charges that succeeded before this file were left off the order: book them as the code now does when one succeeds, named by the payment intent,
-- else the checkout session, else the settlement.
CREATE OR REPLACE PROCEDURE base.cm_backfill_exchange_paid() LANGUAGE plpgsql AS $p$
DECLARE
  last_org uuid := '00000000-0000-0000-0000-000000000000';
  last_id uuid := '00000000-0000-0000-0000-000000000000';
  next_org uuid;
  next_id uuid;
BEGIN
  LOOP
    SELECT b.org_id, b.id INTO next_org, next_id FROM (
      SELECT s.org_id, s.id FROM base.cm__return_settlements s WHERE (s.org_id, s.id) > (last_org, last_id) ORDER BY s.org_id, s.id LIMIT 1000) b
    ORDER BY b.org_id DESC, b.id DESC LIMIT 1;
    EXIT WHEN next_id IS NULL;
    PERFORM 1 FROM base.cm__orders o
    WHERE (o.org_id, o.id) IN (
      SELECT s.org_id, s.order_id FROM base.cm__return_settlements s
      WHERE (s.org_id, s.id) > (last_org, last_id) AND (s.org_id, s.id) <= (next_org, next_id) AND s.direction = 'charge' AND s.status = 'succeeded')
    ORDER BY o.org_id, o.id FOR UPDATE;
    WITH booked AS (
      INSERT INTO base.cm__payment_transactions (org_id, id, order_id, kind, status, provider, amount_minor, currency, provider_currency, stripe_object_id,
        provider_payment_id, stripe_session_id, provider_event_id, created_at)
      SELECT s.org_id, gen_random_uuid(), s.order_id, 'sale', 'succeeded', 'stripe', s.amount_minor, s.currency, s.currency,
        coalesce(s.stripe_payment_intent_id, s.stripe_checkout_session_id, s.id::text),
        coalesce(s.stripe_payment_intent_id, s.stripe_checkout_session_id, s.id::text), s.stripe_checkout_session_id, 'exchange:' || s.id, s.updated_at
      FROM base.cm__return_settlements s
      WHERE (s.org_id, s.id) > (last_org, last_id) AND (s.org_id, s.id) <= (next_org, next_id) AND s.direction = 'charge' AND s.status = 'succeeded'
        AND NOT EXISTS (SELECT 1 FROM base.cm__payment_transactions t WHERE t.org_id = s.org_id AND t.provider_event_id = 'exchange:' || s.id)
      ON CONFLICT (org_id, provider_event_id, stripe_object_id) DO NOTHING
      RETURNING org_id, order_id, amount_minor),
    paid AS (SELECT org_id, order_id, sum(amount_minor) AS total FROM booked GROUP BY org_id, order_id)
    UPDATE base.cm__orders o SET exchange_paid_minor = o.exchange_paid_minor + paid.total, captured_minor = o.captured_minor + paid.total,
      financial_status = CASE WHEN o.financial_status NOT IN ('paid', 'partially_refunded', 'refunded') THEN o.financial_status
        WHEN o.refunded_minor = 0 THEN 'paid' WHEN o.refunded_minor >= o.captured_minor + paid.total THEN 'refunded' ELSE 'partially_refunded' END
    FROM paid WHERE (o.org_id, o.id) = (paid.org_id, paid.order_id);
    COMMIT;
    last_org := next_org;
    last_id := next_id;
  END LOOP;
END
$p$;
CALL base.cm_backfill_exchange_paid();
DROP PROCEDURE base.cm_backfill_exchange_paid();
RESET lock_timeout;
