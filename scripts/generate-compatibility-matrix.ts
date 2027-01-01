import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseTypeScript } from "@babel/parser";
import { GraphQLError, isEnumType, isListType, isNonNullType, isScalarType, Kind, parse } from "graphql";
import type { DefinitionNode, GraphQLArgument, GraphQLField, GraphQLInputType, GraphQLSchema, ObjectTypeDefinitionNode } from "graphql";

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
    id: "fulfillment-create-options", surface: "Admin GraphQL", source: "src/admin-graphql/mutations.ts",
    roots: ["fulfillmentCreate"],
    note: "Rejects fulfillment.originAddress and more than one tracking number or URL in fulfillment.trackingInfo.numbers/urls.",
    checks: [
      { file: "src/admin-graphql/mutations.ts", includes: '"fulfillmentCreate does not support originAddress"' },
      { file: "src/admin-graphql/mutations.ts", includes: '"Only one tracking number is supported per fulfillment"' },
    ],
  },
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
    note: "Rejects fixed-amount BXGY effect.amount (percentage only), non-ALL context, and unlisted customerGets fields.",
    checks: [{ file: "src/admin-graphql/offers.ts", includes: 'assertKnownKeys(get.value, ["discountOnQuantity"]' }],
  },
  {
    id: "discount-free-shipping-options", surface: "Admin GraphQL", source: "src/admin-graphql/discount-metafields.ts",
    roots: ["discountCodeFreeShippingCreate", "discountCodeFreeShippingUpdate", "discountAutomaticFreeShippingCreate", "discountAutomaticFreeShippingUpdate"],
    note: "Rejects non-ALL context and unlisted context or combinesWith input fields.",
    checks: [
      { file: "src/admin-graphql/discount-metafields.ts", includes: 'unsupportedFields(context, ["all"], [...path, "context"])' },
      { file: "src/admin-graphql/offers.ts", includes: "discountTerms(ctx, input, method" },
    ],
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
    note: "Rejects savedSearchId (Saved searches are unavailable for this resource).",
    checks: [
      { file: "src/admin-graphql/abandoned-checkouts.ts", includes: '"Saved searches are unavailable for abandoned checkouts."' },
      { file: "src/admin-graphql/saved-searches.ts", includes: '"Saved searches are unavailable for this resource."' },
    ],
  },
  {
    id: "discount-nodes-sort-key", surface: "Admin GraphQL", source: "src/admin-graphql/automatic-discounts.ts",
    roots: ["discountNodes"],
    note: "Rejects sortKey: RELEVANCE (Unsupported discount sort key).",
    checks: [
      { file: "src/admin-graphql/automatic-discounts.ts", includes: 'unsupported("Unsupported discount sort key.")' },
    ],
  },
  {
    id: "draft-orders-sort-key", surface: "Admin GraphQL", source: "src/admin-graphql/draft-orders.ts",
    roots: ["draftOrders"],
    note: "Rejects sortKey: RELEVANCE (and CUSTOMER_NAME without PII access).",
    checks: [
      { file: "src/admin-graphql/draft-orders.ts", includes: 'unsupported(`Unavailable draft order sort key: ${args.sortKey}.`)' },
    ],
  },
  {
    id: "gift-cards-saved-search", surface: "Admin GraphQL", source: "src/admin-graphql/gift-cards.ts",
    roots: ["giftCards", "giftCardsCount"],
    note: "Rejects savedSearchId (Saved searches are unavailable for this resource).",
    checks: [
      { file: "src/admin-graphql/gift-cards.ts", includes: '"Saved searches are unavailable for gift cards."' },
    ],
  },
  {
    id: "gift-cards-sort-key", surface: "Admin GraphQL", source: "src/admin-graphql/gift-cards.ts",
    roots: ["giftCards"],
    note: "Rejects sortKey values outside ID, BALANCE, INITIAL_VALUE, CREATED_AT, UPDATED_AT, DISABLED_AT, and EXPIRES_ON (e.g. AMOUNT_SPENT, CODE, CUSTOMER_NAME).",
    checks: [
      { file: "src/admin-graphql/gift-cards.ts", includes: 'unsupported(`Unsupported gift card sort key: ${args.sortKey}.`)' },
    ],
  },
  {
    id: "inventory-transfers-sort-key", surface: "Admin GraphQL", source: "src/admin-graphql/inventory-transfers.ts",
    roots: ["inventoryTransfers"],
    note: "Rejects sortKey: SOURCE_NAME (Transfer sources are unavailable).",
    checks: [
      { file: "src/admin-graphql/inventory-transfers.ts", includes: '"Transfer sources are unavailable."' },
    ],
  },
  {
    id: "inventory-shipment-mark-in-transit-date", surface: "Admin GraphQL", source: "src/admin-graphql/inventory-transfers.ts",
    roots: ["inventoryShipmentMarkInTransit"],
    note: "Rejects dateShipped (Shipment times are recorded on dispatch).",
    checks: [{ file: "src/admin-graphql/inventory-transfers.ts", includes: '"Shipment times are recorded on dispatch"' }],
  },
  {
    id: "url-redirects-sort-key", surface: "Admin GraphQL", source: "src/admin-graphql/navigation.ts",
    roots: ["urlRedirects"],
    note: "Rejects sortKey: RELEVANCE (Redirect relevance sorting is unavailable).",
    checks: [
      { file: "src/admin-graphql/navigation.ts", includes: '"Redirect relevance sorting is unavailable."' },
    ],
  },
  {
    id: "product-variants-sort-and-timestamps", surface: "Admin GraphQL", source: "src/admin-graphql/connections.ts",
    roots: ["productVariants"],
    note: "Rejects sortKey values outside ID, FULL_TITLE, INVENTORY_POLICY, INVENTORY_QUANTITY, NAME, POSITION, SKU, and TITLE (e.g. CREATED_AT, INVENTORY_LEVELS_AVAILABLE, INVENTORY_MANAGEMENT, POPULAR, RELEVANCE) and query filters created_at/updated_at.",
    checks: [
      { file: "src/admin-graphql/connections.ts", includes: 'unsupported(`Unsupported variant sort key: ${args.sortKey}.`)' },
      { file: "src/admin-graphql/connections.ts", includes: 'unsupported("Variant timestamps are unavailable.")' },
      { file: "src/admin-graphql/queries.ts", includes: "variantPage(ctx, args)" },
    ],
  },
  {
    id: "product-variants-count-timestamps", surface: "Admin GraphQL", source: "src/admin-graphql/connections.ts",
    roots: ["productVariantsCount"],
    note: "Rejects query filters created_at and updated_at (Variant timestamps are unavailable).",
    checks: [
      { file: "src/admin-graphql/connections.ts", includes: 'unsupported("Variant timestamps are unavailable.")' },
      { file: "src/admin-graphql/queries.ts", includes: 'resourceCount(ctx, "variants", args)' },
    ],
  },
  {
    id: "translatable-resources-types", surface: "Admin GraphQL", source: "src/admin-graphql/translations.ts",
    roots: ["translatableResources"],
    note: "Rejects resourceType values outside PRODUCT, COLLECTION, PAGE, ARTICLE, SHOP_POLICY, and MENU (e.g. BLOG, METAOBJECT, SHOP, EMAIL_TEMPLATE).",
    checks: [
      { file: "src/admin-graphql/translations.ts", includes: 'throw new GraphQLError(`Translations for ${args.resourceType} are unavailable.`' },
    ],
  },
  {
    id: "metafield-definition-owner-types", surface: "Admin GraphQL", source: "src/admin-graphql/metafield-definitions.ts",
    roots: [
      "metafieldDefinition",
      "metafieldDefinitions",
      "metafieldDefinitionCreate",
      "metafieldDefinitionUpdate",
      "metafieldDefinitionPin",
      "metafieldDefinitionUnpin",
      "metafieldDefinitionDelete",
      "standardMetafieldDefinitionEnable",
    ],
    note: "Rejects ownerType values outside ARTICLE, BLOG, PAGE, PRODUCT, PRODUCTVARIANT, COLLECTION, CUSTOMER, ORDER, LOCATION, SHOP, and MARKET; metafieldDefinitions also rejects non-product or non-category constraintSubtype.",
    checks: [
      { file: "src/admin-graphql/metafield-definitions.ts", includes: '"Unsupported metafield owner type."' },
      { file: "src/admin-graphql/metafield-definitions.ts", includes: '"Only product category constraints are supported."' },
    ],
  },
  {
    id: "standard-metafield-templates-constraints", surface: "Admin GraphQL", source: "src/admin-graphql/metafield-definitions.ts",
    roots: ["standardMetafieldDefinitionTemplates"],
    note: "Rejects constraintSubtype keys other than category (Only product category constraints are supported).",
    checks: [{ file: "src/admin-graphql/metafield-definitions.ts", includes: '"Only product category constraints are supported."' }],
  },
  {
    id: "metafields-delete-owners", surface: "Admin GraphQL", source: "src/admin-graphql/metafield-definitions.ts",
    roots: ["metafieldsDelete"],
    note: "Rejects ORDER and unsupported metafield owner GIDs.",
    checks: [{ file: "src/admin-graphql/metafield-definitions.ts", includes: '"Unsupported metafield owner"' }],
  },
  {
    id: "saved-search-create-resources", surface: "Admin GraphQL", source: "src/admin-graphql/saved-searches.ts",
    roots: ["savedSearchCreate"],
    note: "Rejects input.resourceType values CUSTOMER and BALANCE_TRANSACTION (Unsupported search resource).",
    checks: [{ file: "src/admin-graphql/saved-searches.ts", includes: '"Unsupported search resource."' }],
  },
  {
    id: "customer-segment-members-options", surface: "Admin GraphQL", source: "src/admin-graphql/segments.ts",
    roots: ["customerSegmentMembers"],
    note: "Rejects queryId (Asynchronous segment queries aren't supported) and sortKey values outside created_at, first_order_date, last_order_date, number_of_orders, and amount_spent.",
    checks: [
      { file: "src/admin-graphql/segments.ts", includes: '"Asynchronous segment queries aren\'t supported."' },
      { file: "src/admin-graphql/segments.ts", includes: '"Unsupported member sort key."' },
    ],
  },
  {
    id: "subscription-billing-cycle-bulk-charge-options", surface: "Admin GraphQL", source: "src/admin-graphql/bulk-cycles.ts",
    roots: ["subscriptionBillingCycleBulkCharge"],
    note: "Rejects inventoryPolicy: ALLOW_OVERSELLING and paymentProcessingPolicy: SKIP_PAYMENT_AND_CREATE_UNPAID_ORDER.",
    checks: [
      { file: "src/admin-graphql/bulk-cycles.ts", includes: 'args.inventoryPolicy === "ALLOW_OVERSELLING"' },
      { file: "src/admin-graphql/bulk-cycles.ts", includes: 'args.paymentProcessingPolicy === "SKIP_PAYMENT_AND_CREATE_UNPAID_ORDER"' },
    ],
  },
  {
    id: "tags-resource-types", surface: "Admin GraphQL", source: "src/admin-graphql/mutations.ts",
    roots: ["tagsAdd", "tagsRemove"],
    note: "Rejects resource IDs outside Order, Product, and Customer (Resource type is not supported for tags).",
    checks: [{ file: "src/admin-graphql/mutations.ts", includes: "is not supported for tags" }],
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
  /\b(?:PRODUCT_CREATE_UNSUPPORTED|PRODUCT_UPDATE_UNSUPPORTED|UNSUPPORTED_VARIANT_BULK_FIELDS|UNSUPPORTED_DRAFT_FIELDS|FEATURE_NOT_ENABLED)\b|assertKnownKeys\(|["'`](?:[^"'`\\]*(?:is unsupported|are unsupported|is not supported|are not supported|aren't supported|does not support|do not support|is unavailable|are unavailable|unsupported (?:variant|gift card|discount|draft order|search|metafield|member)|unavailable (?:draft order|variant|gift card|discount) sort key)[^"'`\\]*)["'`]/i;

const NON_ROOT_SCANNER_ALLOWLIST: Record<string, string> = {
  "src/admin-graphql/delivery-profiles.ts": "sort key validation on nested DeliveryLocationGroupZone.methodDefinitions",
  "src/admin-graphql/order-payments.ts": "runtime settlement state availability checks",
  "src/admin-graphql/purchase-orders.ts": "search query filter syntax validation on inventoryPurchaseOrders",
  "src/admin-graphql/redeem-codes.ts": "nested DiscountCode.codes field filter/savedSearchId validation",
  "src/admin-graphql/remove.ts": "shared return-remove allowed error code list",
  "src/admin-graphql/schema.ts": "@idempotent directive validation",
  "src/cart/resolvers.ts": "runtime cart ownership lookup",
  "src/customer/account-portal.ts": "HTML sign-in portal 503 messages",
  "src/customer/graphql.ts": "HTTP transport @defer/@stream rejection",
  "src/customer/invite.ts": "REST admin action (cm.customer.send_invite), not a GraphQL root field",
  "src/customer/oauth.ts": "OAuth HTML/HTTP error responses",
  "src/customer/segments-routes.ts": "REST admin customer-segments routes, not a GraphQL root field",
};

// Root fields whose helper call graph reaches a refusal helper ONLY via a shared mutation/count factory,
// search-query expression syntax, or runtime authorization settlement state rather than rejecting a typed SDL argument.
const ALLOWED_HELPER_REFUSAL_ROOTS: Record<string, string> = {
  "Admin GraphQL:articleDelete": "shares editorial.ts mutation() factory; delete only takes id",
  "Admin GraphQL:automaticDiscountSavedSearches": "saved search list filter syntax check only",
  "Admin GraphQL:blogCreate": "shares editorial.ts mutation() factory; inline blog check applies to Article only",
  "Admin GraphQL:blogDelete": "shares editorial.ts mutation() factory; delete only takes id",
  "Admin GraphQL:blogUpdate": "shares editorial.ts mutation() factory; inline blog check applies to Article only",
  "Admin GraphQL:blogsCount": "calls shared editorialCount countLimit (rejects negative limit only)",
  "Admin GraphQL:catalogsCount": "calls shared countResult (rejects negative limit only)",
  "Admin GraphQL:codeDiscountSavedSearches": "saved search list filter syntax check only",
  "Admin GraphQL:collectionSavedSearches": "saved search list filter syntax check only",
  "Admin GraphQL:collectionsCount": "calls shared countResult (rejects negative limit only)",
  "Admin GraphQL:customersCount": "calls resourceCount('customers'); no savedSearchId argument in SDL and rejects negative limit only",
  "Admin GraphQL:discountAutomaticActivate": "shares discount-metafields.ts factory; takes id only",
  "Admin GraphQL:discountAutomaticBulkDelete": "bulk selection passes expanded query to discountFilter; validates search filter syntax only",
  "Admin GraphQL:discountAutomaticDeactivate": "shares discount-metafields.ts factory; takes id only",
  "Admin GraphQL:discountAutomaticDelete": "shares discount-metafields.ts factory; takes id only",
  "Admin GraphQL:discountBulkTagsAdd": "bulk selection passes expanded query to discountFilter; validates search filter syntax only",
  "Admin GraphQL:discountBulkTagsRemove": "bulk selection passes expanded query to discountFilter; validates search filter syntax only",
  "Admin GraphQL:discountCodeActivate": "shares discount-metafields.ts factory; takes id only",
  "Admin GraphQL:discountCodeBulkActivate": "bulk selection passes expanded query to discountFilter; validates search filter syntax only",
  "Admin GraphQL:discountCodeBulkDeactivate": "bulk selection passes expanded query to discountFilter; validates search filter syntax only",
  "Admin GraphQL:discountCodeBulkDelete": "bulk selection passes expanded query to discountFilter; validates search filter syntax only",
  "Admin GraphQL:discountCodeDeactivate": "shares discount-metafields.ts factory; takes id only",
  "Admin GraphQL:discountCodeDelete": "shares discount-metafields.ts factory; takes id only",
  "Admin GraphQL:discountCodeRedeemCodeBulkDelete": "shares redeem-codes.ts; validates code selection",
  "Admin GraphQL:discountCodesCount": "validates search query filter names and negative limit only",
  "Admin GraphQL:discountNodesCount": "outer schema wrapper expands savedSearchId (PRICE_RULE) before calling discountFilter; inner savedSearchId guard is unreachable and filter checks search query syntax only",
  "Admin GraphQL:discountRedeemCodeSavedSearches": "saved search list filter syntax check only",
  "Admin GraphQL:draftOrderBulkAddTags": "bulk selection passes expanded query to draftFilter; validates search filter syntax only",
  "Admin GraphQL:draftOrderBulkDelete": "bulk selection passes expanded query to draftFilter; validates search filter syntax only",
  "Admin GraphQL:draftOrderBulkRemoveTags": "bulk selection passes expanded query to draftFilter; validates search filter syntax only",
  "Admin GraphQL:draftOrderCreateFromOrder": "shares draft-orders.ts factory; takes orderId only",
  "Admin GraphQL:draftOrderDelete": "shares draft-orders.ts factory; takes id only",
  "Admin GraphQL:draftOrderDuplicate": "shares draft-orders.ts factory; takes id only",
  "Admin GraphQL:draftOrderSavedSearches": "saved search list filter syntax check only",
  "Admin GraphQL:draftOrdersCount": "outer schema wrapper expands savedSearchId (DRAFT_ORDER) before calling draftFilter; inner savedSearchId guard is unreachable and filter checks search query syntax only",
  "Admin GraphQL:fileSavedSearches": "saved search list filter syntax check only",
  "Admin GraphQL:inventoryPurchaseOrders": "validates search query syntax filter names, not an SDL enum or input field",
  "Admin GraphQL:locationsCount": "calls shared countResult (rejects negative limit only)",
  "Admin GraphQL:marketsResolvedValues": "shares market-catalogs.ts; no unsupported argument refusal",
  "Admin GraphQL:orderCapture": "checks runtime payment authorization settlement state",
  "Admin GraphQL:orderMarkAsPaid": "shares recordManualPayment; OrderMarkAsPaidInput only accepts id",
  "Admin GraphQL:orderSavedSearches": "saved search list filter syntax check only",
  "Admin GraphQL:ordersCount": "outer schema wrapper expands savedSearchId (ORDER) before calling resourceCount('orders'); inner savedSearchId guard is unreachable",
  "Admin GraphQL:pageCreate": "shares editorial.ts mutation() factory; inline blog check applies to Article only",
  "Admin GraphQL:pageDelete": "shares editorial.ts mutation() factory; delete only takes id",
  "Admin GraphQL:pageUpdate": "shares editorial.ts mutation() factory; inline blog check applies to Article only",
  "Admin GraphQL:pages": "outer schema wrapper expands savedSearchId (PAGE) before calling editorialQueryResolvers.pages; inner savedSearchId guard is unreachable",
  "Admin GraphQL:pagesCount": "calls shared editorialCount countLimit (rejects negative limit only)",
  "Admin GraphQL:pendingOrdersCount": "calls resourceCount with fixed query and no savedSearchId argument",
  "Admin GraphQL:productSavedSearches": "saved search list filter syntax check only",
  "Admin GraphQL:productsCount": "outer schema wrapper expands savedSearchId (PRODUCT) before calling resourceCount('products'); inner savedSearchId guard is unreachable",
  "Admin GraphQL:publicationsCount": "calls countResult (rejects negative limit only; no savedSearchId argument)",
  "Admin GraphQL:publishedProductsCount": "calls resourceCount('products') (rejects negative limit only; no savedSearchId or variant timestamps)",
  "Admin GraphQL:returnCancel": "shares returns.ts factory; cancels unprocessed return",
  "Admin GraphQL:returnClose": "shares returns.ts factory; closes return",
  "Admin GraphQL:returnReopen": "shares returns.ts factory; reopens return",
  "Admin GraphQL:savedSearchDelete": "shares saved-searches.ts factory; validates stored resourceType",
  "Admin GraphQL:savedSearchUpdate": "shares saved-searches.ts factory; validates stored resourceType",
  "Admin GraphQL:segmentCreate": "validates Shopify segment DSL query syntax, not an unsupported SDL argument",
  "Admin GraphQL:segmentDelete": "shares mutate() wrapper with segmentCreate/segmentUpdate; delete takes id only",
  "Admin GraphQL:segmentUpdate": "validates Shopify segment DSL query syntax, not an unsupported SDL argument",
  "Admin GraphQL:segmentsCount": "calls shared countResult (rejects negative limit only)",
  "Admin GraphQL:transactionVoid": "checks runtime payment authorization settlement state",
  "Admin GraphQL:urlRedirectBulkDeleteAll": "shares redirectFilter for bulk selection; no savedSearchId argument",
  "Admin GraphQL:urlRedirectBulkDeleteByIds": "shares redirectFilter for bulk selection; takes ids only",
  "Admin GraphQL:urlRedirectBulkDeleteBySavedSearch": "bulk selection resolves savedSearchId via savedQuery before calling redirectFilter",
  "Admin GraphQL:urlRedirectBulkDeleteBySearch": "shares redirectFilter for bulk search selection; no savedSearchId argument",
  "Admin GraphQL:urlRedirectSavedSearches": "saved search list filter syntax check only",
  "Admin GraphQL:urlRedirectsCount": "outer schema wrapper expands savedSearchId (URL_REDIRECT) before calling redirectFilter; inner savedSearchId guard is unreachable",
  "Admin GraphQL:webhookSubscriptionsCount": "calls countResult (rejects negative limit only; no savedSearchId argument)",
};

type AstNode = { type: string; start?: number | null; end?: number | null; [k: string]: unknown };
type FunctionInfo = { name: string; calls: Set<string>; hasRefusal: boolean; file: string };
type FileGraph = {
  rel: string;
  imports: Map<string, { targetRel: string; importedName: string }>;
  functions: Map<string, FunctionInfo>;
  resolverRoots: Map<string, { surface: SurfaceName; calls: Set<string>; hasRefusal: boolean }>;
};

function surfaceForFile(rel: string): SurfaceName {
  if (rel.startsWith("src/admin-graphql/")) return "Admin GraphQL";
  if (rel.startsWith("src/cart/")) return "Storefront";
  return "Customer Account";
}

function walkAst(node: unknown, visit: (n: AstNode) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visit);
    return;
  }
  const ast = node as AstNode;
  if (typeof ast.type === "string") visit(ast);
  for (const [k, v] of Object.entries(ast)) {
    if (k === "loc" || k === "start" || k === "end" || k === "extra") continue;
    walkAst(v, visit);
  }
}

function collectCalls(node: unknown): Set<string> {
  const calls = new Set<string>();
  const root = node as AstNode | null | undefined;
  if (root?.type === "Identifier" && typeof root.name === "string") {
    calls.add(root.name);
    return calls;
  }
  walkAst(node, (n) => {
    if (n.type === "CallExpression") {
      const callee = n.callee as AstNode | undefined;
      if (callee?.type === "Identifier" && typeof callee.name === "string") calls.add(callee.name);
    }
  });
  return calls;
}

const NESTED_NODE_BUILDER = /(?:Node|NodeOf|Mapper)$|^zoneGroup$|^deliveryProfileNode$|^resolve[A-Z].*Node$/;

function propKeyName(prop: AstNode): string | null {
  const key = prop.key as AstNode | undefined;
  if (!key) return null;
  if (key.type === "Identifier" && typeof key.name === "string") return key.name;
  if (key.type === "StringLiteral" && typeof key.value === "string") return key.value;
  return null;
}

function parseResolverFileGraph(rel: string): FileGraph {
  const source = read(rel);
  const ast = parseTypeScript(source, { sourceType: "module", plugins: ["typescript"] });
  const imports = new Map<string, { targetRel: string; importedName: string }>();
  const functions = new Map<string, FunctionInfo>();
  const resolverRoots = new Map<string, { surface: SurfaceName; calls: Set<string>; hasRefusal: boolean }>();
  const surface = surfaceForFile(rel);

  const sliceOf = (node: AstNode) => (typeof node.start === "number" && typeof node.end === "number" ? source.slice(node.start, node.end) : "");

  const recordResolverObject = (obj: AstNode) => {
    if (obj.type !== "ObjectExpression" || !Array.isArray(obj.properties)) return;
    for (const rawProp of obj.properties as AstNode[]) {
      if (rawProp.type !== "ObjectProperty" && rawProp.type !== "ObjectMethod") continue;
      const rootName = propKeyName(rawProp);
      if (!rootName) continue;
      const targetNode = rawProp.type === "ObjectMethod" ? rawProp : (rawProp.value as AstNode);
      const snippet = sliceOf(targetNode);
      resolverRoots.set(rootName, {
        surface,
        calls: collectCalls(targetNode),
        hasRefusal: EXPLICIT_REFUSAL_SIGNAL.test(snippet),
      });
    }
  };

  for (const stmt of ast.program.body as unknown as AstNode[]) {
    if (stmt.type === "ImportDeclaration") {
      const spec = (stmt.source as AstNode | undefined)?.value;
      if (typeof spec === "string" && spec.startsWith(".")) {
        const abs = resolve(ROOT, dirname(rel), spec);
        const targetRel = relative(ROOT, abs).replaceAll("\\", "/");
        if (existsSync(abs) && RESOLVER_SCAN_DIRS.some((d) => targetRel.startsWith(`${d}/`))) {
          for (const s of (stmt.specifiers as AstNode[] | undefined) ?? []) {
            if (s.type === "ImportSpecifier") {
              const local = (s.local as AstNode).name as string;
              const imported = ((s.imported as AstNode).name ?? (s.imported as AstNode).value) as string;
              imports.set(local, { targetRel, importedName: imported });
            }
          }
        }
      }
      continue;
    }

    const decl = stmt.type === "ExportNamedDeclaration" ? (stmt.declaration as AstNode | null) : stmt;
    if (!decl) continue;

    if (decl.type === "FunctionDeclaration") {
      const name = (decl.id as AstNode | undefined)?.name;
      if (typeof name === "string") {
        const snippet = sliceOf(decl);
        functions.set(name, { name, calls: collectCalls(decl), hasRefusal: EXPLICIT_REFUSAL_SIGNAL.test(snippet), file: rel });
      }
    } else if (decl.type === "VariableDeclaration" && Array.isArray(decl.declarations)) {
      for (const vd of decl.declarations as AstNode[]) {
        const name = (vd.id as AstNode | undefined)?.name;
        const init = vd.init as AstNode | null;
        if (typeof name !== "string" || !init) continue;
        const snippet = sliceOf(init);
        functions.set(name, { name, calls: collectCalls(init), hasRefusal: EXPLICIT_REFUSAL_SIGNAL.test(snippet), file: rel });
        if (/(?:QueryResolvers|MutationResolvers|queryResolvers|mutationResolvers)$/.test(name) && init.type === "ObjectExpression") {
          recordResolverObject(init);
        }
      }
    }
  }

  return { rel, imports, functions, resolverRoots };
}

function scanResolverArgumentRefusals() {
  const coveredFiles = new Set(ALL_RESTRICTIONS.flatMap((r) => [r.source, ...r.checks.map((c) => c.file)]));
  const coveredRoots = new Set(ALL_RESTRICTIONS.flatMap((r) => r.roots.map((root) => `${r.surface}:${root}`)));
  const matchedFiles = new Set<string>();
  const uncoveredFiles: string[] = [];
  const graphs = new Map<string, FileGraph>();

  for (const dir of RESOLVER_SCAN_DIRS) {
    for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
      const rel = `${dir}/${entry.name}`;
      graphs.set(rel, parseResolverFileGraph(rel));
      if (!EXPLICIT_REFUSAL_SIGNAL.test(read(rel))) continue;
      matchedFiles.add(rel);
      if (!coveredFiles.has(rel) && !(rel in NON_ROOT_SCANNER_ALLOWLIST)) uncoveredFiles.push(rel);
    }
  }
  if (uncoveredFiles.length) {
    throw new Error(`Resolver file(s) contain explicit argument/input refusals not classified in ARGUMENT_REFUSALS or NON_ROOT_SCANNER_ALLOWLIST: ${uncoveredFiles.join(", ")}`);
  }
  const staleAllowlist = Object.keys(NON_ROOT_SCANNER_ALLOWLIST).filter((file) => !matchedFiles.has(file));
  if (staleAllowlist.length) {
    throw new Error(`Stale NON_ROOT_SCANNER_ALLOWLIST entries with no refusal signal: ${staleAllowlist.join(", ")}`);
  }

  // Trace every root resolver -> local & imported helper call graph to ensure no helper-based refusal hides behind file-level coverage.
  const findReachableRefusal = (startRel: string, initialCalls: Set<string>, directRefusal: boolean): string | null => {
    if (directRefusal) return `${startRel} (direct)`;
    const visited = new Set<string>();
    const queue: { rel: string; name: string }[] = [...initialCalls].map((name) => ({ rel: startRel, name }));
    while (queue.length) {
      const { rel, name } = queue.shift()!;
      if (NESTED_NODE_BUILDER.test(name)) continue;
      const key = `${rel}#${name}`;
      if (visited.has(key)) continue;
      visited.add(key);
      const graph = graphs.get(rel);
      if (!graph) continue;
      const localFn = graph.functions.get(name);
      if (localFn) {
        if (localFn.hasRefusal) return `${rel}#${name}`;
        for (const next of localFn.calls) queue.push({ rel, name: next });
        continue;
      }
      const imp = graph.imports.get(name);
      if (imp) queue.push({ rel: imp.targetRel, name: imp.importedName });
    }
    return null;
  };

  const uncoveredHelperRoots: string[] = [];
  const usedAllowlist = new Set<string>();
  for (const graph of graphs.values()) {
    for (const [rootName, info] of graph.resolverRoots) {
      const rootKey = `${info.surface}:${rootName}`;
      if (coveredRoots.has(rootKey)) continue;
      const site = findReachableRefusal(graph.rel, info.calls, info.hasRefusal);
      if (!site) continue;
      if (rootKey in ALLOWED_HELPER_REFUSAL_ROOTS) {
        usedAllowlist.add(rootKey);
        continue;
      }
      uncoveredHelperRoots.push(`${rootKey} -> ${site}`);
    }
  }
  if (uncoveredHelperRoots.length) {
    throw new Error(`Root resolver(s) reach explicit argument/helper refusals without classification in ARGUMENT_REFUSALS: ${uncoveredHelperRoots.sort().join(", ")}`);
  }
  const staleHelperAllowlist = Object.keys(ALLOWED_HELPER_REFUSAL_ROOTS).filter((k) => !usedAllowlist.has(k));
  if (staleHelperAllowlist.length) {
    throw new Error(`Stale ALLOWED_HELPER_REFUSAL_ROOTS entries: ${staleHelperAllowlist.sort().join(", ")}`);
  }
}

