# reconciler

Read-only comparison of Stripe's and Commerce's records of money, in integer minor units. It reads one snapshot and prints a report. It suggests corrections for a person to decide on and never applies one.

## What `agree` means

`agree` (exit 0) means Stripe's own listing confirmed Commerce's money. All of these hold:

- The Stripe listing covers every shop in the Commerce set.
- At least one record of every shop was compared.
- Every compared payment and refund matched in shop, currency, payment, status and amount.
- No record was left not comparable.
- Every charge and refund in the saved Stripe lists that moved money names its shop.

Absence of evidence is never agreement:

- A record held only in Commerce's stored copy of a Stripe webhook (`stored_event`) is not comparable (`stored_event_only`). It is what Commerce booked from, so agreeing with it proves nothing.
- A shop the listing does not cover is not comparable (`merchant_not_covered`, set `merchants`). This includes every shop when there is no listing at all.
- A covered shop where nothing was compared is not comparable (`nothing_compared`). A snapshot with no shop is `incomplete`.
- A key with a record outside the listing's `period` is not comparable (`outside_listing_period`), not missing.
- A charge or refund that moved money and whose shop cannot be told (`provider.unattributed` in the snapshot) is not comparable (`shop_not_named`), once for every covered shop, because it may be any of them. A declined or uncaptured charge and a failed or canceled refund moved none.
- Commerce's record of such a charge or refund (by payment intent, charge id or refund id) is not comparable (`shop_not_named`), not missing.
- An order with captured money but no succeeded sale, capture or manual payment, and no listed capture, is not comparable (`order_without_transaction`).
- A payment with captures on both sides of the period's start or end is outside the period.
- A record Commerce holds and a covering listing lacks is a difference (`capture_missing_at_provider`, `refund_missing_at_provider`).

Commerce's stored copy of a webhook can be older than Stripe's listing, because webhooks arrive in any order. When it differs from the listing and the listing and Commerce differ too, that is `provider_sources_disagree`. Otherwise the stored copy is only shown, in `stored_event_disagreements`, and changes no result.

Not comparable makes the result `incomplete` (exit 2). Any difference makes it `differences` (exit 1). A malformed snapshot exits 3.

Money Stripe never held is skipped and counted in `skipped`, with a reason:

- Orders imported from Shopify (`shopify:...` ids): `imported_from_shopify`.
- Payments marked paid by hand (`manual:...`): `marked_paid_outside_stripe`.
- Gift cards: `not_provider_money`.
- Uncaptured authorizations: `nothing_captured`.
- Refunds that failed or were canceled on the only side that has them: `refund_never_paid`.

Currencies whose minor units differ between Stripe and Commerce (ISK, UGX, MGA, and the three-decimal BHD, JOD, KWD, OMR, TND) are not comparable.

## Making a snapshot

1. Save Stripe's lists for the period as JSON, with a margin either side. Use the Stripe CLI or the dashboard export of the API lists. Save every page of each list, either as one list object or as a JSON array of pages. A last page with `has_more: true` is refused. You need charges. Add refunds, payment intents and invoices when you have them: subscription invoice charges carry their shop only on the subscription, so they need invoices. Save invoices with `data.payments` expanded (`stripe invoices list --expand data.payments`): on current API versions an invoice names its charge and payment intent only there.
2. Turn them into the provider export, offline. This step makes no network call and reads no key:

   ```sh
   node scripts/stripe-listing-to-provider-export.ts --org <orgId> --from 2026-11-01T00:00:00Z --until 2026-12-01T00:00:00Z \
     --charges charges.json --refunds refunds.json --payment-intents payment_intents.json --invoices invoices.json --out stripe.json
   ```

   The listing covers the shops named by `--org` and the period `from <= created < until`. It holds one payment per payment intent, summing the intent's succeeded `amount_captured`. A charge's shop is its `metadata.org_id`, else its payment intent's, else its subscription invoice's. A refund takes its charge's shop. A refund whose charge is not in the list, such as a refund of a charge made before the period, takes its payment intent's shop, found the same way, else its own `metadata.org_id`. A charge or refund that appears twice counts once. Charges and refunds of other shops are left out. Those that name no shop are listed on stderr and in `provider.unattributed`.
3. Export Commerce's side in one read-only transaction, and reconcile:

   ```sh
   DATABASE_URL=... node scripts/export-reconciler-snapshot.ts --org <orgId> --provider-export stripe.json --out snapshot.json
   cargo run --locked --manifest-path crates/reconciler/Cargo.toml -- snapshot.json
   ```

   An `--org` that names no shop is an error. Run the export as a role that bypasses row-level security, or for one org with `app.org_id` bound to it: where row security would hide rows, the export refuses to run.

The snapshot format is `archway-reconciler-snapshot` version 1 (`src/snapshot.rs`, `scripts/lib/reconciler-snapshot.ts`). `provider.period` and each record's `created` (Unix seconds) are optional. When a listing states a period, every listed record and every Commerce payment transaction and refund must carry `created`.
