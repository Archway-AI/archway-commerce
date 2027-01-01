import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Kind, parse } from "graphql";
import type { DefinitionNode, GraphQLSchema, ObjectTypeDefinitionNode } from "graphql";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DOC_PATH = "docs/compatibility-matrix.md";
const GENERATOR = "scripts/generate-compatibility-matrix.ts";

export const CATEGORIES = ["implemented", "conditionally_supported", "explicitly_refused", "schema_only"] as const;
export type Category = (typeof CATEGORIES)[number];
export type SurfaceName = "Storefront" | "Admin GraphQL" | "Customer Account";
export type RootField = { surface: SurfaceName; kind: "Query" | "Mutation"; name: string; category: Category; detail: string };
export type Matrix = {
  markdown: string;
  fields: RootField[];
  sdlCounts: Record<SurfaceName, number>;
  counts: Record<SurfaceName, Record<Category, number>>;
};

type Check = { file: string; includes: string };
type Fence = { id: string; surface: SurfaceName; roots: string[]; source: string; checks: Check[]; note: string };
type Resolvers = Record<string, Record<string, unknown>>;

const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

const SURFACES: { name: SurfaceName; sdl: string }[] = [
  { name: "Storefront", sdl: "src/storefront.schema.graphql" },
  { name: "Admin GraphQL", sdl: "src/admin-graphql/schema.graphql" },
  { name: "Customer Account", sdl: "src/customer/customer-account.schema.graphql" },
];

function sdlRootFields(sdl: string): { query: string[]; mutation: string[] } {
  const defs: readonly DefinitionNode[] = parse(read(sdl), { noLocation: true }).definitions;
  const schemaDef = defs.find((d) => d.kind === Kind.SCHEMA_DEFINITION);
  const rootName = (op: "query" | "mutation", fallback: string) => {
    const found = schemaDef && "operationTypes" in schemaDef ? schemaDef.operationTypes?.find((o) => o.operation === op) : undefined;
    return found?.type.name.value ?? fallback;
  };
  const fieldsOf = (name: string) => defs
    .filter((d): d is ObjectTypeDefinitionNode => (d.kind === Kind.OBJECT_TYPE_DEFINITION || d.kind === Kind.OBJECT_TYPE_EXTENSION) && d.name.value === name)
    .flatMap((d) => (d.fields ?? []).map((f) => f.name.value));
  return { query: fieldsOf(rootName("query", "Query")), mutation: fieldsOf(rootName("mutation", "Mutation")) };
}

const FENCES: Fence[] = [
  {
    id: "cart-completion", surface: "Storefront", source: "src/cart/completion.ts",
    roots: ["cartPrepareForCompletion", "cartSubmitForCompletion", "cartCompletionAttempt"],
    note: "Orders are placed only through the zero-due path. A priced cart, or one with shipping or tax, is redirected to checkout.",
    checks: [
      { file: "src/cart/completion.ts", includes: "PAYMENTS_METHOD_REQUIRED" },
      { file: "src/cart/completion.ts", includes: "REDIRECT_TO_CHECKOUT_REQUIRED" },
      { file: "src/cart/completion.ts", includes: "placeFreeOrderInTx" },
      { file: "src/checkout/start.ts", includes: "Continue in checkout." },
    ],
  },
  {
    id: "item-refund-fence", surface: "Admin GraphQL", source: "src/orders/refund.ts",
    roots: ["refundCreate"],
    note: "A refund by item or one that pays a return is refused on edited or exchanged orders, and on orders with more than one Stripe sale. A refund by amount stays available.",
    checks: [{ file: "src/orders/refund.ts", includes: 'fenceRefusal(db, order, "refund_items")' }],
  },
  {
    id: "return-fence", surface: "Admin GraphQL", source: "src/returns/store.ts",
    roots: ["returnCreate", "returnRequest", "returnApproveRequest"],
    note: "Returns are refused on edited or exchanged orders and on orders with more than one Stripe sale. Exchange lines are refused everywhere.",
    checks: [
      { file: "src/returns/store.ts", includes: 'plan.exchangeLineItems?.length ? "exchange" : "return"' },
      { file: "src/returns/store.ts", includes: 'fenceRefusal(tx, order, "exchange")' },
    ],
  },
  {
    id: "return-remove-fence", surface: "Admin GraphQL", source: "src/returns/remove.ts",
    roots: ["removeFromReturn"],
    note: "Item-level return changes follow the return fence.",
    checks: [{ file: "src/returns/remove.ts", includes: 'fenceRefusal(tx, order, "return")' }],
  },
  {
    id: "returnable-fence", surface: "Admin GraphQL", source: "src/admin-graphql/returns.ts",
    roots: ["returnableFulfillments", "returnableFulfillment"],
    note: "A fenced order reports no returnable fulfillments.",
    checks: [{ file: "src/admin-graphql/returns.ts", includes: 'if (await fenceRefusal(ctx.db, order, "return")) return [];' }],
  },
  {
    id: "return-process", surface: "Admin GraphQL", source: "src/admin-graphql/return-process.ts",
    roots: ["returnProcess"],
    note: "Exchange lines, duty refunds, shipping refunds and tip refunds are refused with FEATURE_NOT_ENABLED. Over-refunding and refund methods are refused. A financial transfer needs a non-base governance mode.",
    checks: [
      { file: "src/admin-graphql/return-process.ts", includes: 'unsupported("input.exchangeLineItems")' },
      { file: "src/admin-graphql/return-process.ts", includes: 'unsupported("input.refundDuties")' },
      { file: "src/admin-graphql/return-process.ts", includes: 'unsupported("input.refundShipping")' },
      { file: "src/admin-graphql/return-process.ts", includes: 'unsupported("input.tipLineId")' },
      { file: "src/admin-graphql/return-process.ts", includes: 'ctx.runtime.gov.mode === "base"' },
      { file: "src/returns/process.ts", includes: 'fenceRefusal(tx, order, "refund_items")' },
    ],
  },
  {
    id: "order-edit-fence", surface: "Admin GraphQL", source: "src/orders/edit-session.ts",
    roots: ["orderEditBegin", "orderEditCommit"],
    note: "No edit while an item refund or a return is open on the order. Checked at begin and again at commit.",
    checks: [{ file: "src/orders/edit-session.ts", includes: 'fenceRefusal(tx, order, "edit")' }],
  },
  {
    id: "customer-return-fence", surface: "Customer Account", source: "src/returns/store.ts",
    roots: ["orderRequestReturn", "returnCalculate"],
    note: "Customer return requests and previews go through the same return and exchange fence.",
    checks: [
      { file: "src/customer/account.ts", includes: "calculateReturn(tx, order, plan" },
      { file: "src/returns/store.ts", includes: 'plan.exchangeLineItems?.length ? "exchange" : "return"' },
    ],
  },
];

