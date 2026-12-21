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
the thank-you page starts a fresh cart. It cannot charge an existing order.
Serve that page and checkout on the same origin. If their origins differ, the
engine rejects the offer before creating the cart.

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
