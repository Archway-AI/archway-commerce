// The events cases, in capture order. Cases of one flow (`flow`) run in this order against one cart. A case sends `doc` (a key of the storefront
// documents, see the capture tool in the private archway-commerce-oracle checkout, or of documents.ts) with `variables`, which may hold symbolic references (lib/refs.ts).
// `need` lists response paths that must hold a non-empty list or a non-null value, so a capture taken before the store has indexed
// a product, or an empty answer that would match anything, fails instead of being saved. `none: true` marks an answer that is meant to be empty.
export type Case = { area: string; name: string; doc: string; variables: Record<string, unknown>; need?: string[]; flow?: string };

const sale = { tag: "sale" };
const M = (handle: string, values: string) => `@variant:${handle}:${values}`;
const cases: Case[] = [];
const add = (area: string, name: string, doc: string, variables: Record<string, unknown>, extra: Partial<Case> = {}) => cases.push({ area, name, doc, variables, ...extra });

// ---- collections with filters and counts ----
const P = "data.collection.products";
add("collection", "get-menswear", "getCollection", { handle: "ev-menswear" }, { need: ["data.collection"] });
add("collection", "get-unknown", "getCollection", { handle: "ev-no-such-collection" });
add("collection", "menswear-default", "collectionProducts", { handle: "ev-menswear", first: 20, reverse: false, sortKey: "COLLECTION_DEFAULT" }, { need: [`${P}.edges`] });
add("collection", "menswear-price-asc", "collectionProducts", { handle: "ev-menswear", first: 20, reverse: false, sortKey: "PRICE" }, { need: [`${P}.edges`] });
add("collection", "menswear-newest", "collectionProducts", { handle: "ev-menswear", first: 20, reverse: true, sortKey: "CREATED" }, { need: [`${P}.edges`] });
add("collection", "menswear-available", "collectionProducts", { handle: "ev-menswear", first: 20, reverse: false, sortKey: "COLLECTION_DEFAULT", filters: [{ available: true }] }, { need: [`${P}.edges`] });
add("collection", "menswear-price-range", "collectionProducts", { handle: "ev-menswear", first: 20, reverse: false, sortKey: "COLLECTION_DEFAULT", filters: [{ price: { min: 30, max: 70 } }] }, { need: [`${P}.edges`] });
add("collection", "menswear-vendor", "collectionProducts", { handle: "ev-menswear", first: 20, reverse: false, sortKey: "COLLECTION_DEFAULT", filters: [{ productVendor: "Northline" }] }, { need: [`${P}.edges`] });
add("collection", "menswear-product-type", "collectionProducts", { handle: "ev-menswear", first: 20, reverse: false, sortKey: "COLLECTION_DEFAULT", filters: [{ productType: "Hoodie" }] }, { need: [`${P}.edges`] });
add("collection", "menswear-tag", "collectionProducts", { handle: "ev-menswear", first: 20, reverse: false, sortKey: "COLLECTION_DEFAULT", filters: [{ tag: "cotton" }] }, { need: [`${P}.edges`] });
add("collection", "menswear-variant-option", "collectionProducts", { handle: "ev-menswear", first: 20, reverse: false, sortKey: "COLLECTION_DEFAULT", filters: [{ variantOption: { name: "Color", value: "Black" } }] }, { need: [`${P}.edges`] });
add("collection", "menswear-combined", "collectionProducts", { handle: "ev-menswear", first: 20, reverse: true, sortKey: "PRICE", filters: [{ available: true }, { productVendor: "Archway Apparel" }] }, { need: [`${P}.edges`] });
add("collection", "menswear-no-match", "collectionProducts", { handle: "ev-menswear", first: 20, reverse: false, sortKey: "COLLECTION_DEFAULT", filters: [{ productVendor: "Nobody" }] });
add("collection", "smart-sale-items", "collectionProducts", { handle: "ev-sale-items", first: 20, reverse: false, sortKey: "COLLECTION_DEFAULT" }, { need: [`${P}.edges`] });
add("collection", "accessories-page-1", "collectionProducts", { handle: "ev-accessories", first: 2, reverse: false, sortKey: "COLLECTION_DEFAULT" }, { need: [`${P}.edges`] });
add("collection", "accessories-page-2", "collectionProducts", { handle: "ev-accessories", first: 2, after: "@previous:data.collection.products.pageInfo.endCursor", reverse: false, sortKey: "COLLECTION_DEFAULT" }, { need: [`${P}.edges`] });
add("collection", "unknown-products", "collectionProducts", { handle: "ev-no-such-collection", first: 20, reverse: false, sortKey: "COLLECTION_DEFAULT" });
add("collection", "filters-menswear", "getFilters", { handle: "ev-menswear", filters: [] }, { need: ["data.collection.products.filters"] });
add("collection", "filters-accessories-available", "getFilters", { handle: "ev-accessories", filters: [{ available: true }] }, { need: ["data.collection.products.filters"] });
add("collection", "filters-smart", "getFilters", { handle: "ev-sale-items", filters: [] }, { need: ["data.collection.products.filters"] });
add("collection", "filters-unknown", "getFilters", { handle: "ev-no-such-collection", filters: [] });

