# Events captures: Shopify against the Archway engine

Shopify's answers are 111 real Storefront API 2026-10 responses from a development store. The recordings and the capture tools are in the private
`archway-commerce-oracle` repository (set `ARCHWAY_ORACLE_DIR` to a checkout of it). The Archway answers come from the engine at commit `4a2a87b`, loaded with
the same catalogue by `scripts/shopify-events/seed-engine.ts`. Run the comparison with `node conformance/events/run.ts` (add `--verbose`).
When `seed-images.json` is absent, `seed-engine.ts` stores hosted URLs from the image mapping, or clean-room placeholders for products it does not cover.

Result of the last run (after the fixes below): **88 of 111 fixtures match exactly** and 23 more differ only as `allowances.ts` lists, each
with a reason; 0 differ without one. The table below and sections 1 and 2 are the first run (commit `4a2a87b`: 32 of 111). Section 6 says what
happened to each row. `node conformance/events/run.ts` exits 1 on any difference that is not listed and on a listed one that no longer happens.

## How the comparison works

The runner compares shape, not data. It checks fields present, types, nullability, enum values, list order and error shapes. Cursors,
`trackingParameters`, timestamps, URLs and IDs are compared by shape only. Lists whose items have a handle, name, key or title are matched by that
identity, so one missing item does not shift every later row. The `extensions` block (query cost) is counted, not compared: the engine sends none
in 107 answers where Shopify sends one. That is cosmetic.

Severity means: **breaks** = a storefront built for Shopify (Hydrogen, vercel/shop) shows wrong data or fails. **cosmetic** = the storefront works and
the value is secondary (ordering, text, analytics).

## 1. Differences that break a storefront

