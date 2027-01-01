# Archway Shipping

Archway Shipping gives a shop pre-negotiated carrier rates, labels and tracking without a carrier or label account of its own. The platform opens an [EasyPost ReferralCustomer](https://docs.easypost.com/docs/users/referral-customers) for each shop that enables it. A shop that uses its own ShipEngine, EasyPost, ShipBob or ShipStation credentials keeps working as before.

## Before you go live

These points are not confirmed against a live EasyPost account. The tests use local fakes only.

- **Account response.** The engine expects `id` and an `api_keys` list whose entries have `mode` and `key`. EasyPost's documentation does not show this response in full.
- **Webhooks.** The engine expects events of a shop's account to arrive at the platform's webhook with `user_id` and `mode`, signed the way EasyPost signs its other webhooks. If they do not, managed shops get no pushed tracking or refund updates.
- **Wallet funding.** An owner attaches a card or bank account already tokenized with Stripe from Settings > Shipping and delivery > Funding wallet, or with `POST /admin/v1/orgs/:orgId/shipping/managed/wallet` (`cm.shipping.managed_wallet_add`, owner's personal key, `Idempotency-Key`) and `{ stripeCustomerId: "cus_...", paymentMethodReference: "pm_..." | "card_..." | "ba_...", priority: "primary" | "secondary" }`. A card number is refused before anything is stored or sent. The engine calls EasyPost's beta endpoint (`addReferralPaymentMethod`) with the shop's own sealed key for the account's mode, outside any database transaction, and then records only `wallet_funded_at` and `wallet_method_priority` on the account (db/0885); `GET shipping/managed` shows both. The Stripe references are in no log, answer or row of the account. The request ledger keeps them so a held or replayed request can run again, and every reader of the ledger gets them redacted.

Open one test account with your platform key and check the first two before you offer live mode.

## Configure the deployment

| Variable | Use |
| --- | --- |
| `ARCHWAY_SHIPPING_ENABLED` | `1` lets shops enable it. Any other value stops new enabling. Shops that already have it keep it. |
| `ARCHWAY_SHIPPING_PROVIDER` | `easypost`, the default and only value. |
| `ARCHWAY_SHIPPING_PLATFORM_KEY` | The platform's EasyPost API key. It opens accounts and is never used to buy labels. |
| `ARCHWAY_SHIPPING_WEBHOOK_SECRET` | The HMAC secret of the platform webhook. Without it the webhook answers 503. |
| `ARCHWAY_SHIPPING_CARRIER_IDS` | Comma-separated carrier account IDs to quote for managed shops that name none of their own. |
| `ARCHWAY_SHIPPING_MARKUP_BPS` | A whole number from 0 to 5000, copied to each account when it is opened. |

The engine also needs `ARCHWAY_SECRETS_KEY` to seal the account's keys. Accounts open in live mode only when `ARCHWAY_ALLOW_LIVE_PAYMENTS=1`, and in test mode otherwise.

In EasyPost, send webhooks to `https://<engine>/webhooks/shipping/platform/easypost` with the same secret. The engine verifies the signature first, then finds the shop from the account the event names. Events for unknown accounts are acknowledged and ignored.

## BYOK ShipEngine webhook verification

Shops using their own ShipEngine credentials receive tracking webhooks at `POST /webhooks/shipping/shipengine/:orgId`. Store the verification material in the shop's sealed `shipping.shipengineWebhookSecret` setting (`src/fulfillment/adapters/shipengine-tracking.ts`).

- **Native RSA-SHA256 verification.** Store ShipEngine's PEM-encoded RSA public key (starting with `-----BEGIN`) in `shipping.shipengineWebhookSecret`. The engine verifies the base64 `x-shipengine-rsa-sha256-signature` header (or `x-shipengine-signature`) with RSA-SHA256. When `x-shipengine-timestamp` is present, it enforces a 5-minute clock-skew window and verifies `<timestamp>.<rawBody>`.
- **HMAC signing relay.** Store a shared HMAC secret (non-PEM) in `shipping.shipengineWebhookSecret`. The engine verifies the `x-archway-shipping-signature` HMAC-SHA256 header over the raw request body.

Deliveries with a missing, malformed, stale, or invalid signature receive HTTP `401`.

## Carrier adjustments

A carrier can reweigh or re-rate a parcel after the label is bought. The platform webhook above, and a shop's own EasyPost webhook (`/webhooks/shipping/easypost/:orgId`), record such an event as one `carrier_adjustment` ledger entry on the label: the postage owed (positive) or credited (negative), the carrier's reason, and the declared and actual weights in grams. A `platform_consolidated` account adds its markup with the amount's sign. An adjustment is recorded once per label and carrier reference, so a repeated delivery changes nothing. A person records one that arrived on an invoice with `POST /admin/v1/orgs/:orgId/shipping-labels/:id/adjustments` (`cm.shipping_label.record_adjustment`, level 1, `{ amount: "-0.40", reason?, providerReference?, declaredWeightGrams?, actualWeightGrams? }`). `GET .../shipping/ledger` lists the entries, `GET .../orders/:id/shipping-labels` shows each label's `adjustments`, and the platform usage report counts them (`adjustmentCount`). Each new adjustment queues `shipping_labels/carrier_adjustment`.

## Enable and disable

An owner uses the card in **Settings > Shipping and delivery**, or the Admin API with a personal owner key and an `Idempotency-Key`:

- `GET /admin/v1/orgs/:orgId/shipping/managed` returns the status. It never returns a key or the account's EasyPost ID.
- `POST .../shipping/managed/enable` takes optional `rates` and `tracking` booleans, both true by default. It returns the providers it `replaced`.
- `POST .../shipping/managed/disable` takes an empty object.

Enabling sends the store's name, email and phone to EasyPost and accepts EasyPost's terms for the shop. The store needs all three in **Settings > General**. It also clears `shipping.rateCarrierIds`, because those IDs belong to the provider account it replaces.

Disabling sets each provider that was `archway_shipping` to `none`. It does not restore the earlier provider. The shop's own credentials stay saved, so it can choose them again. Labels and ledger entries stay, and a label is always voided through the account that sold it.

Enabling again reuses the same EasyPost account. One account per shop is active at a time, so changing the deployment to live mode takes effect for a shop when its owner chooses **Switch to live mode**.

If EasyPost opens an account and its answer is lost, the keys are lost too, because EasyPost shows them once. A retry may open a second account or be refused. Check the account in EasyPost and contact its support.

## Billing

| Mode | Who pays the carrier | Fee |
| --- | --- | --- |
| `merchant_wallet` (default) | The shop, from its own EasyPost wallet | None |
| `platform_consolidated` | The platform, which bills the shop | `markup_bps` of the carrier cost, rounded half up |

A shop cannot choose `platform_consolidated`, because the platform then carries the cost. This setting decides what the engine records. It does not change how EasyPost charges the account, so arrange that with EasyPost first. An operator then sets it on the database as the migration role:

```sql
UPDATE base.cm__shipping_accounts
SET billing_mode = 'platform_consolidated', markup_bps = 500, updated_at = now()
WHERE org_id = '<shop org id>' AND mode = 'live' AND status = 'active';
```

To stop a shop from buying labels, set `status = 'suspended'` the same way. The owner cannot lift a suspension by disabling and enabling. Set it back to `active` to lift it.

`base.cm__shipping_label_ledger` is append-only. Each purchase adds a row, a void adds a second row with the same amounts negated (whatever the account's terms are by then), and carrier reweigh/re-rate adjustments add `carrier_adjustment` entries (`src/fulfillment/label-ledger.ts`, written from carrier webhooks in `src/webhooks/shipping.ts` or via `POST /admin/v1/orgs/:orgId/shipping-labels/:id/adjustments`). Labels bought with a shop's own credentials are recorded as `byok` with no fee. Labels bought before `db/0870` have no entries.

`platform_consolidated` totals appear in the [platform usage report](multi-shop.md) as `shippingLabels`.
