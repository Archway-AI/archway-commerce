// GraphQL documents for the areas the vercel/shop storefront has no operation for, or asks for less than the area needs.
// The storefront's own operations (collectionProducts, searchProducts, getPage, ...) are loaded from its source by the capture tool in the private
// archway-commerce-oracle checkout and stored in each fixture.
// The first four come from conformance/discovery/*.json (hand-written there, never checked against Shopify until now).
const CTX = `$country: CountryCode, $language: LanguageCode) @inContext(country: $country, language: $language`;
const money = `amount currencyCode`;

export const DOCUMENTS: Record<string, string> = {
  getFilters: `query getFilters($handle: String!, $filters: [ProductFilter!]) { collection(handle: $handle) { products(first: 1, filters: $filters) { filters { id label type presentation values { id label count input } } } } }`,
  getMenu: `query getMenu($handle: String!) { menu(handle: $handle) { id handle title itemsCount items { id title type url resourceId tags items { id title type url resourceId tags items { id title type url resourceId tags } } } } }`,
  getMenuResources: `query getMenuResources($handle: String!) { menu(handle: $handle) { items { title type resource { __typename ... on Collection { handle title } ... on Product { handle title } ... on Page { handle title } ... on Blog { handle title } } items { title resource { __typename ... on Collection { handle } ... on Product { handle } } items { title resource { __typename ... on Product { handle } } } } } } }`,
  urlRedirects: `query urlRedirects($query: String) { urlRedirects(first: 5, query: $query) { edges { cursor node { id path target } } nodes { id } pageInfo { hasNextPage hasPreviousPage } } }`,
  getProductMetafields: `query getProductMetafields($handle: String!) { product(handle: $handle) {
    material: metafield(namespace: "custom", key: "material") { id namespace key type value description createdAt updatedAt reference { __typename } }
    features: metafield(namespace: "custom", key: "features") { type value }
    unset: metafield(namespace: "custom", key: "unset") { id }
    many: metafields(identifiers: [{ namespace: "custom", key: "unset" }, { namespace: "custom", key: "material" }, { namespace: "custom", key: "features" }]) { key value type }
    related: metafield(namespace: "custom", key: "related") { type value references(first: 5) { nodes { __typename ... on Product { handle title } } pageInfo { hasNextPage } } }
    swatch: metafield(namespace: "custom", key: "swatch") { type value reference { __typename ... on Metaobject { id handle type updatedAt name: field(key: "name") { key type value } color: field(key: "color") { key type value } fields { key type value } } } }
  } }`,
  getMetaobjects: `query getMetaobjects($type: String!) { metaobjects(type: $type, first: 10) { nodes { id handle type updatedAt name: field(key: "name") { key type value } color: field(key: "color") { key type value } fields { key type value } } pageInfo { hasNextPage hasPreviousPage } } }`,
  getMetaobject: `query getMetaobject($handle: String!, $type: String!) { metaobject(handle: { handle: $handle, type: $type }) { id handle type updatedAt fields { key type value } } }`,
  listPages: `query listPages($query: String) { pages(first: 10, query: $query) { nodes { id handle title body bodySummary onlineStoreUrl } pageInfo { hasNextPage } } }`,
  listBlogs: `query listBlogs($query: String) { blogs(first: 10, query: $query) { nodes { id handle title articles(first: 5) { nodes { handle title tags } } } } }`,
  listArticles: `query listArticles($query: String) { articles(first: 10, query: $query) { nodes { id handle title tags publishedAt authorV2 { name } blog { handle } } pageInfo { hasNextPage } } }`,
  productSellingPlans: `query productSellingPlans($handle: String!, ${CTX}) { product(handle: $handle) { id handle requiresSellingPlan
    sellingPlanGroups(first: 10) { pageInfo { hasNextPage } nodes { name appName options { name values }
      sellingPlans(first: 10) { pageInfo { hasNextPage } nodes { id name description recurringDeliveries options { name value }
        priceAdjustments { orderCount adjustmentValue { __typename ... on SellingPlanPercentagePriceAdjustment { adjustmentPercentage } ... on SellingPlanFixedAmountPriceAdjustment { adjustmentAmount { ${money} } } ... on SellingPlanFixedPriceAdjustment { price { ${money} } } } }
        checkoutCharge { type value { __typename ... on MoneyV2 { ${money} } ... on SellingPlanCheckoutChargePercentageValue { percentage } } }
        billingPolicy { __typename ... on SellingPlanRecurringBillingPolicy { interval intervalCount } }
        deliveryPolicy { __typename ... on SellingPlanRecurringDeliveryPolicy { interval intervalCount } } } } } }
    variants(first: 5) { nodes { id title sellingPlanAllocations(first: 5) { nodes { checkoutChargeAmount { ${money} } remainingBalanceChargeAmount { ${money} } priceAdjustments { price { ${money} } compareAtPrice { ${money} } perDeliveryPrice { ${money} } unitPrice { ${money} } } sellingPlan { id name } } } } } } }`,
  getProductSimple: `query getProductSimple($handle: String!, ${CTX}) { product(handle: $handle) { id handle title vendor productType tags availableForSale isGiftCard totalInventory requiresSellingPlan onlineStoreUrl description descriptionHtml createdAt publishedAt updatedAt
    options { id name optionValues { name } } variantsCount { count precision } priceRange { minVariantPrice { ${money} } maxVariantPrice { ${money} } } compareAtPriceRange { minVariantPrice { ${money} } maxVariantPrice { ${money} } }
    images(first: 3) { nodes { id url altText width height } } seo { title description }
    variants(first: 10) { nodes { id title sku barcode availableForSale currentlyNotInStock quantityAvailable requiresShipping taxable weight weightUnit selectedOptions { name value } price { ${money} } compareAtPrice { ${money} } unitPrice { ${money} } image { id url } } } } }`,
};