const ARGUMENT_REFUSALS: Fence[] = [
  {
    id: "fulfillment-order-hold-notify", surface: "Admin GraphQL", source: "src/admin-graphql/fulfillment-holds.ts",
    roots: ["fulfillmentOrderHold"],
    note: "Rejects fulfillmentHold.notifyMerchant: true (Merchant notification is unsupported).",
    checks: [{ file: "src/admin-graphql/fulfillment-holds.ts", includes: 'if (input.notifyMerchant === true) throw new UserError(400, "Merchant notification is unsupported"' }],
  },
  {
    id: "refund-create-options", surface: "Admin GraphQL", source: "src/admin-graphql/mutations.ts",
    roots: ["refundCreate"],
    note: "Rejects input.processedAt, input.discrepancyReason, input.refundMethods, input.refundDuties, and input.allowOverRefunding.",
    checks: [{ file: "src/admin-graphql/mutations.ts", includes: '["processedAt", "discrepancyReason", "refundMethods", "refundDuties", "allowOverRefunding"]' }],
  },
  {
    id: "return-decision-notify", surface: "Admin GraphQL", source: "src/admin-graphql/returns.ts",
    roots: ["returnApproveRequest", "returnDeclineRequest"],
    note: "Rejects input.notifyCustomer: true (Customer notification is unavailable).",
    checks: [{ file: "src/admin-graphql/returns.ts", includes: 'if (input.notifyCustomer) throw new UserError(400, "Customer notification is unavailable"' }],
  },
  {
    id: "product-create-options", surface: "Admin GraphQL", source: "src/admin-graphql/mutations.ts",
    roots: ["productCreate"],
    note: "Rejects giftCard, requiresSellingPlan, templateSuffix, giftCardTemplateSuffix, combinedListingRole, claimOwnership, and linked metafield options (linkedMetafield, linkedMetafieldValue).",
    checks: [
      { file: "src/admin-graphql/mutations.ts", includes: "PRODUCT_CREATE_UNSUPPORTED" },
      { file: "src/admin-graphql/mutations.ts", includes: '"Linked metafield options are not supported"' },
      { file: "src/admin-graphql/mutations.ts", includes: '"Linked metafield option values are not supported"' },
    ],
  },
  {
    id: "product-update-options", surface: "Admin GraphQL", source: "src/admin-graphql/mutations.ts",
    roots: ["productUpdate"],
    note: "Rejects requiresSellingPlan, templateSuffix, giftCardTemplateSuffix, and deleteConflictingConstrainedMetafields.",
    checks: [{ file: "src/admin-graphql/mutations.ts", includes: "PRODUCT_UPDATE_UNSUPPORTED" }],
  },
  {
    id: "product-variants-bulk-update-options", surface: "Admin GraphQL", source: "src/admin-graphql/mutations.ts",
    roots: ["productVariantsBulkUpdate"],
    note: "Rejects optionValues, metafields, inventoryQuantities, quantityAdjustments, taxCode, mediaSrc, unitPriceMeasurement, showUnitPrice, requiresComponents, published, typed barcodes[].type, and inventoryItem.measurement.shippingPackageId.",
    checks: [
      { file: "src/admin-graphql/mutations.ts", includes: "UNSUPPORTED_VARIANT_BULK_FIELDS" },
      { file: "src/admin-graphql/mutations.ts", includes: '"Typed barcodes are not supported; omit type"' },
      { file: "src/admin-graphql/mutations.ts", includes: '"shippingPackageId is not supported on productVariantsBulkUpdate"' },
    ],
  },
  {
    id: "product-variants-bulk-create-options", surface: "Admin GraphQL", source: "src/admin-graphql/variant-operations.ts",
    roots: ["productVariantsBulkCreate"],
    note: "Rejects optionValues[].linkedMetafieldValue, typed barcodes[].type (or more than one barcode), and unlisted variant or inventoryItem fields.",
    checks: [
      { file: "src/admin-graphql/variant-operations.ts", includes: '"Linked options are unsupported"' },
      { file: "src/admin-graphql/variant-operations.ts", includes: '"Only one untyped barcode is supported"' },
    ],
  },
  {
    id: "product-synchronous-only", surface: "Admin GraphQL", source: "src/admin-graphql/catalog-lifecycle.ts",
    roots: ["productDelete", "productDuplicate"],
    note: "Rejects synchronous: false (Asynchronous product operations are not supported).",
    checks: [{ file: "src/admin-graphql/catalog-lifecycle.ts", includes: 'if (synchronous === false) throw userError(400, ["synchronous"], "Asynchronous product operations are not supported."' }],
  },
  {
    id: "order-update-fields", surface: "Admin GraphQL", source: "src/admin-graphql/mutations.ts",
    roots: ["orderUpdate"],
    note: "Rejects OrderInput fields other than id, note, tags, and shippingAddress.",
    checks: [{ file: "src/admin-graphql/mutations.ts", includes: '!["id", "note", "tags", "shippingAddress"].includes(key)' }],
  },
  {
    id: "order-manual-payment-options", surface: "Admin GraphQL", source: "src/admin-graphql/mutations.ts",
    roots: ["orderCreateManualPayment"],
    note: "Rejects paymentMethodName other than manual and partial manual payments below the unpaid balance.",
    checks: [
      { file: "src/admin-graphql/mutations.ts", includes: '"Only the manual payment method is available"' },
      { file: "src/admin-graphql/mutations.ts", includes: '"Partial manual payments are unavailable"' },
    ],
  },
  {
    id: "inventory-item-update-fields", surface: "Admin GraphQL", source: "src/admin-graphql/mutations.ts",
    roots: ["inventoryItemUpdate"],
    note: "Rejects unlisted InventoryItemInput properties and requires measurement.weight when measurement is provided.",
    checks: [{ file: "src/admin-graphql/mutations.ts", includes: '"This inventory property is unsupported"' }],
  },
  {
    id: "collection-create-options", surface: "Admin GraphQL", source: "src/admin-graphql/customer-collection.ts",
    roots: ["collectionCreate"],
    note: "Rejects unlisted CollectionInput fields and unsupported sortOrder values.",
    checks: [{ file: "src/admin-graphql/customer-collection.ts", includes: '"This collection sort order is not supported"' }],
  },
  {
    id: "collection-update-options", surface: "Admin GraphQL", source: "src/admin-graphql/customer-collection.ts",
    roots: ["collectionUpdate"],
    note: "Rejects redirectNewHandle: true (Automatic redirects are not supported), unlisted CollectionInput fields, and unsupported sortOrder values.",
    checks: [
      { file: "src/admin-graphql/customer-collection.ts", includes: '"Automatic redirects are not supported"' },
      { file: "src/admin-graphql/customer-collection.ts", includes: '"This collection sort order is not supported"' },
    ],
  },
  {
    id: "customer-write-fields", surface: "Admin GraphQL", source: "src/admin-graphql/customer-collection.ts",
    roots: ["customerCreate", "customerUpdate"],
    note: "Rejects CustomerInput fields outside email, firstName, lastName, locale, note, phone, tags, taxExempt, and taxExemptions.",
    checks: [{ file: "src/admin-graphql/customer-collection.ts", includes: 'assertKnownKeys(input, update ? [...CUSTOMER_FIELDS, "id"] : CUSTOMER_FIELDS)' }],
  },
  {
    id: "order-edit-add-variant-options", surface: "Admin GraphQL", source: "src/admin-graphql/order-edits.ts",
    roots: ["orderEditAddVariant"],
    note: "Rejects locationId (uses shop inventory routing rules).",
    checks: [{ file: "src/admin-graphql/order-edits.ts", includes: 'if (locationId != null) throw new UserError(400, "This edit uses the shop inventory routing rules."' }],
  },
  {
    id: "order-edit-add-custom-item-options", surface: "Admin GraphQL", source: "src/admin-graphql/order-edits.ts",
    roots: ["orderEditAddCustomItem"],
    note: "Rejects locationId and taxable: false (Per-item tax exemptions are unavailable).",
    checks: [
      { file: "src/admin-graphql/order-edits.ts", includes: 'if (a.taxable === false) throw new UserError(400, "Per-item tax exemptions are unavailable."' },
    ],
  },
  {
    id: "publishable-scheduled-publishing", surface: "Admin GraphQL", source: "src/admin-graphql/publications.ts",
    roots: ["publishablePublish", "publishableUnpublish"],
    note: "Rejects input[].publishDate (Scheduled publishing is unavailable).",
    checks: [{ file: "src/admin-graphql/publications.ts", includes: 'if (publishDate != null) throw new UserError(400, "Scheduled publishing is unavailable."' }],
  },
  {
    id: "article-inline-blog", surface: "Admin GraphQL", source: "src/admin-graphql/editorial.ts",
    roots: ["articleCreate", "articleUpdate"],
    note: "Rejects inline blog creation input (use an existing blogId).",
    checks: [{ file: "src/admin-graphql/editorial.ts", includes: '"Use an existing blogId. Creating a blog with an article is unsupported."' }],
  },
  {
    id: "staged-uploads-resource", surface: "Admin GraphQL", source: "src/admin-graphql/bulk-operations.ts",
    roots: ["stagedUploadsCreate"],
    note: "Rejects resource values other than BULK_MUTATION_VARIABLES.",
    checks: [{ file: "src/admin-graphql/bulk-operations.ts", includes: 'u.resource !== "BULK_MUTATION_VARIABLES"' }],
  },
  {
    id: "inventory-shipment-receive-options", surface: "Admin GraphQL", source: "src/admin-graphql/inventory-transfers.ts",
    roots: ["inventoryShipmentReceive"],
    note: "Rejects dateReceived and CANCELED receive reasons or bulkReceiveAction.",
    checks: [
      { file: "src/admin-graphql/inventory-transfers.ts", includes: '"Receipt times are recorded on arrival"' },
      { file: "src/admin-graphql/inventory-transfers.ts", includes: '"Canceling shipment units is unavailable"' },
    ],
  },
  {
    id: "subscription-contract-create-options", surface: "Admin GraphQL", source: "src/admin-graphql/subscription-drafts.ts",
    roots: ["subscriptionContractCreate"],
    note: "Rejects billingPolicy minCycles/maxCycles/anchors, deliveryPolicy anchors, localDelivery/pickup delivery methods, and non-title shippingOption fields.",
    checks: [
      { file: "src/admin-graphql/subscription-drafts.ts", includes: "POLICY_EXTRAS" },
      { file: "src/admin-graphql/subscription-drafts.ts", includes: '"Only shipping is supported as a subscription contract\'s delivery method"' },
    ],
  },
  {
    id: "subscription-contract-atomic-create-options", surface: "Admin GraphQL", source: "src/admin-graphql/subscription-drafts.ts",
    roots: ["subscriptionContractAtomicCreate"],
    note: "Rejects discountCodes, lines[].discounts, lines[].line.pricingPolicy, billingPolicy minCycles/maxCycles/anchors, deliveryPolicy anchors, localDelivery/pickup, and non-title shippingOption fields.",
    checks: [
      { file: "src/admin-graphql/subscription-drafts.ts", includes: '"Discount codes on a new subscription contract are not supported yet"' },
      { file: "src/admin-graphql/subscription-drafts.ts", includes: '"Line discounts on a new subscription contract are not supported yet"' },
    ],
  },
  {
    id: "subscription-draft-update-options", surface: "Admin GraphQL", source: "src/admin-graphql/subscription-drafts.ts",
    roots: ["subscriptionDraftUpdate"],
    note: "Rejects input.paymentMethodId, input.billingPolicy, input.deliveryPolicy, localDelivery/pickup, and non-title shippingOption fields.",
    checks: [{ file: "src/admin-graphql/subscription-drafts.ts", includes: "UNSUPPORTED_DRAFT_FIELDS" }],
  },
  {
    id: "subscription-draft-line-pricing-policy", surface: "Admin GraphQL", source: "src/admin-graphql/subscription-drafts.ts",
    roots: ["subscriptionDraftLineAdd", "subscriptionDraftLineUpdate"],
    note: "Rejects input.pricingPolicy (Pricing policies are not supported).",
    checks: [{ file: "src/admin-graphql/subscription-drafts.ts", includes: '"Pricing policies are not supported: a line bills the price it is given"' }],
  },
  {
    id: "subscription-billing-cycle-schedule-date", surface: "Admin GraphQL", source: "src/admin-graphql/subscription-billing.ts",
    roots: ["subscriptionBillingCycleScheduleEdit"],
    note: "Rejects input.billingDate (Editing one cycle's billing date is unsupported).",
    checks: [{ file: "src/admin-graphql/subscription-billing.ts", includes: '"Editing one cycle\'s billing date is unsupported"' }],
  },
  {
    id: "subscription-billing-attempt-policy", surface: "Admin GraphQL", source: "src/admin-graphql/subscription-billing.ts",
    roots: ["subscriptionBillingAttemptCreate"],
    note: "Rejects paymentProcessingPolicy: SKIP_PAYMENT_AND_CREATE_UNPAID_ORDER.",
    checks: [{ file: "src/admin-graphql/subscription-billing.ts", includes: 'input.paymentProcessingPolicy === "SKIP_PAYMENT_AND_CREATE_UNPAID_ORDER"' }],
  },
  {
    id: "discount-basic-options", surface: "Admin GraphQL", source: "src/admin-graphql/discount-metafields.ts",
    roots: ["discountCodeBasicCreate", "discountCodeBasicUpdate", "discountAutomaticBasicCreate", "discountAutomaticBasicUpdate"],
    note: "Rejects customerGets.value.discountAmount.appliesOnEachItem: true, non-ALL context, and unlisted discount input fields.",
    checks: [{ file: "src/admin-graphql/discount-metafields.ts", includes: '"Fixed amounts per item are unsupported"' }],
  },
  {
    id: "discount-bxgy-options", surface: "Admin GraphQL", source: "src/admin-graphql/offers.ts",
    roots: ["discountCodeBxgyCreate", "discountCodeBxgyUpdate", "discountAutomaticBxgyCreate", "discountAutomaticBxgyUpdate"],
    note: "Rejects fixed-amount BXGY effect.amount (percentage only) and unlisted customerGets fields.",
    checks: [{ file: "src/admin-graphql/offers.ts", includes: 'assertKnownKeys(get.value, ["discountOnQuantity"]' }],
  },
  {
    id: "draft-order-delivery-options-session", surface: "Admin GraphQL", source: "src/admin-graphql/draft-orders.ts",
    roots: ["draftOrderAvailableDeliveryOptions"],
    note: "Rejects sessionToken and cross-market shipping country mismatches.",
    checks: [{ file: "src/admin-graphql/draft-orders.ts", includes: '"Delivery session tokens are unavailable."' }],
  },
  {
    id: "draft-order-line-fields", surface: "Admin GraphQL", source: "src/admin-graphql/draft-orders.ts",
    roots: ["draftOrderCreate", "draftOrderUpdate", "draftOrderCalculate", "draftOrderInvoicePreview"],
    note: "Rejects unlisted lineItems fields outside variantId, quantity, customAttributes, and priceOverride.",
    checks: [{ file: "src/admin-graphql/draft-orders.ts", includes: 'assertKnownKeys(line, ["variantId", "quantity", "customAttributes", "priceOverride"]' }],
  },
  {
    id: "abandoned-checkouts-saved-search", surface: "Admin GraphQL", source: "src/admin-graphql/abandoned-checkouts.ts",
    roots: ["abandonedCheckouts", "abandonedCheckoutsCount"],
    note: "Rejects savedSearchId (Saved searches are unavailable for abandoned checkouts).",
    checks: [{ file: "src/admin-graphql/abandoned-checkouts.ts", includes: '"Saved searches are unavailable for abandoned checkouts."' }],
  },
  {
    id: "discount-nodes-saved-search", surface: "Admin GraphQL", source: "src/admin-graphql/automatic-discounts.ts",
    roots: ["discountNodes", "discountNodesCount"],
    note: "Rejects savedSearchId (Saved discount searches are unsupported).",
    checks: [{ file: "src/admin-graphql/automatic-discounts.ts", includes: '"Saved discount searches are unsupported."' }],
  },
  {
    id: "draft-orders-saved-search", surface: "Admin GraphQL", source: "src/admin-graphql/draft-orders.ts",
    roots: ["draftOrders", "draftOrdersCount"],
    note: "Rejects savedSearchId (Saved searches are unavailable for draft orders).",
    checks: [{ file: "src/admin-graphql/draft-orders.ts", includes: '"Saved searches are unavailable for draft orders."' }],
  },
  {
    id: "gift-cards-saved-search", surface: "Admin GraphQL", source: "src/admin-graphql/gift-cards.ts",
    roots: ["giftCards", "giftCardsCount"],
    note: "Rejects savedSearchId (Saved searches are unavailable for gift cards).",
    checks: [{ file: "src/admin-graphql/gift-cards.ts", includes: '"Saved searches are unavailable for gift cards."' }],
  },
  {
    id: "inventory-transfers-saved-search", surface: "Admin GraphQL", source: "src/admin-graphql/inventory-transfers.ts",
    roots: ["inventoryTransfers"],
    note: "Rejects savedSearchId and sortKey: SOURCE_NAME.",
    checks: [
      { file: "src/admin-graphql/inventory-transfers.ts", includes: '"Saved searches are unavailable for transfers."' },
      { file: "src/admin-graphql/inventory-transfers.ts", includes: '"Transfer sources are unavailable."' },
    ],
  },
  {
    id: "pages-saved-search", surface: "Admin GraphQL", source: "src/admin-graphql/editorial.ts",
    roots: ["pages"],
    note: "Rejects savedSearchId (Saved searches are unavailable for pages).",
    checks: [{ file: "src/admin-graphql/editorial.ts", includes: '"Saved searches are unavailable for pages."' }],
  },
  {
    id: "url-redirects-saved-search", surface: "Admin GraphQL", source: "src/admin-graphql/navigation.ts",
    roots: ["urlRedirects", "urlRedirectsCount"],
    note: "Rejects savedSearchId; urlRedirects also rejects sortKey: RELEVANCE.",
    checks: [
      { file: "src/admin-graphql/navigation.ts", includes: '"Saved redirect searches are unavailable."' },
      { file: "src/admin-graphql/navigation.ts", includes: '"Redirect relevance sorting is unavailable."' },
    ],
  },
  {
    id: "counts-saved-search", surface: "Admin GraphQL", source: "src/admin-graphql/connections.ts",
    roots: ["productsCount", "ordersCount", "customersCount"],
    note: "Rejects savedSearchId (Saved searches are unavailable for counts).",
    checks: [{ file: "src/admin-graphql/connections.ts", includes: '"Saved searches are unavailable for counts."' }],
  },
  {
    id: "cart-create-options", surface: "Storefront", source: "src/cart/cart.ts",
    roots: ["cartCreate"],
    note: "Rejects input.sourceName, buyerIdentity.companyLocationId/preferences, delivery.addresses[] with selected: false, oneTimeUse: true, or copyFromCustomerAddressId, and nested lines[].parent.",
    checks: [
      { file: "src/cart/cart.ts", includes: '"This cart field is unavailable for guest carts."' },
      { file: "src/cart/cart.ts", includes: '"This buyer identity field is unavailable for guest carts."' },
      { file: "src/cart/cart.ts", includes: '"Nested cart lines are unavailable."' },
    ],
  },
  {
    id: "cart-lines-options", surface: "Storefront", source: "src/cart/cart.ts",
    roots: ["cartLinesAdd", "cartLinesUpdate"],
    note: "Rejects nested lines[].parent; cartLinesUpdate also rejects lines[].viewKey.",
    checks: [
      { file: "src/cart/cart.ts", includes: '"Nested cart lines are unavailable."' },
      { file: "src/cart/cart.ts", includes: '"Cart line view keys are unavailable."' },
    ],
  },
  {
    id: "cart-lines-remove-view-keys", surface: "Storefront", source: "src/cart/cart.ts",
    roots: ["cartLinesRemove"],
    note: "Rejects viewKeys (Cart line view keys are unavailable).",
    checks: [{ file: "src/cart/cart.ts", includes: 'if (change.viewKeys?.length) return userError(["viewKeys"], "Cart line view keys are unavailable.")' }],
  },
  {
    id: "cart-buyer-identity-options", surface: "Storefront", source: "src/cart/cart.ts",
    roots: ["cartBuyerIdentityUpdate"],
    note: "Rejects buyerIdentity.companyLocationId and buyerIdentity.preferences for guest carts.",
    checks: [{ file: "src/cart/cart.ts", includes: '"This buyer identity field is unavailable for guest carts."' }],
  },
  {
    id: "cart-delivery-addresses-options", surface: "Storefront", source: "src/cart/cart.ts",
    roots: ["cartDeliveryAddressesAdd", "cartDeliveryAddressesReplace", "cartDeliveryAddressesUpdate"],
    note: "Rejects selected: false, oneTimeUse: true, and address.copyFromCustomerAddressId.",
    checks: [
      { file: "src/cart/cart.ts", includes: '"One-time delivery addresses are unavailable."' },
      { file: "src/cart/cart.ts", includes: 'entry.address?.copyFromCustomerAddressId != null' },
    ],
  },
];

