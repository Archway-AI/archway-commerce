# Order money ledger, step 1

Step 1 adds the ledger tables (`db/0723_order_money_ledger.sql`), the planner (`src/money/ledger.ts`) and the rules (`base.cm_money_rule_rows`, which `scripts/check-invariants.sql` reads). `src/money/append.ts` is the one writer. Nothing writes the ledger yet: no code in checkout, refunds, edits or returns calls `append`. The model's cases are in `src/money/ledger-cases.ts`, and `scripts/money-mutate.ts` runs planner mutations against them.

This page records how the writer locks, how the ledger behaves under row-level security, and the conditions that step 2 must settle before a writer calls `append`.

## Lock order

`append` locks the order row (`select ... from base.cm__orders ... for no key update`, `lockOrderMoney`) before it reads or inserts anything: the order row first, then the ledger rows (entries, flags, the command row). That lock serialises appenders on one order. The lock is `for no key update`, not `for update`: a child row of the order (a refund, an edit) takes a key-share lock on the order through its foreign key, which `for no key update` does not conflict with. So a step 2 caller may write today's child rows before or after it appends. A transaction that appends to several orders first calls `lockOrdersMoney(tx, orgId, ids)`, which locks them all in id order. Two transactions that name the same two orders in opposite order then wait instead of deadlocking.

## Row-level security

With the optional forced tenant policies (`db/activation/tenant_rls.sql`), a transaction sees only the org bound in `app.org_id`.

- `append` refuses `no_org_bound` when row security is active on `base.cm__orders` and `app.org_id` is unset or names another org. It
  used to answer "order not found". It writes nothing.
- `base.cm_money_rule_rows` reads through the same policies. With no org bound it returns 0 rows, silently. Run the rules with the org
  bound, or as a role that sees every row (superuser or BYPASSRLS). The SQL does not detect this (db/0723 is frozen).
- The activation SQL protects the `cm__` tables that exist when it runs. Tables created later, such as the ledger tables of db/0723 on a
  database activated before 0723, stay unprotected until the activation runs again. Rerun `db/activation/tenant_rls.sql` after any
  migration that adds a tenant table.

## Step 2 entry conditions

Step 1 records these and does not fix them. Step 2 starts only when each one is settled.

1. **Closed (Step 2A): zero-total market order later edited to add paid lines.** `shopShare` (`src/money/ledger.ts`) and `readHeader`
   (`src/money/append.ts`) keep zero amounts at `0`, and convert non-zero entries on a zero-total market order using the anchored shop
   ratio from the first non-zero edit (`shopTotal` / `shopAnchor`) or the order's frozen `exchange_rate` (matching
   `src/markets/convert.ts:toShopMinor`), refusing `shop_rate_required` when neither is supplied rather than booking shop amount `0`.
   Tests: `src/money/ledger.test.ts`, `src/money/ledger-cases.ts`, `src/money/ledger-db.test.ts`.
2. **Closed (Step 2A): first-touch placement before `cancel` or `tax_refused`.** `plan` (`src/money/ledger.ts`) refuses `cancel` and
   `tax_refused` with `placement_required` when an order has no prior placement, and `ensurePlaced` (`src/money/append.ts`) idempotently
   books a `first_touch` placement under the order lock before pre-ledger commands run, preventing orphan `P1a_order_total` alerts.
   Tests: `src/money/ledger.test.ts`, `src/money/ledger-db.test.ts`.
3. **Closed: tax-inclusive shipping.** Shipping is booked the way a line is: `amount_minor` is the gross price, and `included_tax_minor`
   is the tax inside it. Tax in the wrong column is refused by name: `shipping_incl_missing` on a tax-inclusive order,
   `shipping_incl_excluded` on a tax-exclusive one. Test: `src/money/shipping-incl-db.test.ts`.
