# Settings parity, part 1: where this store differs from Shopify

Pages: Settings > General, Policies, Checkout and Customer accounts (`apps/admin/src/app/(admin)/settings/*`). Inventory covers locations.

## Engine API and governed actions

| Page | Read | Write | Action (level) | Outbox topic |
|---|---|---|---|---|
| General | `GET /shop` | `PATCH /shop` | `cm.shop.update` (1) | `shop/update` |
| General, sender email | `GET /settings` | `PATCH /settings` | `cm.shop.settings_update` (1) | none (existing) |
| Policies | `GET /policies` | `PUT /policies` | `cm.policy.set` (1) | `shop/update` |
| Checkout | `GET /checkout-settings` | `PATCH /checkout-settings` | `cm.checkout.settings_update` (1) | `shop/update` |
| Customer accounts | `GET /customer-account/settings`, `GET /customer-account/clients` | `PATCH /customer-account/settings` | `cm.customer_account.settings_update` (1) | `shop/update` |

Names follow Shopify's Admin GraphQL: `Shop.name`, `email`, `contactEmail`, `ianaTimezone`, `unitSystem`, `weightUnit`, `currencyFormats`, `orderNumberFormatPrefix` and `Suffix`, `customerAccounts` (DISABLED, OPTIONAL, REQUIRED), and `shopPolicyUpdate`'s `{ shopPolicy, userErrors }`. Shopify has no `shopUpdate` mutation, so `PATCH /shop` takes the `Shop` field names. A refusal carries `userErrors` as `{ field, message, code }`. Every save takes an optional `expectedVersion`; a stale one is a 409. For `PATCH /shop` the version is `details_version` (db/0490), which only a change to the store details moves: `cm__shops.version` moves with every order and customer. `PATCH /shop/details` takes the same `expectedVersion`, and `expectedDigest` as well: the digest (`staffNotificationDigest` in `GET /shop/details`, a sha256 of the staff recipient list) guards the recipient list alone. A write that changes only the recipient list leaves `details_version` where it was, so a recipient add does not make an open General form stale, and a General save does not make an open recipient list stale. `expectedVersion` stays optional for a store-detail write. A write that carries `staffNotificationAddresses` must carry `expectedDigest`: a request without it is a 400 that names the field, at submit and, for a request that was held, at approval, because the version does not move on a recipient write and so cannot tell two writers apart. Either guard, when sent, is checked under the shop row lock; a stale one is a 409, also for a request held for approval.

## What each setting does here

- Shipping phone (for a checkout that asks for a delivery address): `DONT_INCLUDE` shows no phone field and the session collects none. `OPTIONAL` (db/0717) shows the page's own optional field; the session collects none, because Stripe cannot make its collection optional, so the page keeps the phone on the checkout (`POST /checkouts/cn/<token>` `{ sessionId, phone }`, a hidden attribute, `src/checkout/consent.ts`) and the order takes it. `REQUIRED`: a required field, the Stripe session sets `phone_number_collection.enabled`, and the order keeps `customer_details.phone`. Agent checkouts (UCP, ACP) keep the phone the agent sends and do not read this setting.
- Auto-fulfil `GIFT_CARDS` or `ALL`: when an order becomes paid (`queueOrderPaid`, also a delayed payment) the lines are fulfilled with service `manual`, in a savepoint. An order on hold, with no active location or with nothing it can ship stays paid and open; the reason is logged. Any other error fails the event, so it is retried.
- Auto-archive: an order that is paid and fulfilled is closed, on payment and when a later fulfilment completes it.
- Accounts `DISABLED`: the sign-in page, the code exchange and refresh refuse. Tokens already issued live until they expire. `REQUIRED`: checkout refuses a cart with no live sign-in (an active session of a customer who is not redacted; 403, "login_required"). A Stripe session opened before the switch stays payable.

## Differences from Shopify

- Defaults equal what the engine did before (no phone, nothing automatic, accounts optional), not Shopify's defaults.
- Shipping phone has two choices, not three: Stripe cannot make the field optional.
- Unit system and weight unit are stored and returned. Nothing converts a weight with them yet.
- Currency formats are stored and shown on the page. Checkout and emails still use the shop's money format.
- Sender email is not a field of Shopify's `Shop`; it lives in the shop settings and cannot be cleared once set.
- Policies have no built-in default text. `Shop.subscriptionPolicy` returns `null` when no subscription policy is written (Shopify's default text is deliberately absent pending our own text), and `ShopPolicyWithDefault.id` stays `null` as on `m1/v1`.
- Policy size limits: `SUBSCRIPTION_POLICY` enforces Shopify's documented 64 KB limit (65,536 UTF-8 bytes including HTML markup). Ordinary policies keep `m1/v1`'s 200,000-character limit so no input `m1/v1` accepted is refused.
- Not built: full name and company collection, marketing consent defaults, tipping, address autocomplete, checkout branding, self-serve returns toggle, classic customer accounts, social sign-in.