const ALL_RESTRICTIONS: Fence[] = [...FENCES, ...ARGUMENT_REFUSALS];

const RESOLVER_SCAN_DIRS = ["src/admin-graphql", "src/cart", "src/customer"] as const;
const EXPLICIT_REFUSAL_SIGNAL =
  /\b(?:PRODUCT_CREATE_UNSUPPORTED|PRODUCT_UPDATE_UNSUPPORTED|UNSUPPORTED_VARIANT_BULK_FIELDS|UNSUPPORTED_DRAFT_FIELDS|FEATURE_NOT_ENABLED)\b|assertKnownKeys\(|["'`](?:[^"'`\\]*(?:is unsupported|are unsupported|is not supported|are not supported|does not support|is unavailable|are unavailable)[^"'`\\]*)["'`]/i;

const NON_ROOT_SCANNER_ALLOWLIST: Record<string, string> = {
  "src/admin-graphql/delivery-profiles.ts": "sort key validation on delivery profile methods",
  "src/admin-graphql/metafield-definitions.ts": "enum/app-access checks for metafield owner types",
  "src/admin-graphql/order-payments.ts": "runtime settlement state availability checks",
  "src/admin-graphql/redeem-codes.ts": "nested DiscountCode.codes field filter/savedSearchId validation",
  "src/admin-graphql/remove.ts": "shared return-remove allowed error code list",
  "src/admin-graphql/saved-searches.ts": "saved search resource type validation",
  "src/admin-graphql/schema.ts": "@idempotent directive validation",
  "src/admin-graphql/segments.ts": "segment query expression syntax and statistic validation",
  "src/admin-graphql/translations.ts": "translatable resource type lookup",
  "src/cart/resolvers.ts": "runtime cart ownership lookup",
  "src/customer/account-portal.ts": "HTML sign-in portal 503 messages",
  "src/customer/graphql.ts": "HTTP transport @defer/@stream rejection",
  "src/customer/invite.ts": "REST admin action (cm.customer.send_invite), not a GraphQL root field",
  "src/customer/oauth.ts": "OAuth HTML/HTTP error responses",
  "src/customer/segments-routes.ts": "REST admin customer-segments routes, not a GraphQL root field",
};

function scanResolverArgumentRefusals() {
  const coveredFiles = new Set(ALL_RESTRICTIONS.flatMap((r) => [r.source, ...r.checks.map((c) => c.file)]));
  const matchedFiles = new Set<string>();
  const uncovered: string[] = [];
  for (const dir of RESOLVER_SCAN_DIRS) {
    for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
      const rel = `${dir}/${entry.name}`;
      if (!EXPLICIT_REFUSAL_SIGNAL.test(read(rel))) continue;
      matchedFiles.add(rel);
      if (!coveredFiles.has(rel) && !(rel in NON_ROOT_SCANNER_ALLOWLIST)) uncovered.push(rel);
    }
  }
  if (uncovered.length) {
    throw new Error(`Resolver file(s) contain explicit argument/input refusals not classified in ARGUMENT_REFUSALS or NON_ROOT_SCANNER_ALLOWLIST: ${uncovered.join(", ")}`);
  }
  const staleAllowlist = Object.keys(NON_ROOT_SCANNER_ALLOWLIST).filter((file) => !matchedFiles.has(file));
  if (staleAllowlist.length) {
    throw new Error(`Stale NON_ROOT_SCANNER_ALLOWLIST entries with no refusal signal: ${staleAllowlist.join(", ")}`);
  }
}

