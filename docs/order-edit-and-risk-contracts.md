# Order edit and order risk: contract notes

Where an outward contract is Shopify's, the code follows it. This file records the places it does not, with the reason.

## `orders/risk_assessment_changed` webhook

Follows Shopify's webhook: the order's gid is `admin_graphql_api_order_id`, and `risk_level` is lowercase (`low`, `medium`, `high`).
The fixture is `src/orders/contracts/orders-risk_assessment_changed.json`; `src/orders/risk.test.ts` compares the serialized body with it.
Verify the field list against Shopify's current documentation before release.

Departures, all additive: `order_id`, `previous_risk_level`, `provider_title`, `facts`, `held` and `created_at` sit beside Shopify's keys. None renames or retypes one of Shopify's.
The admin API keeps the GraphQL enum (`LOW`, `MEDIUM`, `HIGH`) in `GET /orders/:id/risk` and in `riskLevel`; only the webhook body is lowercase.

## Tax on order edits and draft orders

In a shop on Stripe Tax (`taxMode: stripe_tax`) an order edit recalculates tax, as Shopify does. The staged order carries the new tax; the commit puts the difference in the balance.
A paid increase is recorded as its own Stripe Tax sale using the calculation saved with the edit. A payment that covers several edits credits each edit separately.
A refund or a credit toward another item reverses the removed merchandise against its original sale. If the shop turned Stripe Tax off after charging it, an edit that needs a new quote returns 409 `TAX_RECALCULATION_REQUIRED`. The one-step edit (`POST /orders/:id/edits`) uses the same quote as the staged edit.
Removing merchandise credits its share of the original tax. For a single original Checkout line, subtract the shipping tax on the original receipt from the order tax. Other automatic Checkout lines without a tax snapshot require a unique match to the paid Stripe session item before their return or an edit that changes their amount. New merchandise carries the tax from its own quoted lines. Shopify also describes new products as separate transactions when explaining VAT on edited orders. [Shopify Help Center](https://help.shopify.com/en/manual/taxes/uk/uk-tax-migrate#troubleshooting-uk-vat-issues)

Where Archway differs from Shopify:

- If Stripe Tax cannot answer, the edit's tax is `pending`, the commit is refused, and `POST /edit-sessions/:id/recalculate-tax` asks again.
- A mixed edit credits the paid tax on removed merchandise and records the quoted tax on added merchandise. The payment link collects the net balance. If the engine cannot identify a historical tax line, the order shows a reconciliation reason.
- A received return reserves the quantity and credit for its units. An edit that would consume that credit returns 409 `RETURN_CREDIT_RESERVED`. A later payment link collects only the amount still owed after earlier edits and refunds.
- A refund may take any amount up to the money received less earlier refunds, as in Shopify. Lines named in `refundLineItems` must be on the order, with no more units than are left to refund on each and no more money than those units are worth; otherwise the refund returns 409. When an edit spent the order's credit on an item the order keeps, a refund that takes that credit is not refused. A refund a person makes (in the admin or the API) and a refund made in Stripe's dashboard book nothing as owed; each raises the order's attention reason with the amount and who made it. A Base refund asked after the spend is the same: nothing is owed, and the flag names the amount and who asked. Only a late Base refund (Base was asked for credit the order had, and an edit spent that credit before the refund was recorded) books that credit as owed, with a flag naming the amount and who asked. A Base refund naming lines the order cannot refund is recorded and flagged, never trusted.
- When the tax rate changed between the sale and an edit, the credit for the removed merchandise is taken off the edit's own sale at the credit's own amounts and tax. If no added line can give that tax back, the order shows a reconciliation reason and nothing is reversed.
- A renewal keeps invoice tax and the invoice line ID when the paid receipt identifies the line. Migration 0728 makes historical renewals eligible for recovery from the stored invoice. Ambiguous amounts stay in review.
- Older draft and edit lines can lack a paid tax snapshot. Migration 0727 recovers exact single-line amounts. The tax sweep uses the historical Stripe sale or collection calculation for other lines. A return on a line that still needs an allocation returns 409 `TAX_RECONCILIATION_REQUIRED`. The order line's `tax_recovery_state` is `pending` while a lookup is due or `review` when the historical source cannot identify that line. A person who finds that line's tax in Stripe clears the review with `POST /admin/v1/orgs/:orgId/orders/:id/lines/:lineId/clear-tax-review` and `{taxMinor, reason}`. This is the level 1 action `cm.order.clear_line_tax_review`: a person asks for it (no app or agent key), and another person approves it unless the owner asks. The line becomes `known` with that tax, as if the sweep had read it. The ledger keeps who asked, who approved, and the reason. The `orders/line_tax_review_cleared` event repeats them. All the order's lines together hold no more tax than the order was charged: a figure above the order's tax less what its other lines hold is refused with 409. The person may correct the figure once, while the line has no return; an edited line, a line that was never in review, or a second correction is refused with 409. When no line of a renewal is left in review, the order's "cannot be matched" reason is cleared.
- A draft order returns `tax: {status}` (`none`, `manual`, `exempt`, `calculated`, `pending`). A pending draft cannot be completed.
- In a shop with tax off, a draft still accepts a typed `taxMinor`. Removing units from a completed draft credits their share of that tax. Shopify's draft has no tax override, so a Stripe Tax shop refuses `taxMinor` (an exempt draft ignores it and stays at zero).

## Edit settlement after the merge with m1/v1 (TAXREC1)

PR #39 was merged with m1/v1 at 99078ee2. What the edit settlement does now:

- Migrations: PR #39's seven files are `0724` to `0730` (`docs/migrations.md`), above m1/v1's `0723_order_money_ledger.sql`.
- Clock: an edit's id (a UUIDv7) and the moment Base was asked are stamped by the database clock: `dbNow` of `src/db/clock.ts`, read through `src/orders/money-clock.ts`. The edit takes that time when it holds the order's lock. A refund's, a payment's and a Base request's times come from the application clock, so the money timeline orders edits and refunds by `write_seq` (db/0517, taken under the order's lock), and places a payment or a Base request by time: before the first refund that is later on the same clock, and before an edit only when it is also earlier than the edit's time (`timelineMoney` in `src/orders/edit-balance.ts`).
- Settlement: committing an edit puts its price difference (tax included, from the Stripe Tax quote) in the order's balance. A positive balance is collected by a payment link or marked as paid; the payment is one sale, allocated to the edits it covers (`cm__order_edit_tax_payments`), and its tax increase is recorded as the edit's own Stripe Tax sale. A credit toward an added item moves the removed merchandise's tax onto the edit's sale (`cm__edit_tax_transfers`). A negative balance is refunded through `cm.payment.refund`.
- A payment on an intent that another order's sale already holds is not acknowledged (PR #83): the event is kept for retry and nothing is booked. A subscription invoice never links an intent tagged by an engine payment (`checkout_id`, `order_edit_id`, `draft_order_id`, `return_settlement_id`).
- m1/v1's FENCE1 (`src/orders/fence.ts`) still refuses item refunds and returns on an edited order, and edits while an item refund or a return is live. A refund by amount is always allowed. So PR #39's tax reversal on a return of an edited order is not reachable until the fence is lifted.
- m1/v1 refused edits on an order that was charged tax until tax on edits was rebuilt (`assertNoTax`). PR #39 is that rebuild, so the refusal is gone.

