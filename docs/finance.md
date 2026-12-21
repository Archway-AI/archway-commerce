# Finance

Shopify's Finance section for a shop paid through Stripe: balance, payouts, transactions and disputes, read from the shop's own Stripe account.

## Where the data comes from

- **Stripe, per shop.** `FinancePort` (src/finance/port.ts) reads the balance, payouts and balance transactions of the Stripe account whose secret key is in the shop's settings (`paymentsFor(orgId)`). The deployment's own key is never used for another shop. A live key is refused unless `ARCHWAY_ALLOW_LIVE_STRIPE=1`, as everywhere else.
- **Cache.** Payouts and balance transactions are copied into `base.cm__payouts` and `base.cm__balance_transactions`, keyed by `(org_id, stripe id)`. The balance and the time of the last sync are in `base.cm__finance_state`. Every row and every query carries `org_id`.
- **Bounded staleness.** A finance read syncs first when the last good sync is older than 5 minutes. When Stripe fails, the read answers from the cache with `stale: true` and the error, and Stripe is not asked again for a minute. One sync runs at a time per shop: a run holds a lease in `cm__finance_state` that a crashed run's successor recognises as stale after 2 minutes. There is no cron route yet: a scheduled route must also be added to `vercel.json`, `.github/scripts/preview-cron.sh` and `src/ops/cron-coverage.test.ts`, which are outside this lane. Reads and the `payout.*` webhooks keep the cache fresh meanwhile.
- **What a sync reads.** The balance; payouts created since the newest known payout less 30 days (90 days back on the first run); transactions created since the last good sync less an hour (30 days back on the first run); and the transactions of up to 10 payouts whose transactions have not been listed since the payout last changed. Opening a payout lists its transactions first if they are due. Stripe cannot list a manual payout's transactions, so a manual payout shows none.
- **Disputes** are the existing `base.cm__disputes` rows, written by the `charge.dispute.*` webhooks (src/checkout/disputes.ts). Finance only reads them.

## Access

A finance read needs one of: the shared admin token, a person key with role `owner`, or a key holding the `finance` scope. An owner grants that scope with the existing `cm.key.scope_grant`. Unlike `customer_pii`, `finance` may be granted to a staff person's key as well as to an agent key; granting it to an owner's key is refused (400), since an owner already has it. The `finance` scope maps to Shopify's "View payouts" staff permission (in Shopify's Finance permission group, beside tax documents, balance activity and credit). `GET /admin/v1/me` lists the key's `scopes`, so the admin can show Finance to a staff key that holds `finance`.

## Admin JSON (all `GET`, under `/admin/v1/orgs/:orgId/finance`)

Money is Shopify's `MoneyV2`: `{ "amount": "12.50", "currencyCode": "USD" }`. Ids are Shopify gids made from a numeric identity column.

`ShopifyPaymentsPayout`-shaped payout:

```json
{ "id": "gid://shopify/ShopifyPaymentsPayout/7", "stripePayoutId": "po_…", "issuedAt": "ISO", "arrivalDate": "ISO",
  "status": "SCHEDULED|IN_TRANSIT|PAID|FAILED|CANCELED", "transactionType": "DEPOSIT|WITHDRAWAL", "net": MoneyV2,
  "summary": { "chargesGross": MoneyV2, "chargesFee": MoneyV2, "refundsGross": MoneyV2, "refundsFee": MoneyV2,
               "adjustmentsGross": MoneyV2, "adjustmentsFee": MoneyV2 } }
```

`ShopifyPaymentsBalanceTransaction`-shaped transaction:

```json
{ "id": "gid://shopify/ShopifyPaymentsBalanceTransaction/31", "stripeBalanceTransactionId": "txn_…",
  "type": "CHARGE|REFUND|DISPUTE_WITHDRAWAL|DISPUTE_REVERSAL|ADJUSTMENT|STRIPE_FEE|TRANSFER|TRANSFER_FAILURE|TRANSFER_CANCEL|REFUND_FAILURE",
  "transactionDate": "ISO", "availableOn": "ISO", "status": "available|pending", "test": true,
  "amount": MoneyV2, "fee": MoneyV2, "net": MoneyV2, "sourceId": "ch_…|re_…|dp_…|null", "sourceType": "CHARGE|REFUND|DISPUTE|ADJUSTMENT|TRANSFER|…",
  "associatedOrder": { "id": "gid://shopify/Order/…", "orderId": "<uuid>", "name": "#1001" } | null,
  "associatedPayout": { "id": "gid://shopify/ShopifyPaymentsPayout/7", "status": "PAID", "arrivalDate": "ISO" } | null }
```