type Limit = { name: string; behavior: string; roots: string; source: string; checks: Check[] };

async function operationalLimits(): Promise<Limit[]> {
  const { FENCE_MESSAGES, fenceRule } = await import("../src/orders/fence.ts");
  const facts = { edited: false, exchanged: false, stripeSales: 1, liveItemRefund: false, liveReturn: false };
  const expect = (label: string, actual: string | null, wanted: string | null) => {
    if (actual !== wanted) throw new Error(`Fence behavior changed for ${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(wanted)}`);
  };
  expect("exchange", fenceRule("exchange", facts), FENCE_MESSAGES.exchangeFenced);
  expect("edited refund_items", fenceRule("refund_items", { ...facts, edited: true }), FENCE_MESSAGES.unitsFenced);
  expect("edited return", fenceRule("return", { ...facts, edited: true }), FENCE_MESSAGES.unitsFenced);
  expect("exchanged refund_items", fenceRule("refund_items", { ...facts, exchanged: true }), FENCE_MESSAGES.unitsFenced);
  expect("two sales refund_items", fenceRule("refund_items", { ...facts, stripeSales: 2 }), FENCE_MESSAGES.unitsFenced);
  expect("two sales return", fenceRule("return", { ...facts, stripeSales: 2 }), FENCE_MESSAGES.unitsFenced);
  expect("one sale refund_items", fenceRule("refund_items", facts), null);
  expect("live return edit", fenceRule("edit", { ...facts, liveReturn: true }), FENCE_MESSAGES.editFenced);
  expect("live item refund edit", fenceRule("edit", { ...facts, liveItemRefund: true }), FENCE_MESSAGES.editFenced);
  const fenceChecks = [{ file: "src/orders/fence.ts", includes: "export function fenceRule" }];
  return [
    {
      name: "Exchanges refused",
      behavior: `Every exchange is refused with "${FENCE_MESSAGES.exchangeFenced}" (HTTP 409 in the engine, a user error in GraphQL).`,
      roots: "returnCreate, returnRequest, returnApproveRequest, orderRequestReturn, returnProcess (exchangeLineItems)",
      source: "src/orders/fence.ts, src/returns/store.ts, src/returns/exchange.ts",
      checks: [...fenceChecks, { file: "src/returns/exchange.ts", includes: 'fenceRefusal(db, d.order, "exchange")' }],
    },
    {
      name: "Item refunds and returns refused after an edit",
      behavior: `An order with a committed edit refuses a refund by item and a return with "${FENCE_MESSAGES.unitsFenced}" A refund by amount stays available.`,
      roots: "refundCreate, returnCreate, returnRequest, removeFromReturn, returnProcess, orderRequestReturn",
      source: "src/orders/fence.ts, src/orders/refund.ts, src/returns/store.ts, src/returns/process.ts, src/returns/remove.ts",
      checks: [...fenceChecks, { file: "src/orders/refund.ts", includes: 'fenceRefusal(db, order, "refund_items")' }],
    },
    {
      name: "Multi-payment return limit",
      behavior: "An order paid by more than one Stripe sale refuses a refund by item and a return, with the same message as an edited order. A refund by amount stays available.",
      roots: "refundCreate, returnCreate, returnRequest, returnProcess, orderRequestReturn",
      source: "src/orders/fence.ts",
      checks: [...fenceChecks, { file: "src/orders/fence.ts", includes: "f.stripeSales > 1" }],
    },
    {
      name: "Edits refused while an item refund or return is open",
      behavior: `"${FENCE_MESSAGES.editFenced}" A DDP order also refuses line and shipping edits.`,
      roots: "orderEditBegin, orderEditCommit",
      source: "src/orders/fence.ts, src/orders/edit-session.ts, src/orders/edit.ts",
      checks: [...fenceChecks, { file: "src/orders/edit.ts", includes: 'fenceRefusal(tx, order, "edit")' }],
    },
    {
      name: "returnProcess exchange and shipping-refund limits",
      behavior: "exchangeLineItems, refundDuties, refundShipping and tipLineId are refused with FEATURE_NOT_ENABLED. financialTransfer.issueRefund refuses allowOverRefunding and refundMethods, and the whole transfer when governance runs in base mode. App tokens need write_orders to refund.",
      roots: "returnProcess",
      source: "src/admin-graphql/return-process.ts",
      checks: [
        { file: "src/admin-graphql/return-process.ts", includes: "FEATURE_NOT_ENABLED" },
        { file: "src/admin-graphql/return-process.ts", includes: 'unsupported(refundPath + ".allowOverRefunding")' },
        { file: "src/admin-graphql/return-process.ts", includes: 'unsupported(refundPath + ".refundMethods")' },
        { file: "src/admin-graphql/return-process.ts", includes: '["write_orders"]' },
      ],
    },
    {
      name: "Paid Storefront cart completion goes through checkout",
      behavior: "cartSubmitForCompletion places an order only for a cart with nothing to pay (zero total, no shipping, no tax) and a confirmed payment version. Any other cart returns PAYMENTS_METHOD_REQUIRED or REDIRECT_TO_CHECKOUT_REQUIRED, and a failed submit returns the hosted checkout URL. Pay in Archway hosted checkout.",
      roots: "cartPrepareForCompletion, cartSubmitForCompletion, cartCompletionAttempt",
      source: "src/cart/completion.ts, src/checkout/start.ts",
      checks: [
        { file: "src/cart/completion.ts", includes: "Confirm payment for the current cart or continue in checkout." },
        { file: "src/cart/completion.ts", includes: "checkoutUrl: checkoutLink(base, token, key)" },
        { file: "src/checkout/start.ts", includes: 'throw new CheckoutRefused("payments_unavailable", "Continue in checkout.")' },
      ],
    },
    {
      name: "Customer passwords do not migrate",
      behavior: "Shopify password hashes are not imported. The importer report tells the merchant to invite customers to sign in with one-time codes. Storefront password sign-in roots are refused.",
      roots: "customerAccessTokenCreate, customerRecover, customerReset, customerActivate",
      source: "src/importer/run.ts, docs/shopify-import.md",
      checks: [
        { file: "src/importer/run.ts", includes: "Shopify passwords do not transfer." },
        { file: "docs/shopify-import.md", includes: "Passwords cannot transfer." },
      ],
    },
    {
      name: "Subscription payment token migration limits",
      behavior: "Card numbers are never copied. The import records Stripe customer and payment method ids from a vault mapping, never calls Stripe, and rejects a file containing a possible card number. Only active or paused contracts can be linked, and existing cards are never overwritten. Otherwise run subscriptions on Shopify until they end.",
      roots: "none (importer scripts/import-payment-tokens.ts)",
      source: "src/importer/payment-tokens.ts, src/importer/run.ts, docs/payment-token-import.md, docs/shopify-import.md",
      checks: [
        { file: "src/importer/payment-tokens.ts", includes: "Possible PAN" },
        { file: "src/importer/payment-tokens.ts", includes: "inactiveContract" },
        { file: "src/importer/run.ts", includes: "Never copy card numbers." },
        { file: "docs/payment-token-import.md", includes: "It never calls Stripe" },
        { file: "docs/payment-token-import.md", includes: "existing cards are never overwritten" },
        { file: "docs/shopify-import.md", includes: "run existing subscriptions on Shopify until they end" },
      ],
    },
  ];
}

