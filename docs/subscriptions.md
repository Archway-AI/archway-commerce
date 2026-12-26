# Subscriptions: renewal shipping and trials

This page states two rules of a subscription's money: what a renewal ships and charges for shipping, and what a selling plan's trial charges. The code is in
`src/subscriptions/` (the rules are in `checkout.ts`). The session builder (`src/checkout/start.ts`) and the order of a checkout (`src/checkout/orders.ts`)
call those rules.

## Renewal shipping

**Rule.** When a line on a selling plan is shipped, the shipping the checkout charged recurs on the plan's billing schedule. Every renewal is billed
for it and ships with it.

- **At checkout.** Stripe takes `shipping_options` in payment mode only, so a subscription session charges its quoted shipping as a line of its own.
  That line now carries the plan's `recurring` interval (`recurringShippingPlan`). Stripe therefore bills it on every cycle's invoice, not only on
  the first.
- **On the contract.** The contract keeps that amount as `delivery_price_minor`, the amount each cycle's invoice bills for shipping.
- **On a renewal order.** The order made from a cycle's `invoice.paid` records the shipping amount and the origin order's rate and kind
  with the contract's current option title. It also records the tax Stripe charged on the shipping line. That line is matched as one more invoice line of quantity 1 at the
  shipping amount. The order's total is lines plus shipping plus tax, which is what Stripe billed, so the order is not held.
- **When no line on the plan is shipped.** A digital plan line beside a shipped one-time line has nothing to ship each cycle. Its shipping stays a
  one-time line on the first invoice, as before.
- **Tax as a total only.** An invoice that gives tax as a total, with no per-line taxes, cannot say how much of it is the shipping's. Such a renewal
  goes to line tax review (`RENEWAL_TAX_UNMATCHED`), as any unmatched renewal tax does.

**Why this rule.** Stripe, not Archway, bills a renewal. A charge the subscription does not carry is never billed. Before this change the shipping line
was one-time, so a renewal shipped goods and charged no shipping. The contract also kept a delivery price of 0, so the renewal order showed no
shipping. An address or option title edit keeps the contract's delivery price unless the draft also sets a new price.

**What it does not change.** A contract made before this change has a Stripe subscription with no recurring shipping. Its delivery price is 0, and
its renewals bill and record the lines alone, as before. Nothing migrates it.

**Twenty recurring items at most.** Stripe takes at most 20 recurring items in a subscription session, and recurring shipping takes one of them. A
cart with 20 lines on a plan is still valid: its shipping is charged once, on the first invoice, as before this change, and its renewals bill no
shipping. The session then records no recurring shipping, so the contract renews with the lines alone.
A trial whose 20 lines are all on the plan has nothing payable at signup, and Stripe would charge a one-time shipping line at signup, during the
free trial. Stripe Checkout cannot put a one-time line on the invoice at the trial's end (`subscription_data` has no `add_invoice_items`). So that
shipping is not charged at all (`trialShippingWaived`): the signup is 0.00, the contract renews with the lines alone, and the merchant does not
collect shipping for that subscription. A decision for the merchant's owner: see REPORT-ROUND3.md. A waived renewal still goes by the method the
shopper chose: the renewal order keeps it at 0.00, and a local delivery goes from its zone's location. A renewal is routed to that location
before its payment settles, because settling can fulfil it automatically.

**What the session asked for decides.** A subscription session records the shipping it asked Stripe to bill on every cycle in its metadata
(`archway_recurring_shipping_minor`, `recurringShippingMetadata`). The contract's delivery price and a trial's free first shipping read that
(`requestedRecurringShipping`), never the cart. A session without the key asked for no recurring shipping: a session made by the earlier code, which
charged its shipping once, renews with the lines alone and no hold. So a deploy needs no quiet window.

## Buyer delivery changes