// Cart documents. The first fragment is Hydrogen's HydrogenCartFragment as the storefront sends it (see conformance/fixtures/CartCreate--*.json).
const HYDROGEN_CART = `fragment HydrogenCartFragment on Cart{id updatedAt checkoutUrl totalQuantity note attributes{key value}cost{subtotalAmount{amount currencyCode}totalAmount{amount currencyCode}checkoutChargeAmount{amount currencyCode}}lines(first:250){nodes{id quantity attributes{key value}cost{totalAmount{amount currencyCode}subtotalAmount{amount currencyCode}amountPerQuantity{amount currencyCode}compareAtAmountPerQuantity{amount currencyCode}}merchandise{...on ProductVariant{id title sku image{id url altText width height}product{id title handle vendor productType}selectedOptions{name value}}}sellingPlanAllocation{sellingPlan{id}}...on CartLine{parentRelationship{parent{id}}}}}discountCodes{applicable code}}`;
const EVENTS_CART = `fragment EventsCartExtras on Cart {
  createdAt
  cost { subtotalAmountEstimated totalAmountEstimated }
  buyerIdentity { countryCode email }
  appliedGiftCards { id lastCharacters amountUsed { ${money} } balance { ${money} } presentmentAmountUsed { ${money} } }
  discountApplications { __typename allocationMethod targetSelection targetType totalAllocatedAmount { ${money} } value { __typename ... on PricingPercentageValue { percentage } ... on MoneyV2 { ${money} } }
    ... on CartCodeDiscountApplication { code } ... on CartAutomaticDiscountApplication { title } }
  lines(first: 250) { nodes { id
    discountAllocations { __typename discountedAmount { ${money} } targetType ... on CartAutomaticDiscountAllocation { title } ... on CartCodeDiscountAllocation { code } }
    sellingPlanAllocation { checkoutChargeAmount { ${money} } remainingBalanceChargeAmount { ${money} }
      priceAdjustments { price { ${money} } compareAtPrice { ${money} } perDeliveryPrice { ${money} } unitPrice { ${money} } }
      sellingPlan { id name description recurringDeliveries options { name value } priceAdjustments { orderCount adjustmentValue { __typename ... on SellingPlanPercentagePriceAdjustment { adjustmentPercentage } } } checkoutCharge { type value { __typename ... on MoneyV2 { ${money} } ... on SellingPlanCheckoutChargePercentageValue { percentage } } } } } } }
}`;
const cartMutation = (name: string, field: string, args: string, call: string) =>
  `mutation ${name}(${args}, ${CTX}){${field}(${call}){cart{...HydrogenCartFragment ...EventsCartExtras}userErrors{code field message}warnings{code message target}}}\n${HYDROGEN_CART}\n${EVENTS_CART}`;

DOCUMENTS.EventsCartCreate = cartMutation("EventsCartCreate", "cartCreate", "$input: CartInput!", "input: $input");
DOCUMENTS.EventsCartCreateWithDelivery = `mutation EventsCartCreateWithDelivery($input: CartInput!, ${CTX}){cartCreate(input: $input){cart{...HydrogenCartFragment ...EventsCartExtras deliveryGroups(first: 5){nodes{selectedDeliveryOption{handle title}deliveryOptions{handle title deliveryMethodType estimatedCost{${money}}}}}}userErrors{code field message}warnings{code message target}}}\n${HYDROGEN_CART}\n${EVENTS_CART}`;
DOCUMENTS.EventsCartLinesAdd = cartMutation("EventsCartLinesAdd", "cartLinesAdd", "$cartId: ID!, $lines: [CartLineInput!]!", "cartId: $cartId, lines: $lines");
DOCUMENTS.EventsCartLinesUpdate = cartMutation("EventsCartLinesUpdate", "cartLinesUpdate", "$cartId: ID!, $lines: [CartLineUpdateInput!]!", "cartId: $cartId, lines: $lines");
DOCUMENTS.EventsCartDiscountCodesUpdate = cartMutation("EventsCartDiscountCodesUpdate", "cartDiscountCodesUpdate", "$cartId: ID!, $discountCodes: [String!]!", "cartId: $cartId, discountCodes: $discountCodes");
DOCUMENTS.EventsCartGiftCardCodesUpdate = cartMutation("EventsCartGiftCardCodesUpdate", "cartGiftCardCodesUpdate", "$cartId: ID!, $giftCardCodes: [String!]!", "cartId: $cartId, giftCardCodes: $giftCardCodes");
DOCUMENTS.EventsCartGiftCardCodesAdd = cartMutation("EventsCartGiftCardCodesAdd", "cartGiftCardCodesAdd", "$cartId: ID!, $giftCardCodes: [String!]!", "cartId: $cartId, giftCardCodes: $giftCardCodes");
DOCUMENTS.EventsCartGiftCardCodesRemove = cartMutation("EventsCartGiftCardCodesRemove", "cartGiftCardCodesRemove", "$cartId: ID!, $appliedGiftCardIds: [ID!]!", "cartId: $cartId, appliedGiftCardIds: $appliedGiftCardIds");
DOCUMENTS.EventsCart = `query EventsCart($cartId: ID!, ${CTX}){cart(id: $cartId){...HydrogenCartFragment ...EventsCartExtras}}\n${HYDROGEN_CART}\n${EVENTS_CART}`;