function verify(checks: Check[]) {
  for (const { file, includes } of checks) {
    if (!read(file).includes(includes)) throw new Error(`Documented fence not found in ${file}: ${includes}`);
  }
}

async function unsupportedCode(schema: GraphQLSchema, kind: "Query" | "Mutation", name: string): Promise<boolean> {
  const root = kind === "Query" ? schema.getQueryType() : schema.getMutationType();
  const resolve = root?.getFields()[name]?.resolve;
  if (!resolve) return false;
  try {
    await resolve(undefined, {}, undefined, {} as never);
  } catch (error) {
    return (error as { extensions?: { code?: string } }).extensions?.code === "UNSUPPORTED_OPERATION";
  }
  return false;
}

type Loaded = { resolvers: { query: Set<string>; mutation: Set<string> }; refusal: (kind: "Query" | "Mutation", name: string) => Promise<boolean> | boolean };

async function loadSurface(name: SurfaceName): Promise<Loaded> {
  const keys = (map: Record<string, unknown> | undefined) => new Set(Object.keys(map ?? {}));
  if (name === "Storefront") {
    const { buildSchema, storefrontResolvers } = await import("../src/schema.ts");
    const map = storefrontResolvers() as Resolvers;
    const schema = await buildSchema();
    return {
      resolvers: { query: keys(map[schema.getQueryType()!.name]), mutation: keys(map[schema.getMutationType()!.name]) },
      refusal: (kind, field) => unsupportedCode(schema, kind, field),
    };
  }
  if (name === "Customer Account") {
    const { customerAccountResolvers, customerAccountSchema } = await import("../src/customer/graphql.ts");
    const map = customerAccountResolvers as Resolvers;
    const schema = await customerAccountSchema();
    return {
      resolvers: { query: keys(map[schema.getQueryType()!.name]), mutation: keys(map[schema.getMutationType()!.name]) },
      refusal: (kind, field) => unsupportedCode(schema, kind, field),
    };
  }
  const { adminQueryResolvers, adminMutationResolvers } = await import("../src/admin-graphql/schema.ts");
  return {
    resolvers: { query: keys(adminQueryResolvers), mutation: keys(adminMutationResolvers) },
    refusal: () => false,
  };
}

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
const table = (head: string[], rows: string[][]) =>
  [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)].join("\n");