class SentinelDbReached extends Error {
  constructor() {
    super("SENTINEL_DB");
  }
}

function createSentinelDb(onReach?: () => void): unknown {
  const proxy: unknown = new Proxy(function () {}, {
    get(_target, prop) {
      if (prop === "then") {
        return (_resolve: unknown, reject: (err: unknown) => void) => {
          onReach?.();
          reject(new SentinelDbReached());
        };
      }
      if (prop === Symbol.toStringTag) return "SentinelDb";
      return proxy;
    },
    apply() {
      return proxy;
    },
  });
  return proxy;
}

function sampleRequiredArgValue(type: GraphQLInputType, argName: string): unknown {
  if (isNonNullType(type)) return sampleRequiredArgValue(type.ofType, argName);
  if (isListType(type)) return [];
  if (isEnumType(type)) {
    const values = type.getValues();
    return (values.find((v) => v.name === "PRODUCT") ?? values[0])?.value;
  }
  if (isScalarType(type)) {
    if (type.name === "ID") return "gid://shopify/Product/1";
    if (type.name === "Int") return 1;
    if (type.name === "Float") return 1;
    if (type.name === "Boolean") return false;
    return argName === "query" ? "probe" : "sample";
  }
  return {};
}

export type EnumRefusalFinding = { root: string; arg: string; enumType: string; refusedValues: string[] };
export type SavedSearchProbeResult = {
  accepted: { root: string; resourceType: string }[];
  refused: { root: string; message: string }[];
};