`ShopifyPaymentsDispute`-shaped dispute:

```json
{ "id": "gid://shopify/ShopifyPaymentsDispute/…", "stripeDisputeId": "dp_…", "amount": MoneyV2, "type": "CHARGEBACK|INQUIRY",
  "status": "NEEDS_RESPONSE|UNDER_REVIEW|CHARGE_REFUNDED|ACCEPTED|WON|LOST", "reasonDetails": { "reason": "fraudulent", "networkReasonCode": null },
  "evidenceDueBy": "ISO|null", "evidenceSentOn": null, "finalizedOn": "ISO|null", "initiatedAt": "ISO",
  "order": { "id": "gid://shopify/Order/…", "orderId": "<uuid>", "name": "#1001" }, "stripeDashboardUrl": "https://dashboard.stripe.com/test/disputes/dp_…" }
```

Multi-provider dispute responses also include `paymentProvider`, `providerDisputeId`, `providerDashboardUrl`, `canSubmitEvidence` and a nullable `fraudGuarantee` with `provider`, `guaranteeStatus` and `claimId`. Disputes on the same order share the guarantee, but each dispute has its own claim ID or `null`.

Routes:

| Route | Query | Answer |
| --- | --- | --- |
| `summary` | `from`, `to` (ISO dates, default last 30 days) | `{ configured, stale, syncedAt, lastError, balance: MoneyV2[], pendingBalance: MoneyV2[], nextPayout: Payout\|null, recentPayouts: Payout[≤5], totals: { currencyCode, charges, refunds, fees, disputes, net }[] (MoneyV2 each), disputes: { open, total } }` |
| `payouts` | `status`, `from`, `to`, `cursor`, `limit` | `{ payouts: Payout[], nextCursor, configured, stale, syncedAt, lastError }` newest payout date first |
| `payouts/:payoutId` | | `{ payout, transactions: Transaction[] }` (`:payoutId` is the gid number, the gid, or the `po_` id) |
| `payouts/export.csv` | same filters as `payouts` | CSV of payouts |
| `payouts/:payoutId/transactions.csv` | | CSV of that payout's transactions |
| `transactions` | `type` (Shopify enum), `from`, `to`, `payoutId` (a payout as in `payouts/:payoutId`, or `none`), `cursor`, `limit` | `{ transactions: Transaction[], nextCursor, configured, stale, syncedAt, lastError }` newest first |
| `disputes` | `status` (Shopify enum), `cursor`, `limit` | `{ disputes: Dispute[], nextCursor }` |
| `disputes/:disputeId` | | `{ dispute }` (`:disputeId` is the gid number, the gid, or the `dp_` id) |

- `limit` is 1 to 250 (default 50). `nextCursor` is null on the last page; pass it back as `cursor` with the same filters.
- `from` and `to` are ISO dates or times in UTC; a date `to` takes in that whole day. Payouts are filtered and sorted by payout date (`arrivalDate`), transactions by `transactionDate`.
- `payoutId=none` lists the transactions not yet in any payout (the Pending view). A `payoutId` that names no payout of the shop lists nothing.
- In the summary, `disputes.open` counts the disputes open now, whatever the period; `disputes.total` counts those opened in the period. `totals` sum the period's transactions per currency: `charges` and `refunds` gross, `disputes` both withdrawals and reversals, `fees` and `net` over every transaction except payouts.
- A transaction's `status` is `available` once its `availableOn` has passed, even if the cache last listed it as pending.
- An unknown filter value is `400` with the field in `userErrors`; an unknown payout or dispute is `404` (`code: "NOT_FOUND"`).
- CSV: `Status` and `Type` are Shopify's values in lower case (`paid`, `in_transit`, `charge`, `dispute_withdrawal`). Dates are `YYYY-MM-DD` except `Transaction Date` (ISO). Fees are what Stripe took, as positive amounts: in the payouts CSV, Charges + Refunds + Adjustments − Fees = Total; in the transactions CSV, Net = Amount − Fee. `Payout ID` is the payout gid's number.