// ---- search with filters ----
const S = "data.search";
add("search", "ev-relevance", "searchProducts", { query: "ev", first: 20, reverse: false, sortKey: "RELEVANCE" }, { need: [`${S}.edges`] });
add("search", "hoodie", "searchProducts", { query: "hoodie", first: 10, reverse: false, sortKey: "RELEVANCE" }, { need: [`${S}.edges`] });
add("search", "ev-price-desc", "searchProducts", { query: "ev", first: 20, reverse: true, sortKey: "PRICE" }, { need: [`${S}.edges`] });
add("search", "ev-available", "searchProducts", { query: "ev", first: 20, reverse: false, sortKey: "RELEVANCE", productFilters: [{ available: true }] }, { need: [`${S}.edges`] });
add("search", "ev-price-range", "searchProducts", { query: "ev", first: 20, reverse: false, sortKey: "RELEVANCE", productFilters: [{ price: { min: 20, max: 50 } }] }, { need: [`${S}.edges`] });
add("search", "ev-vendor", "searchProducts", { query: "ev", first: 20, reverse: false, sortKey: "RELEVANCE", productFilters: [{ productVendor: "Harbor & Co" }] }, { need: [`${S}.edges`] });
add("search", "ev-product-type", "searchProducts", { query: "ev", first: 20, reverse: false, sortKey: "RELEVANCE", productFilters: [{ productType: "Accessories" }] }, { need: [`${S}.edges`] });
add("search", "ev-tag", "searchProducts", { query: "ev", first: 20, reverse: false, sortKey: "RELEVANCE", productFilters: [sale] }, { need: [`${S}.edges`] });
add("search", "ev-variant-option", "searchProducts", { query: "ev", first: 20, reverse: false, sortKey: "RELEVANCE", productFilters: [{ variantOption: { name: "Size", value: "L" } }] }, { need: [`${S}.edges`] });
add("search", "ev-page-1", "searchProducts", { query: "ev", first: 5, reverse: false, sortKey: "PRICE" }, { need: [`${S}.edges`] });
add("search", "ev-page-2", "searchProducts", { query: "ev", first: 5, after: "@previous:data.search.pageInfo.endCursor", reverse: false, sortKey: "PRICE" }, { need: [`${S}.edges`] });
add("search", "no-match", "searchProducts", { query: "zzzzqq", first: 5, reverse: false, sortKey: "RELEVANCE" });
add("search", "facets-ev", "searchFacets", { query: "ev" }, { need: [`${S}.productFilters`] });
add("search", "facets-ev-vendor", "searchFacets", { query: "ev", productFilters: [{ productVendor: "Northline" }] }, { need: [`${S}.productFilters`] });
add("search", "facets-hoodie", "searchFacets", { query: "hoodie" }, { need: [`${S}.productFilters`] });
add("search", "facets-no-match", "searchFacets", { query: "zzzzqq" });

// ---- menus ----
add("menu", "main-menu", "getMenu", { handle: "main-menu" }, { need: ["data.menu.items"] });
add("menu", "footer", "getMenu", { handle: "footer" }, { need: ["data.menu.items"] });
add("menu", "unknown", "getMenu", { handle: "no-such-menu" });
add("menu", "main-menu-resources", "getMenuResources", { handle: "main-menu" }, { need: ["data.menu.items"] });

// ---- metafields and metaobjects on a product ----
add("metafields", "hoodie", "getProductMetafields", { handle: "ev-pullover-hoodie" }, { need: ["data.product.material", "data.product.related", "data.product.swatch"] });
add("metafields", "tote-no-references", "getProductMetafields", { handle: "ev-canvas-tote" }, { need: ["data.product.material"] });
add("metafields", "unknown-product", "getProductMetafields", { handle: "ev-no-such-product" });
add("metafields", "metaobjects-swatch", "getMetaobjects", { type: "swatch" }, { need: ["data.metaobjects.nodes"] });
add("metafields", "metaobjects-unknown-type", "getMetaobjects", { type: "no_such_type" });
add("metafields", "metaobject-by-handle", "getMetaobject", { handle: "olive", type: "swatch" }, { need: ["data.metaobject"] });
add("metafields", "metaobject-unknown-handle", "getMetaobject", { handle: "no-such-swatch", type: "swatch" });