## The order's balance: one formula (TAXREC1)

The live balance of an order edit (`src/orders/edit-balance.ts`, `moneyTimeline` and `balanceAtTotal`) and the money ledger's planner (`src/money/ledger.ts`, `derive`, PR #54 step 1) use the same definition. The ledger has no writer; nothing here wires it into a route. `src/orders/balance-formula.test.ts` computes the balance both ways on the same histories and asserts they are equal.

Terms. All amounts are minor units of the order's currency, tax included.

- **Charged**: what the order costs now. The placed total, plus every edit's price difference (its tax difference is inside it), less what a refund gave back as value: refunded units, a return's credit, goodwill. In the ledger it is the sum of the value book (`sale`, `edit_change`, `units_refunded`, `return_credit`, `concession`, `debt`, ...).
- **Payment**: money in. A succeeded `sale`, `capture` or `manual` payment transaction: the checkout's sale, an edit's payment link, a mark-as-paid, an exchange's settlement. In the ledger, a `payment` entry.
- **Refund**: money out, whoever sends it (admin, API, Base, Stripe's dashboard, a return). A refund that has not failed counts; a pending one counts in full (in the ledger it is a reservation until it is booked). In the ledger, a `refund` entry, or a `reserve` while pending.
- **Net paid**: payments less refunds (less dispute losses in the ledger).
- **Balance** (`owed`): charged less net paid. Positive: the customer owes it, and a payment link collects it. Negative: **credit**, which the shop may refund. Zero: settled.
- **Tax transfer**: an edit's tax moved between Stripe Tax transactions (`cm__edit_tax_transfers`: a removed line's tax reversed against its original sale and applied to the edit's new sale). It changes which Stripe Tax transaction holds the tax, not what the customer pays, so it is not in the balance. In the ledger it is the `stripe_tax` book, which has no position.

Sign convention: positive is the customer's debt to the shop, negative is the shop's debt to the customer. A refund is a positive amount out.

The rules, in the order events held the order's lock (edits and refunds by `write_seq`; an edit's id is a UUIDv7 stamped by the database clock, `src/orders/money-clock.ts`):