| # | Field | Shopify's answer | Archway's answer | Engine file likely responsible |
| --- | --- | --- | --- | --- |
| 1 | `cartGiftCardCodesUpdate`, `cartGiftCardCodesAdd`, `cartGiftCardCodesRemove` | A `cart` with `appliedGiftCards` and a lower `totalAmount`; `userErrors` for a bad code | The field is in the schema but the result is `null` with no error and no `userErrors` (7 fixtures) | `src/cart/resolvers.ts` (`Mutation`, line 257 on), `src/cart/cart.ts`; no gift card table in `src/db/schema.ts` |
| 2 | `Cart.appliedGiftCards` | A list with `id`, `lastCharacters`, `amountUsed`, `balance`, `presentmentAmountUsed` | Always `[]` | `src/cart/resolvers.ts` line 183 |
| 3 | `CartLine.discountAllocations` for an automatic discount | One `CartAutomaticDiscountAllocation` per entitled line, with `discountedAmount` | `[]` on every line (3 fixtures) | `src/cart/resolvers.ts` lines 77 and 180 (only `LINE_ITEM` targets are listed), `src/cart/pricing.ts` |
| 4 | `Cart.cost.subtotalAmount` with a line-level discount | The amount after the line discount (`81.6`, `123.6`) | The amount before the discount (`96.0`, `138.0`); the discount shows only in `totalAmount` | `src/cart/pricing.ts`, `src/cart/resolvers.ts` |
| 5 | `Cart.cost.totalAmount` after a gift card | `55.8` (gift card subtracted) | `105.8` | follows from rows 1 and 2 |
| 6 | `cartCreate` with a sold-out variant | The line is kept with `quantity: 0` and a `MERCHANDISE_OUT_OF_STOCK` warning that targets the line | The line is dropped (`lines.nodes` is `[]`) | `src/cart/cart.ts` |
| 7 | `cartCreate` with an unknown variant, `userErrors[0].code` | `INVALID` | `MERCHANDISE_NOT_APPLICABLE` | `src/cart/cart.ts` |
| 8 | GraphQL variable errors (missing or wrongly typed variable) | HTTP 200, `errors[0].message` "Variable $handle of type String! was provided invalid value", `extensions.problems` | `errors[0].message` "Internal error", `extensions.code` `INTERNAL_SERVER_ERROR`, a `requestId` (2 fixtures: 110 and 111) | `src/server.ts`, `src/ops/http.ts` |
| 9 | `cartDiscountCodesUpdate` with an order-level code (`EVENTS10`): line `cost.totalAmount` | The line total stays `44.0`; the 10% shows only in `Cart.cost.totalAmount` (`82.8`) and the code application (`totalAllocatedAmount` 9.2) | The line total drops to `39.6` (4 fixtures) | `src/cart/pricing.ts`, `src/pricing/engine.ts` |
| 10 | `cartLinesAdd` on an unknown cart id | A new cart holding the line, plus `userErrors[0]` `INVALID` "The specified cart does not exist." (confirmed with a direct request, with and without a `key`) | `cart: null` plus a `userErrors` entry. A storefront that recovers from a stale cart id gets nothing back | `src/cart/resolvers.ts`, `src/cart/cart.ts` |
| 11 | `ProductVariant.image`, `firstSelectableVariant.image` and cart line `merchandise.image` for a variant with no image of its own | The product's image | `null` (more than 300 rows in the first run, on every area that selects a variant image). The engine seed works around it: `seed-engine.ts` ties the product image to every variant. Without that step the cart line images are `null` | `src/catalog/resolvers.ts`, `src/cart/resolvers.ts` |
| 12 | `collection.products.filters` and `search.productFilters` when no filter settings exist | Availability and Price, with no configuration | `[]`. The engine seed works around it with `PUT /filters/settings` for `availability` and `price`. Without that step a storefront shows no filters | `src/catalog/filters.ts`, `src/catalog/facets.ts` |
| 13 | `Product.variants[].quantityAvailable`, `Product.totalInventory`, `Product.variantsCount` | Numbers (`12`, `60`, `{count: 6, precision: EXACT}`) with the inventory scope | Always `null`, hard-coded | `src/catalog/resolvers.ts` lines 224 and 277 area (`quantityAvailable`, `variantsCount`); `totalInventory` has no resolver |
| 14 | `Product.variants[].weight`, `weightUnit` | `0` and `POUNDS` (the store default) | `null` and `GRAMS`, hard-coded | `src/catalog/resolvers.ts` line 277 |
| 15 | `productRecommendations(intent: RELATED)` | Related products from the same collections (4 items for the tee) | `[]` (2 fixtures). `COMPLEMENTARY` is `[]` in both | `src/catalog/resolvers.ts`, `src/catalog/port.ts` |
| 16 | `predictiveSearch` `collections` and `pages` | Matching collections and pages (`Events ...`, `About Events`) | `[]` although the products match (2 fixtures) | `src/catalog/resolvers.ts` |
| 17 | Article `tags` | `["lookbook","spring"]` | `[]` (the engine has no article tag column; the seed cannot set them) | `src/content/resolvers.ts`, `db/0001_core.sql` (`cm__articles`) |

## 2. Cosmetic differences

