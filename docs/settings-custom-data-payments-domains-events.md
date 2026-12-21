# Settings: custom data, payments, domains and customer events

Four settings screens in the admin (`apps/admin/src/app/(admin)/settings/{custom-data,payments,domains,customer-events}`), the engine routes behind them, and where they differ from Shopify.

## Custom data (`db/0500_custom_data_settings.sql`)

Metafield definitions take Shopify's `MetafieldDefinitionInput`: `name`, `namespace`, `key`, `description`, `type`, `ownerType`, `pin`, `validations` (`[{ name, value }]`), `access.storefront` (`NONE` or `PUBLIC_READ`) and `capabilities.uniqueValues.enabled`. Orders also support `capabilities.cartToOrderCopyable.enabled`. A refusal is a `userErrors` list with Shopify's codes (`TAKEN`, `TOO_SHORT`, `INVALID_CHARACTER`, `INVALID_OPTION`, `DUPLICATE_OPTION`, `ALREADY_PINNED`, `PINNED_LIMIT_REACHED`, `UNSUPPORTED_PINNING` and others).

| Route | Action | Level | Outbox topic |
|---|---|---|---|
| `POST /metafield-definitions` | `cm.metafield_definition.create` | existing | `metafield_definitions/create` |
| `PATCH /metafield-definitions/:id` | `cm.metafield_definition.update` | existing | `metafield_definitions/update` |
| `DELETE /metafield-definitions/:id` | `cm.metafield_definition.delete` | existing | `metafield_definitions/delete` |
| `POST /metafield-definitions/:id/pin` | `cm.metafield_definition.pin` | 2 | `metafield_definitions/update` |
| `POST /metafield-definitions/:id/unpin` | `cm.metafield_definition.unpin` | 2 | `metafield_definitions/update` |
| metaobject definition create, update, delete | existing | existing | `metaobject_definitions/*` |

Reads: `GET /metafield-definitions?ownerType=`, `GET /metafield-definitions/:id`, `GET /metaobject-definitions`. They return `gid`, `access`, `capabilities`, `validations`, `pinnedPosition`, and counts (`metafieldsCount`, `entriesCount`). Sort pinned definitions by `pinnedPosition` (ascending, null last) to show them first; the inventory lane's product metafields card can do that after merge.

### Copy cart fields onto an order

Create an `ORDER` definition with `POST /metafield-definitions`. Set `cartToOrderCopyable` to `true`, or use `capabilities.cartToOrderCopyable.enabled`. The default is off. For example, a `gift.message` definition of type `single_line_text_field` accepts this Storefront `cartCreate` input.

```json
{ "metafields": [{ "key": "gift.message", "type": "single_line_text_field", "value": "Happy birthday" }] }
```

Use `namespace.key` or a bare key in the `custom` namespace. A cart allows 25 distinct fields with at most 4 KiB per value and 16 KiB total. References are excluded. Invalid types, duplicate keys or oversized values produce `INVALID_METAFIELDS`. Treat values as shopper input. Checkout copies only fields that match the namespace, key, type and validations of an enabled order definition when the order is placed. Changes affect future orders. Renewals do not inherit cart fields.

Read private values with Admin GraphQL `Order.metafield(namespace: "gift", key: "message")` or `GET /metafields?ownerType=ORDER&ownerId=<order UUID>`. Both require access to personal data. Public storefront access and unique values are unavailable for order definitions. Customer erasure clears the cart fields and redacts copied order values.

Departures from Shopify:

