# Storefront contract coverage

Which GraphQL operations the vercel/shop storefront can send, and which of them are recorded from Shopify's demo store (mock.shop) and replayed against Archway.

- Source of the list: the storefront at `Archway-AI/archway-shop` (`m1/v1`), `lib/shopify/operations/*`, its fragments, and the Hydrogen helpers it mounts (`proxy.ts`). "Default" means `lib/config/index.ts` as shipped (agent, auth and analytics off; `pdp.bundles` on; search on).
- API version: Archway accepts the rolling `2026-01` to `2026-10` Shopify API window (`src/http/api-version.ts`), serving every supported version with `2026-10` behavior and returning `X-Shopify-API-Version: 2026-10`. Versions outside that window answer `404` `UNSUPPORTED_API_VERSION` (aside from the narrow, read-only, tokenless `consentManagement` shim on `POST /api/unstable/graphql.json` for unmodified Hydrogen). Every fixture is replayed at canonical `2026-10`, whatever version its stored `path` says. Four fixtures were recorded at `2026-07` and their responses are identical to the `2026-10` ones for the same request, so no fixture depends on the version. `record.ts` records only at `2026-10`.
- Replay: `PORT=<port> node conformance/run.ts` (every fixture except `Cart*`) and `PORT=<port> node conformance/cart/flow.ts` (the `Cart*` fixtures, which depend on each other). Both need a server on `<port>` seeded from mock.shop (`scripts/seed-mockshop.ts`).
- Record: `node conformance/record.ts <storefront checkout>` runs `conformance/cases.json` against mock.shop. The query of each fixture is the exact document the storefront sends (`conformance/lib/storefront-documents.ts` loads it from the storefront source). Read-only: it sends queries only.
- Fixture count: 111 (75 added here, 36 before): 96 replayed by `run.ts`, 15 `Cart*` replayed by `cart/flow.ts`. Operations in the table: 18 non-cart plus 11 cart. Eight of the fifteen `Cart*` fixtures are hand-written, not recorded (see the note under the cart table). Each has at least one fixture. Two cart mutations that nothing in the storefront sends are listed under "Not recordable".

Status words: **exact** means the whole response matches (cursors by type only, Cloudinary image URLs mapped back to their mock.shop source). **shape-only** means field names and value types match and values may differ, for the reason given.

## Default-on operations