| # | Field | Shopify's answer | Archway's answer | Engine file likely responsible |
| --- | --- | --- | --- | --- |
| 18 | `Cart.cost.subtotalAmountEstimated` | `true` in every cart answer | `false` | `src/cart/resolvers.ts` line 27 |
| 19 | `Cart.discountApplications[].allocationMethod`, `targetSelection` for a product discount | `EACH`, `ENTITLED` | `ACROSS`, `ALL` | `src/cart/resolvers.ts` lines 41 and 42 |
| 20 | Warning and `userErrors` message texts | "Cannot apply selling plan to variant", "Only 5 items were added to your cart due to availability.", "The specified cart does not exist." | Different wording for each (the codes match except in the unknown-variant row above) | `src/cart/cart.ts` |
| 21 | Availability facet counts | `Out of stock` counts products with at least one sold-out variant (2 in menswear, 4 in the whole catalogue) | Counts only products that are wholly sold out (0 and 2) | `src/catalog/facets.ts` |
| 22 | Price facet `input` when a price range is applied | Echoes the applied range (`{"price":{"min":30.00,"max":70.00}}`) | The full range of the result set (`{"min":0,"max":74.0}`) | `src/catalog/facets.ts` |
| 23 | `search.productFilters` for a search that matches nothing | `[]` | A full facet list with zero counts (`033`, `037`) | `src/catalog/facets.ts` |
| 24 | Default order of a manual collection (`COLLECTION_DEFAULT`) | Newest added first (`trail-shorts, linen-shirt, pullover-hoodie, classic-tee`) | Catalogue order (the reverse) | `src/catalog/resolvers.ts`, `src/catalog/smart-collections.ts` |
| 25 | Search relevance order and recall | Relevance order differs; "hoodie" also matches the tee (its related-product text) | Order follows the catalogue; "hoodie" matches only the hoodie | `src/catalog/resolvers.ts` |
| 26 | `Product.tags` order | Alphabetical (`cotton`, ...) | Order as entered (`events-seed`, ...) | `src/catalog/resolvers.ts` |
| 27 | `currentlyNotInStock` on a variant with stock 0 and deny-when-sold-out | `false` | `true` | `src/catalog/resolvers.ts` |
| 28 | `predictiveSearch` product `trackingParameters` | `_pos=1&_psid=...&_psq=hood&_ss=e` | `null` | `src/catalog/resolvers.ts` (no resolver) |
| 29 | `predictiveSearch` product order | Shopify's own ranking | Catalogue order | `src/catalog/resolvers.ts` |
| 30 | `Metaobject.fields` order | Definition order (`color`, `name`) | Alphabetical (`name`, `color`) | `src/content/resolvers.ts`, `src/content/values.ts` |
| 31 | `MenuItem.resourceId` for a page | `gid://shopify/Page/<n>` | `gid://shopify/OnlineStorePage/<n>`; the same type name appears in `Page.id` | `src/content/menus.ts`, `src/content/values.ts` |
| 32 | `Page.onlineStoreUrl` | The full storefront URL | `null` | `src/content/resolvers.ts` |
| 33 | `Page.bodySummary` | "...store.It has two paragraphs." (no space between paragraphs) | "...store. It has two paragraphs." | `src/content/resolvers.ts` |
| 34 | Product, variant and metafield GIDs, `related` metafield value | Shopify numeric IDs | The engine's own IDs (same `gid://shopify/<Type>/<n>` shape) | none; expected |
| 35 | Validation error shape (unknown field) | `message` "Field 'noSuchField' doesn't exist on type 'Shop'", `path`, `extensions.code` `undefinedField`, `typeName`, `fieldName` | `message` "Cannot query field ...", `extensions.code` `GRAPHQL_VALIDATION_FAILED`, no `path` | `src/server.ts` |

## 3. Differences caused by the dev store's configuration, not the engine

The dev store has no Search & Discovery filter settings, and Shopify has no API to set them. Shopify therefore ignored these filters on
`collection.products(filters:)`: vendor, product type, tag and variant option. Only `available` and `price` filter. The engine applies them all.
This makes 10 fixtures differ (008 to 011, 013, 027 to 030 and 035). Inference, not verified: a Shopify store with these filters configured would filter as the engine does. Re-capture on a store with the filters configured to
close this gap. The engine seed enables only `availability` and `price`, to match what Shopify served.

## 4. Storefront API schema (introspection)

A schema comparison (its script is in the private `archway-commerce-oracle` repository) sets Shopify's live 2026-10 schema against `src/storefront.schema.graphql`: **78 differences**.

- **Breaks a storefront on 2026-10 (missing in the engine schema):** `createdAt` on Blog, Collection, ExternalVideo, Location, MailingAddress,
  Media, MediaImage, Metaobject, Model3d, Order, UrlRedirect and Video; the `CREATED_AT` sort key on Article, Collection, Location, Order, Page,
  ProductMedia and ProductVariant sort enums. A query that uses one of them fails validation. File: `src/storefront.schema.graphql`.