const code = (text: string) => "`" + text + "`";

async function classify(): Promise<{ fields: RootField[]; sdlCounts: Record<SurfaceName, number> }> {
  scanResolverArgumentRefusals();
  const fields: RootField[] = [];
  const sdlCounts = {} as Record<SurfaceName, number>;
  for (const { name, sdl } of SURFACES) {
    const sdlFields = sdlRootFields(sdl);
    const loaded = await loadSurface(name);
    const restrictions = ALL_RESTRICTIONS.filter((f) => f.surface === name);
    for (const restriction of restrictions) verify(restriction.checks);
    const restrictionsOf = (field: string) => restrictions.filter((f) => f.roots.includes(field));
    sdlCounts[name] = sdlFields.query.length + sdlFields.mutation.length;
    for (const kind of ["Query", "Mutation"] as const) {
      const names = kind === "Query" ? sdlFields.query : sdlFields.mutation;
      const wired = kind === "Query" ? loaded.resolvers.query : loaded.resolvers.mutation;
      for (const field of [...names].sort()) {
        const isWired = wired.has(field);
        const refused = isWired ? false : await loaded.refusal(kind, field);
        const matched = restrictionsOf(field);
        let category: Category;
        let detail: string;
        if (isWired) {
          category = matched.length ? "conditionally_supported" : "implemented";
          detail = matched.length ? matched.map((r) => `${r.note} (${r.source})`).join(" ") : "resolver";
        } else if (refused) {
          if (matched.length) throw new Error(`${name} ${kind}.${field} is restricted in ${matched[0].id} but has no resolver`);
          category = "explicitly_refused";
          detail = "UNSUPPORTED_OPERATION (src/http/unsupported-roots.ts)";
        } else {
          if (matched.length) throw new Error(`${name} ${kind}.${field} is restricted in ${matched[0].id} but has no resolver`);
          category = "schema_only";
          detail = "no resolver and no refusal; the default field resolver answers null";
        }
        fields.push({ surface: name, kind, name: field, category, detail });
      }
    }
    for (const restriction of restrictions) {
      for (const root of restriction.roots) {
        if (!fields.some((f) => f.surface === name && f.name === root)) throw new Error(`Restriction ${restriction.id} names ${root}, which is not a root field of ${name}`);
      }
    }
  }
  return { fields, sdlCounts };
}