| Operation | Defined in | Runs when | Fixtures | Status |
|---|---|---|---|---|
| `getBlog` | `operations/blogs` | Blog page; article page (for the blog's article list) | 3 (`news` with 50 and with 2 articles, unknown blog) | exact |
| `getBlogArticle` | `operations/blogs` | Article page | 5 (three articles, unknown article, unknown blog) | exact |
| `getPage` | `operations/pages` | `/pages/[handle]` | 3 (`about` which does not exist on mock.shop, `contact`, `liquid`) | exact |
| `getShopPolicies` | `operations/policies` | Footer, `/policies/[handle]`, `llms.txt`, sitemap | 2 (the second was recorded at `2026-07`; identical to the first) | exact |
| `getCollection` | `operations/collections` | `/collections/[handle]`, markdown view | 4 (`men` twice, the second recorded at `2026-07` and identical to the first; `women`; unknown handle) | exact |
| `getCollections` | `operations/collections` | `/collections/[handle]` static params, `llms.txt` | 1 | exact |
| `getCollectionsWithFeaturedImage` | `operations/collections` | `/collections` | 1 | exact |
| `collectionProducts` | `operations/products` | Collection page, "load more" | 10 (default order, page 1 of 3 and the next page, price up and down, title, newest, unknown handle, two filtered) | exact; the 2 filtered ones are **shape-only**, see "Not recordable" |
| `searchProducts` | `operations/products` | `/search`, `/collections/all`, product grids | 10 (`*` at three sizes, `shirt` at 40, page 1 of 3 and the next page, price up and down, no match, one filtered) | exact for text queries; `*` (3) and the filtered one (1) are **shape-only** (mock.shop returns nothing for `*` and ignores filters, Archway does neither) |
| `searchFacets` | `operations/products` | `/search`, `/collections/all` | 5 (`shirt`, `hoodie`, no match, `*`, one filtered) | exact; `*` and the filtered one are **shape-only**, same reasons |
| `productRecommendations` | `operations/products` | Product page: related and complementary sections | 7 (three products by two intents, unknown handle) | exact |
| `getProductByHandleWithBundles` | `operations/products` | Product page, markdown view | 9 (parent and child of a combined listing, one-option and nine-size products, sold-out child, `hoodie-old` which has the `0 2 4` availability gap, `hoodie` a second time as recorded at `2026-07`, unknown handle) | exact |
| `getProductVariantWithBundles` | `operations/products` | Product page and variant action when the chosen options are not in the loaded variant list (over 250 variants, or a combination the product lacks) | 11 (full, partial, empty, unknown value, lower-case names, sold-out child, one-option product, unknown product) | exact |
| `getSitemapPagesCount` | `operations/sitemap` | `sitemap.xml`, `/sitemap/[shard]` | 5 (every type) | exact |
| `getSitemapPage` | `operations/sitemap` | `/sitemap/[shard]` | 5 (`PAGE`, `BLOG`, `COLLECTION`, `PRODUCT` page 1 and the empty page 2) | exact |
| `getArticleSitemapPage` | `operations/sitemap` | `/sitemap/[shard]` for articles | 3 (250 per page, 2 per page, the page after it) | exact |
| `PredictiveSearch` (Hydrogen) | `lib/search/request.ts` | Search box, as you type (`/api/predictive-search`) | 7 (four words, a hyphenated word, a word with no match; one repeated, recorded at `2026-07`) | exact for products, except `hood` and `sun`: **shape-only**, see note 1 |
| `VariantSelectedOptions` (Hydrogen) | `proxy.ts` via `handleShopifyRoutes` | A product URL with `?variant=<id>` | 5 (three variants, an unknown variant, a product id) | exact. The unknown variant is a real mock.shop answer (`null`). The other four are **derived**, see note 2 |

Cart (Hydrogen `createCartServerHandlers`, `lib/cart`), replayed by `conformance/cart/flow.ts`, which reports 0 unexpected differences:

| Operation | Runs when | Fixtures | Status |
|---|---|---|---|
| `Cart` | Every page render with a cart cookie; `GET /api/cart`; first half of discount apply and remove | 1 | exact apart from the recorded discount configuration |
| `CartCreate` | First add to cart | 1 | same |
| `CartLinesAdd` | Add to cart | 2 | same |
| `CartLinesUpdate` | Quantity change | 1 | same |
| `CartLinesRemove` | Remove line, quantity to 0 | 1 | same |
| `CartDiscountCodesUpdate` | Apply or remove a discount code | 1 | same |
| `Cart` with `appliedGiftCards`, `delivery`, `deliveryGroups` | Cart pages that ask for delivery data | 1 | **hand-written** in Shopify's shape (sprint A2): no address, so gift cards, addresses and delivery groups are empty lists, never null |
| `CartCreate` with `giftCardCodes`, `Cart` with every `AppliedGiftCard` field, `CartGiftCardCodesUpdate` (2), `CartGiftCardCodesAdd`, `CartGiftCardCodesRemove` (sprint A7, `conformance/cart/build-gift-card-fixtures.py`) | A cart with a gift card: Hydrogen's `cartGiftCardCodesUpdate`, `cartGiftCardCodesAdd`, `cartGiftCardCodesRemove` and the skeleton's `appliedGiftCards` | 6 | **hand-written** in the shape of the 2026-10 schema (mock.shop has no gift cards): one card of the demo seed (`DEMO-GIFT-CARD-2026`, 100.00, `AppliedGiftCard/4200000000001`) on a cart of three 40.00 shirts, so it pays all 100.00 whatever shipping or discount is configured; each of its seven fields is selected; exact match, 0 differences. An unknown code answers `cart: null` with a `userErrors` entry (`INVALID`): `src/giftcards/cart.test.ts` covers it, since `flow.ts` needs a cart in every answer |
| `CartBuyerIdentityUpdate` with `deliveryAddressPreferences` | Setting the delivery country at checkout | 1 | **hand-written**: one delivery address, one `ONE_TIME_PURCHASE` group, the shop's one flat rate as a `SHIPPING` option, `selectedDeliveryOption` null |

The notes.

1. `PredictiveSearch`: Archway honors `unavailableProducts` (`HIDE` is the default and the storefront's value, `LAST` puts sold-out products last, `SHOW` keeps them in place). mock.shop ignores it: `hood` lists the sold-out clay hoodie and `sun` a sold-out pair of sunglasses under `HIDE`. Those two fixtures are shape-only. `queries` is always empty (mock.shop has no query suggestions either). Collections, pages and articles are empty arrays: the storefront asks for `PRODUCT` and `QUERY` only.
2. `VariantSelectedOptions`: mock.shop answers `node(id:)` with `null` for every id, a variant or not. An id that does not exist is recorded as it is. For an id that does exist, `record.ts` builds the response from mock.shop's own product listing (each variant's options and owning product; `{}` for a product id, which no `... on ProductVariant` fragment selects from). Those fixtures say so in their `derived` key.

## Off by default (listed, not recorded)

| Operation | Why it is off |
|---|---|
| `getProductByHandle`, `getProductVariant`, `createEmptyCart` (`lib/cart/server.ts`, Hydrogen's default `CartCreate` document) | Used instead of their `...WithBundles` twins when `pdp.bundles.isEnabled` is false. It is true. |
| `getProductWithVariants`, `getProductVariantBySelectedOptions`, `getProductsByIds`, `productOptionValues`, `getLocalizationCurrency` | Shopping agent tools (`agent/`). `agent.isEnabled` is false. |
| `CartBuyerIdentityUpdate`, and the cart's customer-token path | Customer sign-in. `auth.isEnabled` is false. |
| `redirects` (`urlRedirects`, Hydrogen) | `redirects.shopifyNotFound.isEnabled` is false. |
| `getCustomerProfile`, `getCustomerOrders`, `getCustomerOrder`, `getCustomerAddresses`, `customerAddressCreate`, `customerAddressUpdate`, `customerAddressDelete`, `customerUpdate` | Customer Account API, a different endpoint. `auth.isEnabled` is false. |
| `fetchCatalogSearch`, `fetchPolicyAnswer` | Not Storefront GraphQL: JSON-RPC to Shopify's `/api/ucp/mcp`, used by the agent only. |

## Not recordable from mock.shop

- **Filters.** mock.shop ignores `filters` (collection) and `productFilters` (search): `variantOption` with any value (even `Nope`), `available`, `price`, `productVendor` and `productType` all return the unfiltered list. The four filtered fixtures (two `collectionProducts`, one `searchProducts`, one `searchFacets`) are recorded so the storefront's request shape is replayed, and compare **shape-only**. Archway filters correctly (a hand check of `available:false` on `women` gives the one sold-out product), but no exact conformance test can exist for it.
- **`unavailableProducts`** in predictive search, see note 1.
- **`CartNoteUpdate`, `CartAttributesUpdate`.** No storefront component sends them. Only a third-party script calling `Shopify.actions.updateCart({ note | attributes })` does. Recording needs cart writes on mock.shop, and this lane records read-only. Archway has both resolvers (`src/cart/resolvers.ts`). A hand check ran the storefront's own documents (`makeCartQueries` with the storefront's `CART_FRAGMENT`) against Archway: a cart was created, a note and an attribute were set, and there were no GraphQL errors and no user errors.
- **Cursors from another server.** A cursor only works on the server that issued it. A paging fixture carries `pagedFrom` (the first page's fixture, the variable, the path of the cursor), and `run.ts` sends our own cursor from that first page. Three fixtures use it.

## What this lane changed in Archway

Found by these fixtures, fixed in `src/catalog`:

- `selectedOrFirstAvailableVariant`: a selection that does not name every option now gives the default variant, as Shopify does (it gave the first match).
- `encodedVariantExistence` and `encodedVariantAvailability`: no trailing comma for a product with one option; a space between values that are not adjacent (`0 2 4`).
- A combined listing's child answers `encodedVariant*`, `adjacentVariants` and `firstSelectableVariant` from the whole listing, not its own variants. `adjacentVariants` lists by variant id.
- `predictiveSearch` was missing and returned null. It now honors `unavailableProducts`.
- A combined listing's parent found no image for a child's variant when the child was in the same batch (`firstSelectableVariant.image` was null in a filtered search).
- The product sitemap lists by title, not by id.
- A hyphenated search word (`t-shirt`) stays one word.
- `scripts/seed-mockshop.ts` skips a recommendations fixture whose product does not exist.

## Customer Account API (A3)

`conformance/customer-account/` holds 23 fixtures for the Customer Account API and the OpenID Connect documents (`pnpm conformance:customer-account`, needs `scripts/dev-customer-server.ts`). They are hand-written in the shapes of Shopify's published schema (2026-10), because no recording exists: a recording needs a real shop and a real shopper. The documents are copied from vercel/shop and from Hydrogen's skeleton template (branch 2026-04), and the source of each is in its file. `conformance/customer-account/build-fixtures.py` writes the files. The run compares field structure and value types, not values. `pnpm conformance` is unchanged (96 fixtures).