- **Cosmetic (only in the engine schema, deprecated or removed in 2026-10):** `Cart.estimatedCost`, `Cart.discountAllocations`,
  `CartLine.estimatedCost`, `ProductVariant.priceV2`, `compareAtPriceV2`, `Image.src`, `originalSrc`, `transformedSrc`, `Order.*V2`,
  `ProductOption.values`, `QueryRoot.productByHandle`, `collectionByHandle`, `pageByHandle`, `blogByHandle`, `CartCost.totalTaxAmount`,
  `totalDutyAmount`, `*.discountApplication`, the `userErrors` fields on customer payloads, `CurrencyCode` ANG, BYR, STD and VEF,
  `DiscountApplicationAllocationMethod.ONE`.
- **Argument difference:** `QueryRoot.predictiveSearch` and `Mutation.shopPayPaymentRequestSessionCreate` differ in their arguments.
- Note: Shopify rejects some documents the engine schema accepts (for example `Cart.discountAllocations` and `Cart.estimatedCost`).

## 5. What was not captured

- Customer Account API: out of scope (it needs a headless-channel sign-in).
- Reading a gift card back from Admin: the app has no access to the `GiftCard` object (protected customer data). The code is stored in Doppler
  as `SHOPIFY_EVENTS_GIFT_CARD_CODE` and was never printed.
- Vendor, product type, tag and variant-option filters that work: see section 3.
- The engine has no gift card support, so the gift card fixtures show every difference in section 1, rows 1, 2 and 5.

## 6. Status after the fixes

**Section 1: all 17 rows are fixed** (every fixture of the cart, errors and product areas matches exactly; the collection and search rows that
remain are in `allowances.ts`). Rows 1, 2 and 5 (gift cards) were fixed by the gift card code. Its tests asserted a
refusal for an invalid code; they now assert what captures 098, 099 and 102 show: Shopify skips a code it cannot honour, with no `userErrors`. Row 15: with no
related products stored, `RELATED` lists products that share the most collections (the capture shows three, the engine lists up to ten: allowed, 073).
Row 16 is fixed; the order and the number of hits are Shopify's ranking (allowed, 077, 081, 082).

**Section 2:** rows 18 to 20, 21, 22, 23, 24, 26, 27, 28, 31, 32, 33 and 35 are fixed. Row 25 and 29 (search and predictive ranking and recall) stay
as allowances: Shopify's model is not published. Row 30 stays as an allowance (the table above has the two orders the wrong way round: both
seeds define `name, color`, Shopify answers `color, name`, the engine answers in definition order). Row 34 is expected.
Row 21 and 22 follow one more rule found in the captures: on a collection the price ceiling ignores the availability filter (019), on a search it does not (025).

**Section 3** is untouched: 10 fixtures differ because the dev store has no filter settings for vendor, product type, tag and option. Their
differences are the `S3` entries of `allowances.ts`.

**Section 4 (schema):** the live 2026-10 schema could not be fetched during this run, so the schema comparison was not re-run. Added, because the engine
stores the data (migration 0017 adds `created_at` to blogs, collections, metaobjects, pages and articles; redirects had one):
`createdAt` on Blog, Collection, Metaobject and UrlRedirect, and `CREATED_AT` on the Article, Collection and Page sort keys.
Not added, because the engine has no creation time for them and the value would be made up: `createdAt` on ExternalVideo, Location, MailingAddress, Media, MediaImage, Model3d, Order and Video, and `CREATED_AT` on the
Location, Order, ProductMedia and ProductVariant sort keys. Removed: nothing. Deprecated or removed fields that the engine still exposes stay,
because storefronts built on older Hydrogen and vercel/shop still query them and an answer is better than a validation failure: `Cart.estimatedCost`,
`Cart.discountAllocations`, `CartLine.estimatedCost`, `ProductVariant.priceV2` and `compareAtPriceV2`, `Image.src`, `originalSrc` and
`transformedSrc`, `Order.*V2`, `ProductOption.values`, `QueryRoot.productByHandle`, `collectionByHandle`, `pageByHandle` and `blogByHandle`,
`CartCost.totalTaxAmount` and `totalDutyAmount`, `*.discountApplication`, the `userErrors` field of the customer payloads, the currency codes ANG,
BYR, STD and VEF, and `DiscountApplicationAllocationMethod.ONE`. The `predictiveSearch` and `shopPayPaymentRequestSessionCreate` argument
differences are not changed.
