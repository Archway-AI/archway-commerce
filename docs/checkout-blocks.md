# Interactive checkout blocks

Use Settings → Checkout → Customize or read the current version and placements from
`GET /admin/v1/orgs/:orgId/checkout-blocks`. Send the entire replacement with
`expectedVersion` to the same path using PUT. The existing governed action
`cm.checkout.blocks_set` handles writes. Keep IDs stable across edits. Use at most ten
placements. Text is plain and each placement requires an ID, slot, order and enabled flag.

## Product offers

```json
{
  "id": "accessory",
  "slot": "after_order_summary",
  "enabled": true,
  "order": 1,
  "type": "upsell_offer",
  "heading": "Add a travel pouch?",
  "variantIds": ["gid://shopify/ProductVariant/101"],
  "ctaLabel": "Add"
}
```

Choose up to three distinct variants. Optional `customAttributes` are up to five
key/value pairs on the new line. The shop supplies prices, scheduled sales, stock and
product imagery. Existing cart lines and unavailable offers are omitted. Prices are
before discounts. On add, the engine checks the displayed price and the open
checkout under the cart lock. Checkout reloads through the existing session
replacement path so Stripe receives the new amount before payment. An offer on
the thank-you page starts a fresh cart unless its `mode` says otherwise (see
One-click offers below). Serve that page and checkout on the same origin. If
their origins differ, the engine rejects the offer before creating the cart.

## One-click offers on a paid order

Set `"mode": "one_click_order_amend"` on an `upsell_offer` in
`thank_you_after_details`. The default is `"new_checkout"`, which behaves as
before. Any other slot refuses the one-click mode.

A one-click offer adds the variant to the order the shopper just paid for and
charges the card that paid it, off-session, with no second checkout. The order
takes it only while all of these hold:

* It is paid, open and unfulfilled, with no refund, no open hold and no open
  balance, and it was placed here through Stripe.
* It was placed less than 30 minutes ago. The signed offer expires with that
  window.
* Stripe kept the card: the order's payment intent has a customer and a payment
  method. Checkout does not save cards today, so this holds for orders whose
  checkout created a Stripe customer, such as subscription orders.

An order that fails a check shows the same offer as a new checkout. The page
never fails because of it.

The button posts the signed offer to `POST /checkouts/blocks` with the receipt's
`sessionId` and an optional `idempotencyKey` (8 to 128 letters, digits, `-` or
`_`). Without a key, the offer is its own key. The offer binds the shop, the
checkout, the order, the block, the variant, the quantity, the unit price and
the currency. Nothing else in the body is read. The price is the one an order
edit gives an added line, before tax, and discounts do not apply.

| Answer | Body | What happened |
| --- | --- | --- |
| 200 | `{"status":"charged","message":…}` | One charge. The line, its tax and the payment are on the order. |
| 200 | `{"status":"requires_action","checkoutUrl":…}` | The bank wants the buyer. Nothing was charged. Finish in the new checkout. |
| 200 | `{"status":"new_checkout","ineligible_reason":…,"checkoutUrl":…}` | No saved card or no tax quote. Nothing was charged. |
| 402 | `{"status":"failed","error":…}` | The card was declined. The order is unchanged. |
| 409 | `{"status":"ineligible","ineligible_reason":…,"error":…}` | The order no longer takes the offer, or the item sold out. |
| 409 | `{"status":"failed","error":…}` | The charge succeeded but the order had changed. The charge is refunded. |
| 503 | `{"status":"pending","error":…}` | Stripe's answer is unknown. Send the same request again. |
| 403 | `{"error":…}` | The offer is forged, expired or not this receipt's. |

`ineligible_reason` is one of `order_cancelled`, `order_closed`,
`order_refunded`, `order_not_paid`, `order_fulfilled`, `order_on_hold`,
`order_locked`, `order_balance_open`, `order_changed`, `order_imported`,
`order_not_found`, `window_closed`, `unsupported_provider`,
`no_saved_payment_method`, `variant_unavailable`, `price_changed`,
`tax_unavailable`, `out_of_stock` or `in_progress`.