1. A payment lowers the balance by its amount.
2. An edit raises the balance by its price difference (a cut lowers it).
3. A refund first settles credit: up to the credit there is, it lowers net paid and nothing else, so the balance rises toward zero. The rest of the refund gives back value (units, a return, goodwill): charged and net paid fall alike, so the balance does not move. A refund is never money the customer owes (OWEDFIX1), with one exception: a late Base refund (rule 5).
4. After every event the credit is at most what the customer has net paid (OWEDFIX2). A cut that absorbed a refund by item counts as settled while that refund is live.
5. A Base refund asked while the order had credit, and recorded after an edit spent that credit, owes the part the edit spent (`shortfalls`). In the ledger that is a `debt` entry.
6. The balance is never below minus what the shop still holds (captured less refunded less pending).

One known difference, recorded as condition 10 of `docs/money-ledger-step1.md` Step 2: between a return's receipt and its refund, the ledger already counts the return's credit, and the edit balance does not (it reserves that credit apart, so no edit can spend it). Once the return is refunded both agree. The cross-check pins that gap.

## Automatic fulfilment and Stripe risk

When **Hold high-risk orders** and automatic fulfilment are on, a paid Stripe order waits for its charge's Radar outcome. A charge can arrive before or after payment settles. An invoice payment can recover its charge from Stripe using the invoice's payment intent. Staff can release a hold to resume automatic fulfilment.

When a fulfilment order refuses automatic fulfilment (on hold, no stock to take), the order's attention flag gets one segment for it, `Automatic fulfilment did not run (fulfilment order N): reason`. A rerun replaces that segment, never adds a second. The segment goes when that fulfilment order is shipped (by anyone: the rerun, the admin, the API) or cancelled, and all of them go when the order is fulfilled or cancelled (`src/orders/attention.ts`, `refreshFulfillmentState`). The reason is for staff: the shopper's status page says only that the order is being reviewed, and says nothing once the flag is clear. Releasing the hold of a fulfilment order runs the automatic fulfilment again for the order, as ending the order's own hold does: the fulfilment order that was refused for its hold is shipped at once (or refused again, for its new reason, which replaces the segment).