async function apiVersions() {
  const { API_VERSION, SUPPORTED_API_VERSIONS, unsupportedVersion } = await import("../src/http/api-version.ts");
  const rows = [...SUPPORTED_API_VERSIONS].sort().map((version) => {
    const headers: Record<string, string> = {};
    const context = { req: { param: () => version }, header: (k: string, v: string) => void (headers[k] = v), json: () => new Response(null, { status: 404 }) };
    const refused = unsupportedVersion(context as never);
    if (refused || headers["X-Shopify-API-Version"] !== API_VERSION) {
      throw new Error(`API version ${version} does not alias to ${API_VERSION}`);
    }
    return [code(version), code(API_VERSION), code(`X-Shopify-API-Version: ${headers["X-Shopify-API-Version"]}`)];
  });
  const other = { req: { param: () => "2025-01" }, header: () => undefined, json: (_: unknown, status: number) => new Response(null, { status }) };
  const refused = unsupportedVersion(other as never) as Response | undefined;
  if (refused?.status !== 404) throw new Error("An unlisted API version must be refused with 404");
  return { rows, canonical: API_VERSION };
}

async function webhookTopics() {
  const { parityTable, COMPLIANCE_TOPICS } = await import("../src/events/shopify/topics.ts");
  const { ARCHWAY_V1_TOPICS } = await import("../src/events/archway-v1.ts");
  const parity = parityTable();
  const emitted = parity.filter((p) => p.support === "emitted").length;
  const rows = parity.map((p) => [code(p.enum), code(p.topic), p.support, p.support === "emitted" ? `via ${code(p.via!)}` : p.reason ?? ""]);
  return { rows, total: parity.length, emitted, compliance: [...COMPLIANCE_TOPICS], archwayV1: [...ARCHWAY_V1_TOPICS] };
}