The same key on the same order always returns the first answer. A second click,
a retry or a reload never charges twice, and an offer already charged on the
order is not sold again. The accept reserves stock before Stripe is asked and
gives it back on every answer except `charged`.

A charged accept is an order edit with its payment. It emits `orders/edited`
and `orders/updated` (with `payment_collected_minor`), commits the stock and
puts the line on the order's open fulfilment order. It does not emit
`order_transactions/create`, which no payment emits yet.

`GET /admin/v1/orgs/:orgId/orders/:idOrNumber/post-purchase-offers` lists the
accepts on an order, oldest first, as `postPurchaseOffers`. Each has `id`,
`idempotencyKey`, `status` (`pending`, `charged`, `requires_action`, `failed` or
`expired`), `blockId`, `variantId`, `quantity`, `unitMinor`, `taxMinor`,
`totalMinor`, `currency`, `provider`, `providerPaymentId`, `orderLineId`,
`editId`, `errorCode`, `createdAt` and `completedAt`. A `failed` row with a
`providerPaymentId` was charged and refunded. Its `errorCode` is `refunded`, or
`refund_due` while the refund is still owed. The checkout sweep closes a
`pending` accept nobody came back for from what Stripe holds for it.

## Thank-you page

Use `thank_you_after_details` for these two types. Neither runs on the payment
page or the public order status page.

* `support_launcher` needs a label and an HTTPS `supportUrl` on a shop host.
* `sms_opt_in` needs a heading, placeholder, two-letter `defaultCountry`, button
  text in `ctaLabel`, disclosure in `consentCopy` and a short `listKey`. Use a
  full international number including + and country code. US and Canadian shops
  can also accept ten local digits. The shopper must check the box explicitly.
  A paid receipt with a customer is required. A different number cannot overwrite
  an existing phone. Equivalent formatting is accepted. Each new list choice
  emits one signed `marketing/sms_opt_in` webhook with the customer reference,
  list key and consent time. Retries during the same subscription reuse the
  recorded assignment. Existing global consent and its opt-in level stay intact.
  Subscribe with customer read access and resolve the phone through the customer
  record. No text is sent here.

## Installed app provider

Use the standard placement fields plus `source: "app"`, the internal app UUID
in `appId`, an HTTPS `endpointUrl` on the app's registered origin, and a
`timeoutMs` of 1–800. The live installation must have order read access.
URLs must omit custom ports, credentials, queries and fragments. A static content
object in `fallbackBlock` is optional. Order status accepts static blocks only.

Use `X-Archway-Client-Id` and `X-Archway-Org-Id` to look up the installation
before parsing the body. Read `X-Archway-Timestamp` as Unix seconds and reject
requests more than 300 seconds from the receiver's clock. Verify
`X-Archway-Signature` as `v1=` followed by the lowercase hex HMAC-SHA256 of the
timestamp header, one ASCII period and the exact POST bytes, in that order.
Use the installed app's client secret and compare signatures in constant time.

After verification, check that `clientId` and `orgId` in the JSON match the two
headers. Use the signed `slot` to select content. The remaining fields are the
public `cartToken`, `cartLines` (product and variant IDs and quantity, up to
100 lines), decimal `subtotal`, `countryCode` and `currencyCode`.

Return HTTP 200 and a single JSON content object with content type
`application/json`, up to 16 KiB. Do not supply placement fields or executable code.
The provider may return an experiment ID and variant key under `experiment`.
Supply a stable variant for a given cart. The first assignment is retained.
Static placements reserve experiment IDs first. If multiple providers return
the same ID, the first in configuration order keeps it. Each duplicate uses
its configured fallback or leaves the slot empty.

Requests use public addresses only, pin the checked address and never follow a
redirect. Invalid content, failed requests or missing installations fall back to
the configured content or leave the slot empty. Offers and SMS forms require
an active installation even as fallbacks. No application code loads on
the shopper's device.