// ---- pages, blogs, articles ----
add("content", "page-about", "getPage", { handle: "ev-about-us" }, { need: ["data.page"] });
add("content", "page-unknown", "getPage", { handle: "ev-no-such-page" });
add("content", "pages-list", "listPages", { query: "handle:ev-about-us" }, { need: ["data.pages.nodes"] });
add("content", "blog-journal", "getBlog", { handle: "ev-journal", first: 10 }, { need: ["data.blog.articles.nodes"] });
add("content", "blog-unknown", "getBlog", { handle: "ev-no-such-blog", first: 10 });
add("content", "article-lookbook", "getBlogArticle", { blogHandle: "ev-journal", articleHandle: "ev-spring-lookbook" }, { need: ["data.blog.articleByHandle"] });
add("content", "article-unknown", "getBlogArticle", { blogHandle: "ev-journal", articleHandle: "ev-no-such-article" });
add("content", "blogs-list", "listBlogs", { query: "handle:ev-journal" }, { need: ["data.blogs.nodes"] });
add("content", "articles-by-tag", "listArticles", { query: "tag:lookbook" }, { need: ["data.articles.nodes"] });

// ---- url redirects ----
add("redirects", "all", "urlRedirects", {}, { need: ["data.urlRedirects.nodes"] });
add("redirects", "by-path", "urlRedirects", { query: "path:/old-hoodie" }, { need: ["data.urlRedirects.nodes"] });
add("redirects", "no-match", "urlRedirects", { query: "path:/no-such-redirect" });

// ---- products: selling plan groups, options, variants ----
add("product", "selling-plans-coffee", "productSellingPlans", { handle: "ev-coffee-beans" }, { need: ["data.product.sellingPlanGroups.nodes"] });
add("product", "selling-plans-bottle", "productSellingPlans", { handle: "ev-water-bottle" }, { need: ["data.product.sellingPlanGroups.nodes"] });
add("product", "selling-plans-none", "productSellingPlans", { handle: "ev-classic-tee" });
add("product", "selling-plans-unknown", "productSellingPlans", { handle: "ev-no-such-product" });
add("product", "detail-coffee-with-bundles", "getProductByHandleWithBundles", { handle: "ev-coffee-beans" }, { need: ["data.product"] });
add("product", "detail-tee-with-bundles", "getProductByHandleWithBundles", { handle: "ev-classic-tee" }, { need: ["data.product"] });
add("product", "detail-sold-out", "getProductByHandleWithBundles", { handle: "ev-sunglasses" }, { need: ["data.product"] });
add("product", "detail-no-options", "getProductByHandleWithBundles", { handle: "ev-canvas-tote" }, { need: ["data.product"] });
add("product", "simple-tee", "getProductSimple", { handle: "ev-classic-tee" }, { need: ["data.product"] });
add("product", "simple-poster", "getProductSimple", { handle: "ev-limited-poster" }, { need: ["data.product"] });
add("product", "variant-selected", "getProductVariantWithBundles", { handle: "ev-classic-tee", selectedOptions: [{ name: "Size", value: "M" }, { name: "Color", value: "Black" }] }, { need: ["data.product.selectedOrFirstAvailableVariant"] });
add("product", "variant-sold-out-combination", "getProductVariantWithBundles", { handle: "ev-classic-tee", selectedOptions: [{ name: "Size", value: "L" }, { name: "Color", value: "Sand" }] }, { need: ["data.product.selectedOrFirstAvailableVariant"] });