export async function buildCompatibilityMatrix(): Promise<Matrix> {
  const { fields, sdlCounts } = await classify();
  const counts = {} as Record<SurfaceName, Record<Category, number>>;
  for (const { name } of SURFACES) {
    counts[name] = { implemented: 0, conditionally_supported: 0, explicitly_refused: 0, schema_only: 0 };
    for (const f of fields) if (f.surface === name) counts[name][f.category]++;
  }
  const limits = await operationalLimits();
  for (const limit of limits) verify(limit.checks);
  const versions = await apiVersions();
  const topics = await webhookTopics();

  const total = (pick: (c: Record<Category, number>) => number) => SURFACES.reduce((sum, s) => sum + pick(counts[s.name]), 0);
  const summary = table(
    ["API", ...CATEGORIES.map(code), "total"],
    [
      ...SURFACES.map((s) => [s.name, ...CATEGORIES.map((c) => String(counts[s.name][c])), String(sdlCounts[s.name])]),
      ["**All APIs**", ...CATEGORIES.map((c) => String(total((x) => x[c]))), String(SURFACES.reduce((n, s) => n + sdlCounts[s.name], 0))],
    ],
  );

  const sections: string[] = [
    "# Compatibility matrix",
    `Generated by ${code(GENERATOR)}. Do not edit by hand. Run ${code("node scripts/generate-compatibility-matrix.ts")} to rewrite it and ${code("node scripts/generate-compatibility-matrix.ts --check")} to verify it is current.`,
    "Each Query and Mutation root field of the committed SDL contracts is classified from the running engine. The executable schema is built and its resolver wiring is read, not scraped from source text.",
    table(["Category", "Meaning"], [
      [code("implemented"), "Wired to a resolver with no documented runtime fence or argument-level refusal."],
      [code("conditionally_supported"), "Wired to a resolver that is bounded by a documented runtime fence or explicit argument/input-field refusal (see Workflow and operational parity limits and per-field Detail)."],
      [code("explicitly_refused"), `In the SDL for compatibility. Every call answers ${code("UNSUPPORTED_OPERATION")} from ${code("rejectUnsupportedRoots")}.`],
      [code("schema_only"), "In the SDL with neither a resolver nor a refusal. The default field resolver answers null, or an error for a non-null field."],
    ]),
    "## Summary",
    summary,
  ];
  const schemaOnly = fields.filter((f) => f.category === "schema_only");
  if (schemaOnly.length) {
    const admin = schemaOnly.filter((f) => f.surface === "Admin GraphQL").length;
    sections.push(`${schemaOnly.length} root fields are ${code("schema_only")}${admin === schemaOnly.length ? `, all on Admin GraphQL, whose executable schema does not call ${code("rejectUnsupportedRoots")} (${code("src/admin-graphql/schema.ts")})` : ""}. They are listed in the per-surface tables below and are not hidden.`);
  }
  sections.push(
    "## API version aliasing",
    `Every supported version is served with ${code(versions.canonical)} behavior. Storefront, Admin GraphQL, Admin REST and Customer Account routes share the check in ${code("src/http/api-version.ts")}. Any other version is refused with HTTP 404 and ${code("UNSUPPORTED_API_VERSION")}.`,
    table(["Requested version", "Canonical version served", "Response header"], versions.rows),
    "## Workflow and operational parity limits",
    table(["Limit", "Runtime behavior", "Root fields affected", "Source"],
      limits.map((l) => [l.name, l.behavior, l.roots, l.source.split(", ").map(code).join(", ")])),
  );
  for (const { name } of SURFACES) {
    const own = fields.filter((f) => f.surface === name);
    sections.push(
      `## ${name} root fields`,
      `${own.length} root fields: ${CATEGORIES.map((c) => `${counts[name][c]} ${code(c)}`).join(", ")}.`,
      table(["Field", "Root", "Category", "Detail"], own.map((f) => [code(f.name), f.kind, code(f.category), f.detail])),
    );
  }
  sections.push(
    "## Webhook topics",
    `The canonical registry is ${code("SHOPIFY_ENUM")} in ${code("src/events/shopify/topics.ts")}, classified by ${code("parityTable()")}: ${topics.total} topics, ${topics.emitted} emitted, ${topics.total - topics.emitted} unsupported.`,
    `Compliance topics handled separately: ${topics.compliance.map(code).join(", ")}. Topics available in the ${code("archway_v1")} payload format: ${topics.archwayV1.map(code).join(", ")}.`,
    table(["Enum value", "Topic", "Support", "Carried by or reason"], topics.rows),
  );
  return { markdown: sections.join("\n\n") + "\n", fields, sdlCounts, counts };
}

function firstDifference(expected: string, actual: string): string {
  const a = expected.split("\n");
  const b = actual.split("\n");
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) return `line ${i + 1}: committed ${JSON.stringify(a[i] ?? "<end of file>")} but generated ${JSON.stringify(b[i] ?? "<end of file>")}`;
  }
  return "no difference";
}

async function main() {
  const check = process.argv.includes("--check");
  const { markdown } = await buildCompatibilityMatrix();
  const path = join(ROOT, DOC_PATH);
  if (!check) {
    writeFileSync(path, markdown);
    console.log(`wrote ${DOC_PATH}`);
    return 0;
  }
  let committed = "";
  try {
    committed = readFileSync(path, "utf8");
  } catch {
    committed = "";
  }
  if (committed === markdown) {
    console.log(`${DOC_PATH} is current`);
    return 0;
  }
  console.error(`${DOC_PATH} is stale. Run: node scripts/generate-compatibility-matrix.ts\nFirst difference at ${firstDifference(committed, markdown)}`);
  return 1;
}

if (import.meta.main) {
  process.exit(await main().catch((error) => {
    console.error(error);
    return 2;
  }));
}
