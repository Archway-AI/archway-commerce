-- 0788: the card a subscription contract is billed to (lane CHECKOUTPOLISH1, POLISHFIX2, POLISHFIX3).
-- SubscriptionContract.customerPaymentMethod in the Admin GraphQL API names the card Stripe bills the contract to. Archway did not keep which of a
--   customer's cards that is, so the field took the newest live one, which can be another card (a contract made on an older card while a newer one
--   is saved).
-- stripe_payment_method_id: the Stripe id of the subscription's default_payment_method. A contract made through the Admin API takes its card's id
--   (src/subscriptions/drafts.ts createContract); Stripe's customer.subscription.* events keep it in step, a checkout's contract included
--   (src/subscriptions/contracts.ts). The id, not the card row's: the card's payment_method.attached may arrive after the subscription's
--   event. Null when it is not known, or when Stripe's subscription has no default card; the field then names no card.
-- stripe_payment_method_synced_at: the time of what last set that id: the Stripe event or read that named the card (a null one included), or the
--   contract's creation. Null until then. It orders the card's updates apart from updated_at, and tells the backfill's rows from a card Stripe
--   cleared since, which is null with a time.
-- Backfill, once: a contract made through the Admin API before this file, with no card time yet, takes the card its committed draft named when that
--   card is still saved, as of the contract's creation (a later event of its subscription still applies). A checkout's contract stays null until its
--   subscription's next event. A replay fills no row that has a card time, so a card Stripe cleared since stays cleared.
-- Additive: two nullable columns with no default, so no table rewrite; code deployed before it never reads them. Deploy order: run this file, then
--   deploy. Replay-safe.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__subscription_contracts
  ADD COLUMN IF NOT EXISTS stripe_payment_method_id text,
  ADD COLUMN IF NOT EXISTS stripe_payment_method_synced_at timestamptz;
UPDATE base.cm__subscription_contracts c
SET stripe_payment_method_id = m.stripe_payment_method_id, stripe_payment_method_synced_at = c.created_at
FROM base.cm__subscription_drafts d
JOIN base.cm__customer_payment_methods m ON m.org_id = d.org_id AND m.id::text = d.proposal ->> 'paymentMethodId'
WHERE d.org_id = c.org_id AND d.contract_id = c.id AND d.status = 'committed' AND d.proposal IS NOT NULL
  AND m.customer_id = c.customer_id AND m.stripe_customer_id = c.stripe_customer_id
  AND c.stripe_payment_method_synced_at IS NULL;
COMMIT;