export function makeAdminProbeCtx(db: unknown) {
  return {
    db,
    orgId: "00000000-0000-4000-8000-000000000001",
    credential: {
      sharedToken: false,
      scopes: [],
      actor: { id: "matrix-probe", kind: "person", display: "Matrix Probe", role: "owner", orgId: "00000000-0000-4000-8000-000000000001" },
    },
    canReadPii: true,
    memo: new Map<string, Promise<unknown>>(),
    governanceEvents: [],
    runtime: {},
    hono: { req: { header: () => undefined } },
  };
}

export function createSavedSearchProbeDb(savedSearchesTable: unknown, resourceType: string) {
  let savedSearchLookups = 0;
  let innerDbQueries = 0;
  const sentinelDb = createSentinelDb(() => {
    innerDbQueries += 1;
  });
  const row = {
    id: "00000000-0000-4000-8000-000000000099",
    legacyId: 1n,
    orgId: "00000000-0000-4000-8000-000000000001",
    resourceType,
    name: "Matrix Probe",
    query: "probe",
    version: 1,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const resolvedRows: unknown = new Proxy(function () {}, {
    get(_target, prop) {
      if (prop === "then") return (resolve: (value: unknown) => void) => resolve([row]);
      return resolvedRows;
    },
    apply() {
      return resolvedRows;
    },
  });
  const selectChain: unknown = new Proxy(function () {}, {
    get(_target, prop) {
      if (prop === "from") {
        return (table: unknown) => {
          if (table === savedSearchesTable) {
            savedSearchLookups += 1;
            return resolvedRows;
          }
          return sentinelDb;
        };
      }
      if (prop === "then") {
        return (_resolve: unknown, reject: (err: unknown) => void) => {
          innerDbQueries += 1;
          reject(new SentinelDbReached());
        };
      }
      return selectChain;
    },
    apply() {
      return selectChain;
    },
  });
  const db: unknown = new Proxy(function () {}, {
    get(_target, prop) {
      if (prop === "select") return () => selectChain;
      if (prop === "then") {
        return (_resolve: unknown, reject: (err: unknown) => void) => {
          innerDbQueries += 1;
          reject(new SentinelDbReached());
        };
      }
      if (prop === Symbol.toStringTag) return "SavedSearchProbeDb";
      return sentinelDb;
    },
    apply() {
      return sentinelDb;
    },
  });
  return {
    db,
    getSavedSearchLookups: () => savedSearchLookups,
    getInnerDbQueries: () => innerDbQueries,
  };
}

/** Executes every Admin GraphQL QueryRoot field declaring savedSearchId through the assembled schema wrapper (expandSavedQuery) into the inner resolver. */
export async function probeAdminSavedSearchArguments(): Promise<SavedSearchProbeResult> {
  const { adminGraphqlSchema } = await import("../src/admin-graphql/schema.ts");
  const { savedSearches } = await import("../src/db/schema.ts");
  const schema = await adminGraphqlSchema();
  const queryType = schema.getQueryType()!;
  const resourceEnum = schema.getType("SearchResultType");
  if (!isEnumType(resourceEnum)) throw new Error("Admin GraphQL schema is missing SearchResultType enum");
  const resourceTypes = resourceEnum.getValues().map((v) => v.name);
  const accepted: { root: string; resourceType: string }[] = [];
  const refused: { root: string; message: string }[] = [];

  for (const field of Object.values(queryType.getFields()) as GraphQLField<unknown, unknown>[]) {
    if (!field.resolve || !field.args.some((a) => a.name === "savedSearchId")) continue;
    const baseArgs: Record<string, unknown> = {};
    for (const arg of field.args) {
      if (arg.name === "savedSearchId") continue;
      if (isNonNullType(arg.type)) baseArgs[arg.name] = sampleRequiredArgValue(arg.type, arg.name);
    }
    let matchedResourceType: string | null = null;
    let refusalMessage: string | null = null;
    for (const resourceType of resourceTypes) {
      const probe = createSavedSearchProbeDb(savedSearches, resourceType);
      try {
        await field.resolve(
          undefined,
          { ...baseArgs, savedSearchId: "gid://shopify/SavedSearch/1" },
          makeAdminProbeCtx(probe.db),
          { fieldName: field.name, parentType: queryType, schema } as never,
        );
      } catch (error) {
        if (error instanceof SentinelDbReached) {
          if (probe.getSavedSearchLookups() > 0) {
            matchedResourceType = resourceType;
            break;
          }
          continue;
        }
        if (error instanceof GraphQLError && error.extensions?.code === "BAD_USER_INPUT") {
          refusalMessage = error.message;
          if (probe.getSavedSearchLookups() === 0) break;
        }
      }
    }
    if (matchedResourceType) {
      accepted.push({ root: field.name, resourceType: matchedResourceType });
    } else {
      refused.push({ root: field.name, message: refusalMessage ?? "savedSearchId did not expand into the inner resolver" });
    }
  }
  return { accepted, refused };
}

/** Executes every SDL enum value accepted by every Admin GraphQL QueryRoot field against the real schema with a sentinel DB proxy. */
export async function probeAdminEnumArgumentRefusals(): Promise<EnumRefusalFinding[]> {
  const { adminGraphqlSchema } = await import("../src/admin-graphql/schema.ts");
  const schema = await adminGraphqlSchema();
  const queryType = schema.getQueryType()!;
  const findings: EnumRefusalFinding[] = [];
  const sentinelDb = createSentinelDb();
  const makeCtx = () => makeAdminProbeCtx(sentinelDb);

  const unwrapEnum = (arg: GraphQLArgument) => {
    const t = isNonNullType(arg.type) ? arg.type.ofType : arg.type;
    return isEnumType(t) ? t : null;
  };

  for (const field of Object.values(queryType.getFields()) as GraphQLField<unknown, unknown>[]) {
    if (!field.resolve) continue;
    for (const arg of field.args) {
      const enumType = unwrapEnum(arg);
      if (!enumType) continue;
      const baseArgs: Record<string, unknown> = {};
      const hasStringQueryArg = field.args.some(
        (other) => other.name === "query" && isScalarType(other.type) && other.type.name === "String",
      );
      for (const other of field.args) {
        if (other.name === arg.name) continue;
        if (isNonNullType(other.type)) baseArgs[other.name] = sampleRequiredArgValue(other.type, other.name);
      }
      const refusedValues: string[] = [];
      for (const enumValue of enumType.getValues()) {
        const callArgs: Record<string, unknown> = {
          ...baseArgs,
          ...(enumValue.name === "RELEVANCE" && hasStringQueryArg ? { query: "probe" } : {}),
          [arg.name]: enumValue.value,
        };
        try {
          await field.resolve(undefined, callArgs, makeCtx(), { fieldName: field.name, schema } as never);
        } catch (error) {
          if (error instanceof SentinelDbReached) continue;
          if (error instanceof GraphQLError && error.extensions?.code === "BAD_USER_INPUT") {
            refusedValues.push(enumValue.name);
          }
        }
      }
      if (refusedValues.length) {
        findings.push({ root: field.name, arg: arg.name, enumType: enumType.name, refusedValues });
      }
    }
  }
  return findings;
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
  const enumFindings = await probeAdminEnumArgumentRefusals();
  const coveredAdminRoots = new Set(ALL_RESTRICTIONS.filter((r) => r.surface === "Admin GraphQL").flatMap((r) => r.roots));
  const uncoveredEnumFindings = enumFindings.filter((f) => !coveredAdminRoots.has(f.root));
  if (uncoveredEnumFindings.length) {
    const details = uncoveredEnumFindings.map((f) => `${f.root}(${f.arg}: ${f.enumType} refuses ${f.refusedValues.join(", ")})`);
    throw new Error(`Admin GraphQL root(s) refuse SDL enum argument values at runtime without classification in ARGUMENT_REFUSALS: ${details.join("; ")}`);
  }
  const savedSearchProbe = await probeAdminSavedSearchArguments();
  const adminRestrictions = ALL_RESTRICTIONS.filter((r) => r.surface === "Admin GraphQL");
  const adminRestrictionsFor = (root: string) => adminRestrictions.filter((r) => r.roots.includes(root));
  const uncoveredSavedSearchRefusals = savedSearchProbe.refused.filter(
    (f) => !adminRestrictionsFor(f.root).some((r) => /\bsavedSearchId\b/.test(r.note)),
  );
  if (uncoveredSavedSearchRefusals.length) {
    const details = uncoveredSavedSearchRefusals.map((f) => `${f.root} (${f.message})`);
    throw new Error(`Admin GraphQL root(s) refuse savedSearchId at runtime without classification in ARGUMENT_REFUSALS: ${details.join("; ")}`);
  }
  const acceptedSavedSearchRoots = new Set(savedSearchProbe.accepted.map((a) => a.root));
  const refusedSavedSearchRoots = new Set(savedSearchProbe.refused.map((r) => r.root));
  const falseSavedSearchRestrictions: string[] = [];
  for (const restriction of adminRestrictions) {
    if (!/\bsavedSearchId\b/.test(restriction.note)) continue;
    for (const root of restriction.roots) {
      if (acceptedSavedSearchRoots.has(root)) {
        falseSavedSearchRestrictions.push(`${root} (assembled schema expands savedSearchId; restriction ${restriction.id})`);
      } else if (!refusedSavedSearchRoots.has(root)) {
        falseSavedSearchRestrictions.push(`${root} (does not refuse savedSearchId on QueryRoot; restriction ${restriction.id})`);
      }
    }
  }
  if (falseSavedSearchRestrictions.length) {
    throw new Error(`ARGUMENT_REFUSALS falsely claims savedSearchId rejection for root(s): ${falseSavedSearchRestrictions.join("; ")}`);
  }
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