// ---- recommendations and predictive search ----
const R = "data.productRecommendations";
add("recommendations", "tee-related", "productRecommendations", { handle: "ev-classic-tee", intent: "RELATED" }, { need: [R] });
add("recommendations", "tee-complementary", "productRecommendations", { handle: "ev-classic-tee", intent: "COMPLEMENTARY" });
add("recommendations", "coffee-related", "productRecommendations", { handle: "ev-coffee-beans", intent: "RELATED" }, { need: [R] });
add("recommendations", "unknown", "productRecommendations", { handle: "ev-no-such-product", intent: "RELATED" });
const predict = (term: string, unavailableProducts = "HIDE", limit = 4) => ({ limit, limitScope: "EACH", term, types: ["PRODUCT", "QUERY", "COLLECTION", "PAGE", "ARTICLE"], unavailableProducts });
add("predictive", "hood", "PredictiveSearch", predict("hood"), { need: ["data.predictiveSearch.products"] });
add("predictive", "linen", "PredictiveSearch", predict("linen"), { need: ["data.predictiveSearch.products"] });
add("predictive", "sold-out-hide", "PredictiveSearch", predict("sunglasses"));
add("predictive", "sold-out-show", "PredictiveSearch", predict("sunglasses", "SHOW"), { need: ["data.predictiveSearch.products"] });
add("predictive", "sold-out-last", "PredictiveSearch", predict("ev", "LAST", 10), { need: ["data.predictiveSearch.products"] });
add("predictive", "collections-and-pages", "PredictiveSearch", predict("ev", "HIDE", 3), { need: ["data.predictiveSearch.collections"] });
add("predictive", "no-match", "PredictiveSearch", predict("zzzzqq"));