A signed-in buyer can use [subscriptionContractFetchDeliveryOptions](https://shopify.dev/docs/api/customer/2026-10/mutations/subscriptionContractFetchDeliveryOptions) for an active or paused merchant-billed contract. Supply a shipping address or keep the current destination. The same market, shipping zone and destination country rules apply at checkout and again when the buyer selects a quote. Commerce prices the contract lines through the Rust cart engine. It returns the lowest eligible standard shipping rate and a token valid for 15 minutes.

Send the token, contract ID and the same address choice to [subscriptionContractSelectDeliveryMethod](https://shopify.dev/docs/api/customer/2026-10/mutations/subscriptionContractSelectDeliveryMethod). Commerce checks the customer, contract version, address and current quote while holding the contract lock. A successful selection updates the recurring shipping charge, advances the billing revision and queues one contract update. Fetch a new quote if the selection expires or the rate changes.

This flow supports shop-currency shipping with one delivery group. It cannot switch away from the original checkout rate ID, change an unresolved charge, or quote pickup, local delivery, carrier-calculated rates, discounted renewals with subtotal-based shipping rules or Stripe Billing contracts.

## Stopping renewals after a failure

Use [subscriptionContractFail](https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/subscriptionContractFail) for a merchant-billed contract. An app needs `write_own_subscription_contracts` and must own the contract. The optional actor records who initiated the change. Authorization comes from the authenticated caller.

Failure clears the next renewal date and preserves the recorded payment outcome. A contract that already failed emits no duplicate events. An unresolved charge or an approval for a superseded contract revision prevents the transition. Commerce cannot stop a Stripe Billing schedule through this mutation.

## Trials

**Rule.** A selling plan's `trialDays` is Stripe's `trial_period_days`. The trial starts with no charge and no money event. The first charge is
dated at the trial's end, and it is the first cycle's invoice.

- **At checkout.** A subscription session whose plan has a trial sends `subscription_data.trial_period_days`. All plan lines in one checkout share
  one Stripe subscription. Plans with different trials are refused, like plans that bill on different schedules.
- **The signup order** ships the first delivery free. Each plan line gets a "Free trial" discount (100 percent, one `order_discounts` row) and the
  recurring shipping is not charged (`trialSignup`). A line bought once is charged at signup, as always. For a cart of plan lines only, the order
  totals 0. It is paid with 0 captured and no payment transaction (`settlePayment` writes none for 0).
- **The contract** starts with `cycles_billed = 0`, no last payment status, and `next_billing_at` at the trial's end. Stripe's
  `customer.subscription.*` events then keep that date.
- **The trial's invoice for nothing.** Stripe makes it at signup. It is linked to the signup order but recorded as no billing attempt and no money
  event.
- **Cancelling during the trial** cancels the Stripe subscription without an invoice or proration, so nothing is charged.
- **The trial's end.** Stripe's first cycle invoice is an `invoice.paid` with `billing_reason = subscription_cycle`. It makes one renewal order at
  the contract's price, with its shipping, and one sale. A replay of that invoice, under the same event id or another, makes no second order and no
  second sale, because the order is found by its invoice id.

**A code on a trial checkout.** Stripe's first invoice of a trial takes the session's one coupon off everything payable at signup: the lines off a
plan and a shipping line charged once.
- **What the coupon is** (`signupCouponMinor`). Each discount counts only toward the payable lines it applies to: by its rules (scope, products,
  collections), which each checkout line records (`discountsApplying`), not by the share the cart's rounding gave it. A 0.01 code for every
  product applies to every line, though one line holds the cent. A code for the trial's product takes nothing off a one-time line of another product. The total is capped at the payable lines' cost.
- **A code on some payable lines only is refused** (`trialCouponRefusal`, before Stripe, with a message). One amount_off coupon is spread over every
  payable line, so it could not keep to the lines the code covers. A code that applies to none of them sends no coupon. Stripe can restrict a
  coupon to products (`applies_to.products`), but only by Stripe Product id, and every session line is an inline `product_data` product that Stripe
  makes with the session, after the coupon.
- **An automatic discount on some payable lines is not refused**, because the shopper cannot remove it. Its coupon goes to Stripe, which spreads it
  over every payable line: the shopper pays what the cart quoted, and the order's lines hold Stripe's split, so the discount sits partly on lines it
  does not apply to (Shopify would keep it on its own lines). Each line refunds what it was paid.
- **How the order splits it** (`trialSignup`). Each payable line, and the one-time shipping, takes what Stripe's receipt put on it: the
  `amount_discount` of each session line item, read by `withLineItems`. When that read fails (or the shop has no Stripe client to read with), the event is not consumed while it is less than a
  day old (Stripe sends it again, for up to three days); after that the order is made on the documented split and held for a person. Without a complete receipt it takes Stripe's documented split
  (`stripeCouponSplit`: each share rounded down, the cents left to the largest line, as in Stripe's 10.00/20.00 example: 1.66 and 3.34). The
  example fits this rule; Stripe does not state the rule.
- **Shipping** is recorded net of its part of the coupon, as a shipping discount is, so a shipping refund returns what the shipping was paid.
- **Credits.** Each code is credited with what it took off the lines (the order's discount rows add up to its discount). Each plan line carries a
  "Free trial" discount of its whole amount. A cart of trial lines alone sends no coupon that Stripe could apply later.

**What is due at checkout.** A plan with a trial charges nothing at checkout (`checkoutChargePercent`). The plan's `checkoutCharge`, the
allocation's `checkoutChargeAmount` and `remainingBalanceChargeAmount`, the cart's `checkoutChargeAmount` and the payment page's Pay now all take it
from there. Pay now for a trial is before tax: Stripe adds the signup's tax when the page loads.

**An invoice whose lines come in pages.** Stripe embeds an invoice's first lines in its event (`lines.has_more`). A renewal of 10 plan lines and
its shipping line has 11. The webhook, and the replay, read the rest (GET /v1/invoices/:id/lines, `withInvoiceLines`) before tax is matched. When
that read fails, no order is made from the partial page: the event fails and Stripe sends it again. A shop with no Stripe client (its key is
absent) is treated as a failed read, for the rest of the lines and for an invoice that names no payment intent.

**Matching a renewal's invoice lines.** Each line is matched by amount and quantity. Lines with the same amount are told apart by name: the whole
name in Stripe's "1 × <name> (at …)" (the shipping line carries the method's title), so "Standard shipping" is not "Standard shipping (print)".
A line whose name only it has is matched first; the rest are interchangeable only when their invoice lines carry the same tax.
When the shipping line cannot be told apart (a rate named like a product, at its price, with another tax), the order's shipping tax stays unknown
and its line goes to tax review. A refund of the shipping or of a line then waits for the review (409, preview included, `src/orders/refund.ts`):
until then the order's tax cannot be split between them. After it, the shipping tax is the order's tax less the lines'. The wait is for a
subscription's orders only: a native order in this legacy shape refunds as on m1/v1. Once every line's tax of a subscription's order is known
(a person may clear it to zero), the rest of its tax is the shipping's.

**Market prices.** Storefront plan groups, variant allocations and cart lines quote the shopper's market currency. A percentage applies to
the displayed variant price, including a market override. Fixed discounts and fixed plan prices use the exchange rate without the market's
variant rounding. If the rate is missing, prices stay in shop currency. Subscription checkout still refuses carts priced in a market
(`src/checkout/start.ts`).

**A plan's price on sale.** A cart line's plan allocation quotes the line's own unit price, with a scheduled sale already in it: the price
checkout charges and the contract keeps.

**Recovering a free-trial signup.** A trial's session completes with `no_payment_required` and a 0 total. Admin checkout recovery accepts it when
the checkout owes nothing at signup (`dueAtSignupMinor`), and makes the order and the contract through the webhook's own path. A recovered
subscription then takes Stripe's state: recovery reads the subscription (a read that fails makes nothing) and gives the contract its status and
period. So a late recovery has the trial's real end, and a trial cancelled while the order was missing is recovered cancelled. The contract takes
that state in the order's own transaction: a recovery makes both or neither. A recovery that settles a pending order the webhook made applies that
state with the payment, in one transaction. A recovery of a signup that already has its order applies Stripe's state again, so a repeat repairs it.
A cancellation from Stripe is final: it ends the contract even when it is older than the contract's last change.

**A replayed signup invoice.** A trial's $0 signup invoice is no billing attempt whenever it arrives. That is decided by the invoice (the
subscription's first, for 0) and the checkout's trial, not by the cycles billed so far.

**Tax at trial signup.** If a free trial item includes tax on its recurring price and the session gives a tax total and
a complete item list, Commerce compares that total with tax on one-time items and shipping payable now. If they match, the free trial
line records zero tax. A trial alone can therefore show 130 in line tax and zero in session tax without creating negative shipping tax.
In a mixed cart with another 260 in tax on a one-time line and a session total of 260, the one-time line keeps all 260. Other tax
discrepancies still go through the existing order checks.

**Stripe test mode.** To run the five checks, install the locked dependencies for the engine and admin app, including Playwright and its
Chromium browser. From the repository root run `node scripts/verify-stripe-sub-testmode.ts` with `STRIPE_SECRET_KEY` injected from a
dedicated development account. Only a test secret beginning with `sk_test_` is accepted. Set `CHROMIUM_PATH` to use an existing Chromium
executable. No database or shop credentials are required. To check only the renewal with no browser or Checkout Sessions, pass
`--renewal-only`. Both modes create test objects in Stripe.

The script confirms three hosted Checkouts with artificial buyer details and a Stripe test card. It checks the paid zero invoice and
repeats checkout creation with the same idempotency key, checks `no_payment_required`, and compares the mixed and discounted signups
with `dueAtSignupMinor` and the itemized receipt. A separate test clock advances a subscription to renewal. The matcher must identify
two equal-price lines by their invoice descriptions in either order. Each run creates new test objects and schedules the hosted trials
to stop before they renew. It leaves the test records in Stripe. The output contains only check results and amounts.

**Not verified.** A test-mode run created a free trial Checkout Session. Its URL failed the harness's origin and path check before
browser confirmation. The first invoice, payment status, mixed signup, coupon breakdown and renewal description still need test-mode
confirmation. The PostgreSQL webhook tests use a simulated receipt to reproduce the tax discrepancy. They also deliver the zero
invoice repeatedly under the same and different event IDs. Neither verifies that Stripe itself sends the simulated tax values.

Contracts keep the checkout’s `taxesIncluded` setting even when the market changes. MIT renewals quote the contract’s gross prices and shipping when tax is included. The order stores net amounts and the included tax separately. With tax calculation off, the renewal keeps the flag and records zero tax.

**Known gaps (logged, not fixed).**
- A subscription with a code and no trial: the order records the discount on the items and keeps its shipping whole (as on m1/v1), while Stripe's
  one coupon may also reach the shipping line. Not from this branch. Shopify keeps shipping whole; a trial's signup follows Stripe's receipt instead.
- The fallback split of 5.00 over three 10.00 lines is 1.66/1.66/1.68; Shopify's export gives the extra cent to the first line (3.34/3.33/3.33 for 10.00).
  It runs only when Stripe's receipt cannot be read. Other rounding cases of the fallback (a 2-cent coupon over lines of 2, 1 and 1 cents gives 2, 0, 0)
  are not checked against Stripe.
- Checkout takes the six currencies in `src/money/currencies.ts`; a JPY or KWD checkout is refused before Stripe, so no
  three-decimal case runs.
- A zero-price pickup renews as shipping: the renewal drops a method that costs nothing (as before this branch).
- The orders/paid event is queued for a trial's 0-total signup order, and a code on a trial is used up at signup.
- The contract keeps the discounted shipping when a shipping discount applied at checkout.
- The Stripe clients in `src/tax/status.ts`, `src/tax/registrations.ts` and `src/finance/port.ts` have no connect bound (CHAOS1 F1 covers checkout only).
- The payment page's first paint shows the order's full total beside a trial's Pay now (Total 15.00, Pay now 0.00); Stripe.js refreshes the total.
- A cart past Stripe's item limits (21 recurring lines, or 20 recurring and 20 one-time lines and paid shipping) fails at Stripe, as before this branch.
- A product's variant `sellingPlanAllocations` (not a cart line's) still quote the plan from the list price during a scheduled sale.

## A draft's status and next billing date

- `subscriptionDraftUpdate` takes `status` (`ACTIVE`, `PAUSED` or `CANCELLED`; `EXPIRED` and `FAILED` are refused) and `nextBillingDate`. The draft keeps
  them (`cm__subscription_drafts.contract_status` and `next_billing_at`, db/0804) and changes nothing else until `subscriptionDraftCommit`.
- The commit moves the contract with the same Stripe changes and events as the pause, resume, cancel and `subscriptionContractSetNextBillingDate`
  actions (`planStagedChange` in `src/subscriptions/contracts.ts`): the lines first, then the status and the date, then one write of the contract with
  one `subscription_contracts/update` and the `pause`, `activate` or `cancel` event. A status the contract already has asks Stripe for nothing and
  queues no transition.
- Everything is checked before Stripe is asked to change anything, the lines included. A resume and a date are one Stripe update, so a date Stripe
  refuses leaves the subscription paused.
- A date needs an active contract after the commit (the draft's status is `ACTIVE`, or it sets none and the contract is active), no skipped cycle ahead,
  no skip or unskip under way, and a time from now to 730 days away. `subscriptionContractSetNextBillingDate` keeps the same rules. Both hold the
  contract's lock while they ask Stripe.
- A draft that cancels cannot also change its lines (any field, attributes and plan name included), delivery price or discounts. A note and the
  contract's attributes are still committed. A cancelled contract takes no draft.
- When the answer to a status or date change is lost, the commit reads the subscription. If it cannot tell how the change ended, the request is
  `outcome_unknown` and the draft stays open: run it again with the same Idempotency-Key. Each run reads Stripe first and sends nothing Stripe already
  has, which a cancel needs (Stripe ignores the idempotency key of a `DELETE`). The key is made from the draft, the contract and the change, with the
  draft's `create_attempt`, which goes up with each run that asked Stripe for the change, so a retry is never answered from an earlier run's key.
  A cancel is sent once, with no client retry: a retried `DELETE` of a subscription that ended is answered 404. A 404 that Stripe cannot be read
  after is an unknown outcome, not a refusal.
- When Stripe's own event brings the status a run asked for to the contract before the run is retried, the retry commits the rest of the draft (its
  note, for one) on top of it. That holds only for a draft that asked Stripe for that status, when that event is the contract's one change since the
  draft was opened. Any other change makes the draft stale (`STALE_CONTRACT`).
- Stripe pauses a subscription itself (`status: paused`) when a trial ends with no payment method. Only Stripe's resume endpoint ends that pause, and
  Archway does not call it, so a draft that resumes such a subscription is refused.
- The commit is held to the strictest policy of `cm.subscription.draft_commit` and of each action it does: cancel, pause, resume, set the next billing
  date (`affectedActions` in `src/governance/policy.ts`). Base authorizes one action per request and cannot judge them all at once, so with Base
  deciding such a commit is refused (`separate_approvals`): make the status or date change with its own action, then commit the rest of the draft.
- What is asked for, and approved, is the draft as it was then: the request holds its status, date and a digest of every value it would commit. A draft
  edited since is refused and stays open; commit it again to ask for the new values.
- A draft of a new contract takes only `ACTIVE` and no date: its `nextBillingDate` is the one it is made with.

## Contract attributes and Stripe Tax on API-made contracts

- A contract keeps custom attributes of its own (`cm__subscription_contracts.custom_attributes`, db/0789). A contract made at checkout starts with
  its order's attributes, without the importer-only keys (`shopify_order_name`, `shopify_tags`, `taxes_included`); `subscriptionContractCreate` and
  `subscriptionContractAtomicCreate` take `customAttributes`; `subscriptionDraftUpdate` replaces them and the commit writes them. Those three
  refuse the importer-only keys with a userError naming the key, and a contract never shows or renews with one, even if its row holds one: a
  renewal that carried `taxes_included` would tell webhook subscribers its tax-exclusive prices include tax. Each renewal order
  carries them as its attributes (the webhook's `note_attributes`). A contract made before 0789 holds NULL and reads its origin order's. Erasure sets
  them to `[]` on every contract and draft of the person.
- On a Stripe Tax shop a contract made through the Admin API is made with `automatic_tax: { enabled: true }`, tax-exclusive prices and Stripe's
  shipping tax code on the shipping item, as a checkout's subscription is. A tax-exempt customer's (`cm__customers.tax_exempt`) is made without
  automatic tax and with no tax behaviour on its prices, as their checkout is (tax mode `none`): its invoices charge no tax.
- Stripe taxes a subscription where its Stripe customer is (docs.stripe.com/tax/customer-locations): the customer's shipping address, else their
  address, else the card's billing address. That customer is shared by every contract and checkout of the person, and the contract's delivery
  address never reaches Stripe. So Archway does not write to the Stripe customer: at the commit, before anything is made at Stripe, it reads that
  location (`StripePort.customerTaxAddress`) and refuses with a userError on the delivery address a contract whose delivery address has another
  country, province or state, or postal code (compared without case or spaces; a US ZIP+4 against a 5-digit ZIP counts as another). With no
  location at all the userError is on `paymentMethodId`. The message does not send staff to change the Stripe customer: it is shared, and
  changing its location changes the tax on every other subscription of that customer; it suggests a separate Stripe customer or a person who
  looks after the Stripe account. A contract with no delivery address needs only a location. A delivery address with no
  country, or no postal code where the country's addresses have one, is refused at the draft; Stripe's `customer_tax_location_invalid` is still
  answered on `paymentMethodId`. Not checked in Stripe test mode.
- Checkout contracts inherit the first order's shipping address and option title. To change future deliveries, open a draft with
  `subscriptionContractUpdate`, pass a full mailing address in `subscriptionDraftUpdate` under `deliveryMethod.shipping.address`, then call
  `subscriptionDraftCommit`. Omit `shippingOption.title` to keep the current title. The draft previews the destination before commit.
  The original order stays unchanged. A draft supports shipping only. Existing checkout routing metadata stays on renewals.
- At commit, a draft address edit on any existing contract checks the shop's current shipping zones and markets. If the shop has active
  shipping zones, a shipping address must fall within one that has an active rate. The address must also stay within the checkout's priced
  zone and market, or within its local delivery zone for local delivery. Without a checkout market, any market serving the new address must
  bill in the contract currency. Commit reports violations on `draftId`. Pickup contracts and cancelling drafts cannot change addresses.
- Checkout contracts recheck a draft-edited address on renewal. If it no longer qualifies, the renewal goes on hold with the reason.
  Admin API contracts (`originOrderId === null`) renew using the merchant-supplied address without automatic destination holds.
- For Stripe Tax, commit checks the proposed destination against the shared Stripe customer location. A mismatch blocks the change.
  Commerce records the tax Stripe collected on the paid invoice. Earlier renewal orders retain their own tax regions.
- A renewal order that Stripe Tax taxed (a Stripe Tax shop and a customer who is not tax-exempt) was taxed where the shared Stripe customer is, for
  the contract's address. While its contract is not cancelled or expired, its shipping address cannot move to another country or province or state
  than that address's (409, or an `orderUpdate` userError); a new address in the same region is an ordinary edit. Provinces and states are
  compared by their code, read from a code or a name without case, spaces or accents ("Ontario" and "ON" are one); a province that a side does
  not give, or that cannot be read (a country with no province list, an unknown name), is no difference, so only the country is compared. A
  renewal order is one the renewal invoice made (`createRecurringOrder`): it carries the contract's id and is not the contract's first order.
  The first order, renewal orders that Stripe Tax did not tax, and the renewals of a contract that has ended change as any order does.

## Tests

- `src/subscriptions/trial-tax.test.ts` checks trial-only and mixed receipts, one-time shipping, missing tax and mismatched totals.
  `src/subscriptions/trial.test.ts` posts both tax cases through the webhook and verifies the stored order, lines and payments under replay.
- `scripts/verify-stripe-sub-testmode.test.ts` checks key, response mode and hosted checkout URL restrictions without calling Stripe.
- `src/subscriptions/renewal-shipping.test.ts`: the recurring shipping line, a renewal order's shipping, method, tax and total; a refund suggestion
  and an edit of that order; a replayed cycle invoice.
- `src/subscriptions/trial.test.ts`: the session's trial, a signup with no payment row or billing attempt, a cancel during the trial, and the
  trial's end charging once under replays. The clock is each Stripe event's `created`.
- `src/subscriptions/renewal-tax.test.ts`: an item and shipping at the same price keep their tax, by name or as interchangeable lines; a uniquely
  named line is matched first, and names are matched whole.
- `src/subscriptions/renewal-shipping.test.ts` also: an invoice whose lines come in pages, whole, paged, or with shipping on the first page, makes
  the same renewal and the same shipping refund; a failed read makes no order.
- `src/subscriptions/trial.test.ts` also: a code spread pro rata over payable lines, a capped code, a 20-line all-trial cart, a plan line on sale,
  and recovery of a trial signup. Round 4: a code restricted to the trial's product, a code on some payable lines (refused), a coupon over one-time
  shipping, Stripe's receipt of the split, and a late recovery (trial end, cancellation).
- `src/subscriptions/coupon-split.test.ts`: the model of Stripe's split on its documented 10.00/20.00 example.
- `src/subscriptions/renewal-shipping.test.ts` also (round 4): a waived local delivery keeps its method and location, a shipping refund waits for
  the tax review, and a shop with no Stripe client does not consume a paged or intent-less invoice.
- `src/edge/subscriptions.test.ts`: a renewal invoice without the contract's shipping line is held for a person.
- `src/subscriptions/subscriptions.test.ts`: the session's shipping line recurs, and a digital plan line beside a shipped one-time line keeps
  one-time shipping.