Without a Stripe key the routes answer `configured: false` with empty lists, not an error; disputes are the shop's own rows and are listed either way. A caller without finance access gets `403` with Shopify's `userErrors` shape (`code: "ACCESS_DENIED"`).

## Mapping from Stripe

| Stripe | Shopify |
| --- | --- |
| payout `pending` / `in_transit` / `paid` / `failed` / `canceled` | `SCHEDULED` / `IN_TRANSIT` / `PAID` / `FAILED` / `CANCELED` |
| payout amount ≥ 0 / < 0 | `DEPOSIT` / `WITHDRAWAL` |
| balance transaction `reporting_category` `charge` | `CHARGE` |
| `refund` / `refund_failure` | `REFUND` / `REFUND_FAILURE` |
| `dispute` (negative) / `dispute_reversal` or `dispute` (positive) | `DISPUTE_WITHDRAWAL` / `DISPUTE_REVERSAL` |
| `fee` | `STRIPE_FEE` |
| `payout` / `payout_reversal` | `TRANSFER` / `TRANSFER_FAILURE` |
| anything else | `ADJUSTMENT` |
| dispute `warning_needs_response`, `needs_response` / `warning_under_review`, `under_review` / `charge_refunded` / `won`, `warning_closed` / `lost` | `NEEDS_RESPONSE` / `UNDER_REVIEW` / `CHARGE_REFUNDED` / `WON` / `LOST` |
| dispute status Stripe adds later | `UNDER_REVIEW` until mapped |
| transaction source charge / refund / dispute / payout / anything else | `sourceType` `CHARGE` / `REFUND` / `DISPUTE` / `TRANSFER` / `ADJUSTMENT` |

A payout's `summary` counts `CHARGE` as charges, `REFUND` and `REFUND_FAILURE` as refunds, and every other type except the `TRANSFER*` types as adjustments.

## Events

- `charge.dispute.*` keep emitting Shopify's `disputes/create` and `disputes/update` (unchanged).
- `payout.created`, `payout.updated`, `payout.paid`, `payout.failed`, `payout.canceled` upsert the payout and emit `payouts/create` (first sight) or `payouts/update` (status, arrival date or amount changed). **Departure:** Shopify's webhook topic list has no payout topic, so these are Archway-named `<area>/<verb>` topics. The sync path emits the same topics through the same upsert, so a payout seen first by the sync and later by its webhook is announced once. A late event of an earlier status (`in_transit` after `paid`) changes nothing.
- The payload follows Shopify's REST Payout resource: `{ "id": 7, "admin_graphql_api_id": "gid://shopify/ShopifyPaymentsPayout/7", "stripe_payout_id": "po_…", "status": "scheduled|in_transit|paid|failed|canceled", "date": "YYYY-MM-DD" (arrival), "currency": "USD", "amount": "12.5", "issued_at": "ISO" }`.
- A payout event is this shop's because it arrived on the shop's own webhook endpoint, signed with the shop's own secret: payouts belong to the Stripe account, and each shop has its own. An event that names a connected account (`account`, sent by a Connect endpoint) is another account's and is ignored, for every event type: a shop takes payments on its own account, never on a connected one. Two shops that share one Stripe account share its payouts; nothing in a payout event tells them apart.

## Departures from Shopify, and why

- `pendingBalance` and `summary.totals` are extra fields: Shopify shows them on the Finance summary page but `ShopifyPaymentsAccount.balance` holds only the available balance.
- Fee lines: Stripe reports a charge's fee on the charge itself (`fee`), so `STRIPE_FEE` rows are only Stripe's account-level fees.
- Submitting dispute evidence is out of scope; the dispute links to Stripe's dashboard.