// ---- carts. Each flow starts a new cart. ----
const ctx = {};
const line = (variant: string, quantity = 1, extra: Record<string, unknown> = {}) => ({ merchandiseId: variant, quantity, ...extra });
const PLAN = "Monthly, 10% off";
const flow = (name: string) => ({ flow: name });
const cart = "data.cartCreate.cart";
// Subscribe and save: a selling plan on the first line, then on an added line, then a quantity change.
add("cart-selling-plan", "create-with-plan", "EventsCartCreate", { input: { lines: [line(M("ev-coffee-beans", "250g"), 2, { sellingPlanId: `@selling-plan:ev-coffee-beans:${PLAN}` })] } }, { ...flow("selling-plan"), need: [`${cart}.lines.nodes`] });
add("cart-selling-plan", "add-plan-line", "EventsCartLinesAdd", { cartId: "@cart", lines: [line(M("ev-water-bottle", ""), 1, { sellingPlanId: "@selling-plan:ev-water-bottle:Every 2 months, 15% off" }), line(M("ev-classic-tee", "M / Black"), 1)] }, { ...flow("selling-plan"), need: ["data.cartLinesAdd.cart.lines.nodes"] });
add("cart-selling-plan", "update-quantity", "EventsCartLinesUpdate", { cartId: "@cart", lines: [{ id: "@line:0", quantity: 3 }] }, { ...flow("selling-plan"), need: ["data.cartLinesUpdate.cart.lines.nodes"] });
add("cart-selling-plan", "read-back", "EventsCart", { cartId: "@cart" }, { ...flow("selling-plan"), need: ["data.cart.lines.nodes"] });
add("cart-selling-plan", "plan-on-plain-product", "EventsCartLinesAdd", { cartId: "@cart", lines: [line(M("ev-trail-shorts", "M"), 1, { sellingPlanId: `@selling-plan:ev-coffee-beans:${PLAN}` })] }, flow("selling-plan"));
// Automatic discount (15% on the sale collection): socks and the hoodie are in it, the tee is not.
add("cart-automatic-discount", "create", "EventsCartCreate", { input: { lines: [line(M("ev-running-socks", "M"), 2), line(M("ev-pullover-hoodie", "L / Olive"), 1)] } }, { ...flow("automatic"), need: [`${cart}.lines.nodes`, `${cart}.lines.nodes.0.discountAllocations`] });
add("cart-automatic-discount", "add-non-sale-line", "EventsCartLinesAdd", { cartId: "@cart", lines: [line(M("ev-trail-shorts", "M"), 1)] }, { ...flow("automatic"), need: ["data.cartLinesAdd.cart.lines.nodes"] });
add("cart-automatic-discount", "read-back", "EventsCart", { cartId: "@cart" }, { ...flow("automatic"), need: ["data.cart.lines.nodes"] });
// Discount code: valid, invalid, then removed. The tee is not in the sale collection, so only the code can discount it.
add("cart-discount-code", "create", "EventsCartCreate", { input: { lines: [line(M("ev-leather-belt", "M"), 1), line(M("ev-wool-beanie", "Black"), 2)] } }, { ...flow("code"), need: [`${cart}.lines.nodes`] });
add("cart-discount-code", "apply-valid", "EventsCartDiscountCodesUpdate", { cartId: "@cart", discountCodes: ["EVENTS10"] }, { ...flow("code"), need: ["data.cartDiscountCodesUpdate.cart.discountCodes"] });
add("cart-discount-code", "apply-invalid", "EventsCartDiscountCodesUpdate", { cartId: "@cart", discountCodes: ["NOSUCHCODE"] }, { ...flow("code"), need: ["data.cartDiscountCodesUpdate.cart.discountCodes"] });
add("cart-discount-code", "apply-two", "EventsCartDiscountCodesUpdate", { cartId: "@cart", discountCodes: ["EVENTS10", "NOSUCHCODE"] }, flow("code"));
add("cart-discount-code", "remove-all", "EventsCartDiscountCodesUpdate", { cartId: "@cart", discountCodes: [] }, flow("code"));
// Gift cards: apply, add, apply a code that does not exist, remove.
const gift = "data.cartGiftCardCodesUpdate.cart";
add("cart-gift-card", "create", "EventsCartCreate", { input: { lines: [line(M("ev-pullover-hoodie", "M / Black"), 1), line(M("ev-leather-belt", "L"), 1)] } }, { ...flow("gift-card"), need: [`${cart}.lines.nodes`] });
add("cart-gift-card", "update-valid", "EventsCartGiftCardCodesUpdate", { cartId: "@cart", giftCardCodes: ["@gift-card-code"] }, { ...flow("gift-card"), need: [`${gift}.appliedGiftCards`] });
add("cart-gift-card", "add-invalid", "EventsCartGiftCardCodesAdd", { cartId: "@cart", giftCardCodes: ["NOSUCHGIFTCARD1"] }, flow("gift-card"));
add("cart-gift-card", "read-back", "EventsCart", { cartId: "@cart" }, { ...flow("gift-card"), need: ["data.cart.appliedGiftCards"] });
add("cart-gift-card", "remove", "EventsCartGiftCardCodesRemove", { cartId: "@cart", appliedGiftCardIds: ["@applied-gift-card:0"] }, flow("gift-card"));
add("cart-gift-card", "add-valid", "EventsCartGiftCardCodesAdd", { cartId: "@cart", giftCardCodes: ["@gift-card-code"] }, { ...flow("gift-card"), need: ["data.cartGiftCardCodesAdd.cart.appliedGiftCards"] });
add("cart-gift-card", "update-empty", "EventsCartGiftCardCodesUpdate", { cartId: "@cart", giftCardCodes: [] }, flow("gift-card"));
// Errors on a fresh cart.
add("cart-errors", "create-unknown-variant", "EventsCartCreate", { input: { lines: [line("@missing:ProductVariant", 1)] } }, flow("errors"));
add("cart-errors", "create-sold-out-variant", "EventsCartCreate", { input: { lines: [line(M("ev-classic-tee", "L / Sand"), 1)] } }, flow("errors"));
add("cart-errors", "create-over-stock", "EventsCartCreate", { input: { lines: [line(M("ev-leather-belt", "S"), 50)] } }, flow("errors"));
add("cart-errors", "read-unknown-cart", "EventsCart", { cartId: "gid://shopify/Cart/ev-no-such-cart?key=0" }, flow("errors"));
add("cart-errors", "update-unknown-cart", "EventsCartLinesAdd", { cartId: "gid://shopify/Cart/ev-no-such-cart?key=0", lines: [line(M("ev-classic-tee", "M / Black"))] }, flow("errors"));

// ---- GraphQL errors ----
add("errors", "unknown-field", "rawUnknownField", {});
add("errors", "missing-variable", "rawMissingVariable", {});
add("errors", "bad-variable-type", "rawBadVariableType", { first: "many" });

// ---- Follow-up captures (appended so fixture numbers 001-111 stay stable) ----
add("cart-gift-card", "shipping-partial", "EventsCartCreateWithDelivery", {
  input: {
    lines: [line(M("ev-leather-belt", "L"), 1)],
    buyerIdentity: { deliveryAddressPreferences: [{ deliveryAddress: { address1: "150 Main St", city: "New York", province: "NY", country: "US", zip: "10001" } }] },
    giftCardCodes: ["@gift-card-code"],
  },
}, { ...flow("gift-card-shipping"), need: [`${cart}.appliedGiftCards`, `${cart}.deliveryGroups.nodes`] });

export const CASES = cases;
export const RAW_DOCUMENTS: Record<string, string> = {
  rawUnknownField: `{ shop { name noSuchField } }`,
  rawMissingVariable: `query($handle: String!) { product(handle: $handle) { id } }`,
  rawBadVariableType: `query($first: Int!) { products(first: $first) { nodes { id } } }`,
};
void ctx;