4. **A booked refund that fails later frees the share it consumed, and today's calculator does not know it.** Input: 3 units worth 100,
   refund 33, then 34, the first fails after booking. The ledger values the next unit 33 (the freed share). Today's
   `calculateRefundMath` counts one unit refunded and asks 34, which would refund 101 on a line of 100. At G = 0 the ledger refuses
   today's 34 (goodwill_exceeded), and if today's row is written anyway P1d reports it. The planner cannot fix this: the ledger's value
   is the correct one (the line's units sum to its value), and today's count-based `alreadyRefundedQty` is what overruns. The fix is in
   `src/orders/refund.ts` and `refund-calc.ts`: the step 2 writer takes each unit's value from `lineShares(entries, line).take(qty)`. The
   ledger values a unit with refund-calc's own `share`, so the two use one rounding rule.
5. **Closed (Step 2A): quantity-based return claims (`db/0947_money_ledger_step2_prep.sql`).** Migration `0947` widens `cm_ome_quantity`
   on `base.cm__order_money_entries` (leaving `db/0723` untouched) so return-tied line `reserve`, `unreserve`, and `refund` cells carry
   explicit claimed `quantity` (allowing `amount_minor = 0` for 100%-discounted returned units). `fromReturns` (`src/money/ledger.ts`)
   counts remaining return units from cell `quantity` instead of inferring from cash, `book_refund` copies `quantity` from reserves, and
   P1d verifies claimed units match return cell quantities. Both zero-value double-claims (refused `P4_line`) and partial-payout wrong-return
   attribution are fixed. Tests: `src/money/ledger.test.ts`, `src/money/ledger-cases.ts`, `src/money/ledger-db.test.ts`,
   `src/money/ledger-schema.test.ts`.
6. **Refund tax across legs and targets.** The planner puts a refund leg's tax part on the targets that hold the tax, never on a line or
   on shipping that holds none (`spreadTax` and `legTaxes`, `ledger.ts`). It orders the legs by the payment they refund, so the same
   legs in any order give the same cells. A declared target keeps its own tax, and the declared amounts only split the cash. A return
   take carries its return credit's own tax. A line's engine tax follows the line's own tax bucket, whichever charge returns the cash,
   as Shopify records refund tax per refund line item. `stripe_tax_split` refuses tax that no recorded engine fact of the refunded lines
   holds and no non-engine leg can carry: a line whose tax fact was never recorded, or shipping taxed on a Stripe-kept charge whose cash
   goes back on an engine charge. An engine leg is held to its own bucket (`stripe_tax_bucket`) only in a refund that pays out credit
   with no line or shipping named. Tests: `src/money/tax-spread.test.ts`, `src/money/refund-property.test.ts` and
   `src/money/engine-tax-db.test.ts`.

   **What today's writer does.** `allocateOrderRefund` (`src/orders/payment-intents.ts`) sends credit back to the payment that bought it
   in two cases only: a return-tied refund (`returned` given) and credit that an edit left on the order (`creditLeft > 0`). Every other
   refund calls `allocateLegs(legs, amount)`, which takes the edit payments newest first, then the order's own payment, each up to its
   room. So on a settled edited order, today's legs often put a line's cash on a charge that did not pay for it. The planner accepts that
   when every charge involved records its tax with the engine. It refuses mixed Stripe-kept and engine charges (`stripe_tax_split`),
   because Stripe lowers a kept charge's tax only when that charge itself is refunded. Two such shapes stay open for LEDGER2B: a
   Stripe-kept original charge holding the shipping, with a shipping-only refund sent to the engine edit payment; and the reverse. The
   writer must send this cash to the charge that paid for the line, in `src/orders/payment-intents.ts`.

   **Open for LEDGER2B: kept tax booked on an engine leg.** One refunded line's unused recorded engine tax can back another line's tax, so
   an engine leg can carry a Stripe-kept line's tax. Example: Stripe-kept pi_orig pays A 1100/100 and shipping 550/50; engine pi_edit pays
   2 x B 2400/400. Shipping 550 + 1 B on pi_edit 1750 is accepted: pi_edit carries 250 tax, 50 of it shipping's kept tax. The kept bucket
   on pi_orig is not lowered, so `stripe_tax_due` opens; line tax stays exact. A + shipping + 1 B on pi_edit 2400 + pi_orig 450 is
   accepted the same way (pi_edit carries 350, 150 of it kept tax; flagged). The cause is the engine-leg step and the pooled tax cap in
   `legTaxes`. The exact cure is a cap per line, which would refuse refunds accepted today, so it needs an owner's call.
   `src/money/engine-tax-db.test.ts` pins both shapes as they behave today.

   **Per-charge refund tax (a pinned convention).** Refund cash tax is exact per line, per tax bucket and per order. Across tenders with
   no engine tax owner (gift card, plain Stripe, Stripe-kept), `legTaxes` shares the remaining tax pro rata by each leg's cash, with no
   cap per tender. How refunds are grouped can therefore move a few minor units of refund tax from one of those tenders to another. For
   example, A 100 (tax 20) and B 100 (untaxed) are paid by gift card 100 and card 100. One refund of both books 10 tax on each tender.
   Refunding A (gift card 80, card 20) and then B (gift card 20, card 80) books 16 and 4. Nothing reads refund tax per tender: `Tender`
   has no tax field, and `cashTax` and `stripeTax` are order totals. Shopify keeps refund tax per refund line item, so parity is not
   affected. `src/money/engine-tax-db.test.ts` pins this convention. If a report or export ever reads refund tax per charge, cap each
   non-engine leg's tax at what that leg holds, or derive the figure at read time.

   **Open.** Partial shipping rounds a cent apart from today's writer in 34 to 49 of about 47,700 refunds per seed. A failed-leg
   concession can leave shipping value tax above cash tax while shipping still has a balance. Condition 5 covers claims on zero-value
   return units.
7. **Closed (Step 2A): writer-target splits and cumulative rounding.** Passing today's split via `targets` overrides the planner's
   open-amount spread (7a: shipping + tax first — 3 x 1000 plus shipping 500, refund 1 B + shipping paying 700 books shipping 500 and
   line B 200) and tie-break order (7b: cumulative line rounding `333, 334, 333`). Both cases are verified end-to-end against P1d in
   PostgreSQL 18. Tests: `src/money/ledger-cases.ts`, `src/money/ledger.test.ts`, `src/money/ledger-db.test.ts`.
8. **Closed (Step 2A): per-return unit overclaim accounting in P1d (`db/0947_money_ledger_step2_prep.sql`).** `base.cm_money_rule_rows`
   now sums claimed units per `(org_id, order_id, line_id, return_id)` across all return-tied `refund`/`reserve`/`unreserve` cells and
   flags `P1d_claims_beyond_return_credit` whenever any return's total exceeds its `return_credit` units (or goes negative), catching
   overlapping-set overclaims (`R1+R2` and `R2+R3` overclaiming `R2` even when an unused `R4` masks the whole-line total). Tests:
   `src/money/ledger-cases.ts`, `src/money/ledger-db.test.ts`, `scripts/money-mutate.ts`.
9. **P1d treats refund lines written before `subtotal_minor` and `tax_minor` existed only approximately.** Lines from before db/0710 hold 0
   in both columns (and lines from before db/0712 may hold the value where a part was paid). The rule falls back to `amount_minor` as the
   units' value when `subtotal_minor` is 0 and `amount_minor` is positive. That is sound only for an untaxed line paid in full. It reports a
   taxed legacy line, a legacy line paid 550 of 1000, and a pre-db/0712 line that holds 1000 where 550 was paid; it does not see a subtotal
   lowered by 1 when part of the claim is on a return, or 1 moved from `amount_minor` to `tax_minor` with the sum unchanged. Step 2 either
   backfills the two columns from the refund history or scopes the rule to refunds created after the migration.
10. **A received return is credit in the ledger at once; the edit balance counts it only when the return is refunded.**
   `src/orders/balance-formula.test.ts` computes the edit balance of `src/orders/edit-balance.ts` and the ledger's `derive().position`
   on the same 40 histories. Input: 2 x B at 1000, paid 2000; a return receives 1 B. The ledger's `return_receive` writes
   `return_credit` -1000, so its position is -1000 (the shop owes 1000). The edit balance stays 0: `protectReturnCredits`
   (`src/returns/store.ts`) reserves that credit apart, so an edit cannot spend it, and `moneyTimeline` counts it only when the return's
   refund is recorded. After the refund both read 0, and on the other 37 histories (and at every other step) they are equal. The test pins
   the gap (edit balance less the received, unrefunded credit equals the ledger), so a change on either side shows. Step 2 settles which
   reading a payment link and the admin balance panel show while a received return waits for its refund: the ledger's (credit owed now) or
   today's (credit reserved, not owed). The cross-check does not cover a late Base refund that owes the credit an edit spent
   (`shortfalls`, the ledger's `debt`), an absorbed cut, or the legacy null-`write_seq` order.

## Rules that read one direction only

**Closed (Step 2A, `db/0947_money_ledger_step2_prep.sql`) for P1b, P1c, and P1e.** Migration `0947` adds all three reverse-direction
branches to `base.cm_money_rule_rows` (leaving `db/0723` untouched) and pins `SET search_path = pg_catalog, pg_temp`:

- `P1b_edit_entry_without_edit`: flags any `edit_change` (`source_kind = 'edit'`) whose `source_id` names no `cm__order_edits` row.
- `P1c_refund_cells_without_refund`: flags any non-zero net refund cash or return-unit claim (`kind = 'refund'`, `source_kind = 'refund'`)
  whose `cm__refunds` row is missing, failed, or pending with no open reservation.
- `P1e_payment_entry_without_txn`: flags any `payment` (`source_kind = 'payment_txn'`) whose `cm__payment_transactions` row is missing,
  not `succeeded`, or not in `('sale','capture','manual')`.
- `P11_status` (unchanged limitation): `append` writes `financial_status` from `derive` (`ledger.ts`), and P11 derives the status again
  in SQL from the stored entries. So P11 catches divergence between the two derivations and external overwrites, not a shared defect.

Tests: `src/money/ledger-cases.ts`, `src/money/ledger-db.test.ts`, `scripts/money-mutate.ts`.