- Definitions support product, variant, collection, location, page, blog, article, shop and order. Only checkout writes order metafield values.
- Validations are enforced when a value is written for: text length, regex, choices, URL domains, number and decimal bounds and precision, date and money bounds, list length. Other validation names are stored and shown but not enforced (file types, metaobject references, rating scale, JSON schema, unit values).
- A regex is restricted to a safe subset, because JavaScript has no linear-time engine and a pattern runs on the one event loop every shop shares. At most 200 characters; no back references, look-around or named groups; a group may be made optional with `?` but not repeated otherwise; and a cost budget (start positions times the ways its repeats and alternatives can split, for a value of 1,000 characters, where a bounded repeat counts as the larger of its range and its size; at most 1,000,000) must hold, so `^\w{1,64}@\w{1,64}\.\w{2,10}$` and `^[a-z]*[a-z]*$` are allowed and `^\w+@\w+\.\w+$` and `a*a*a*a*b` are not (give the repeats an upper bound). All the pattern matches of one request (one metafields call, or one metaobject entry, however many fields and list items) share one 50 ms limit of matching time (the items of one list field run in a single timed run, and the limit counts the time spent matching, clocked inside the run, not the set-up of the run, which takes over a millisecond on a busy host; so valid values do not use it up); when it is used up the write is refused with a plain reason, so a long list of slow values cannot hold the server. A text value (multi_line_text_field too) longer than 1,000 characters on a field that has a regex is refused, where Shopify (RE2) would accept it. A rule that cannot be checked is refused, never skipped: a pattern stored before this check existed, a stored number, date or list rule that does not parse, and a stored list value that is not JSON. Stored `choices` and `allowed_domains` that are not valid JSON refuse the write with a plain reason instead of failing.
- Pinning, unpinning, an update that pins, and deleting a pinned definition take one advisory lock per (shop, owner type) before any row lock, so they cannot deadlock. A value write and a change to a definition's unique-values setting take one advisory lock per (shop, owner type, namespace, key), so no duplicate can slip in between.
- Turning off `publishable` on a metaobject definition makes its drafts active. Each such entry gets a new version and a `metaobjects/update` event, and the admin screen asks first, naming how many go live.
- `metafield_definitions/update` is the topic for pin and unpin (Shopify has no pin topic). The positions that renumbering gives other definitions do not send events of their own.
- The pin limit of 20 per owner type is our own choice, not a number taken from Shopify's documentation. Pin positions stay a compact 1..n: unpin and delete close the gap.
- `access.admin` is refused (`ADMIN_ACCESS_INPUT_NOT_ALLOWED`); Shopify allows it only for definitions an app owns. Capabilities other than `uniqueValues`, `cartToOrderCopyable` (metafield) and `publishable` (metaobject) are refused (`INVALID_CAPABILITY`).
- A metafield definition's type cannot change. `update` replaces `fieldDefinitions` of a metaobject definition as a whole list.

## Payments, domains, customer events

Read only routes: `GET /payments`, `GET /domains`, `GET /customer-events`. No Stripe, DNS or pixel provider is called. Their data comes from the shop's stored settings (`loadShopSettings`) and its own tables; every query carries `org_id`.

- The keys, payout currency and payment page choice are under Archway Commerce > Payment provider credentials. Server destinations are under Server-side events ([settings-two-groups.md](settings-two-groups.md)). Payments shows the connection, test or live mode, the methods, capture and the payout currency. Capture defaults to automatic. For eligible payments, shops can capture manually from the order or automatically before the first fulfillment. Writes use the existing governed settings actions: `cm.shop.settings_update` for the publishable key and payout currency, and `cm.shop.secret_set` for the secret key and webhook secret (sealed, never echoed). No answer holds a secret; a test asserts that the body has no `sk_` or `whsec_` text.
- Domains lists the shop's `cm__domains` rows. There is no redirect-domain concept in the engine, so none is shown. The primary domain is the host of `urls.storefrontUrl`, because the engine has no primary flag. A domain that is not verified lists the DNS record to create: CNAME for a subdomain, ALIAS for a bare domain, pointing at the host of `urls.publicUrl`. Domains are bound and verified by the platform credential (`cm.shop.domain_set`), so the screen has no write.
- Customer events lists the Archway pixel (consent needed: analytics; advertising click ids only with marketing consent) and the four server destinations (GA4, Meta, TikTok, Segment) with their public ids and 7 day send counts. Custom pixels and the checkout GTM container are under Custom pixels on the same page: [custom-pixels.md](custom-pixels.md).

## Files

AUX3's Files screen is on neither the base nor `lane/aux3`, so nothing is built here. A Files screen is still to do.

## Admin app

`/api/set2/[...path]` forwards to the engine and returns its body unchanged, so `userErrors` and the approval-needed body reach the screen. It refuses agent credentials and cross-site writes. `src/lib/nav.ts` got labels for the new areas, and an id in a path shows as "Details".

Tests: `src/content/definitions.test.ts`, `src/shop/settings-reads.test.ts`, `apps/admin/tests/unit/set2.test.ts`, and `apps/admin/scripts/run-e2e-set2.sh` (Playwright, engine on 4792, admin on 4882, database `commerce_set2_e2e`).
