// Builds the executable Admin GraphQL schema once per process from the generated Shopify 2026-10 subset.
import { readFileSync } from "node:fs";
import { MAX_LIST_VALUES, countListValues } from "../http/query-budget.ts";
import { buildSchema, getDirectiveValues, GraphQLError, GraphQLString, isListType, isNonNullType, isObjectType, isScalarType } from "graphql";
import type { GraphQLOutputType, GraphQLResolveInfo, GraphQLSchema } from "graphql";

const ADMIN_SCHEMA_SDL_URL = new URL("./schema.graphql", import.meta.url);

/** Builds a fresh unattached Admin GraphQL schema from the committed SDL contract. */
export function loadAdminGraphqlSchema(): GraphQLSchema {
  return buildSchema(readFileSync(ADMIN_SCHEMA_SDL_URL, "utf8"));
}
import type { AdminGraphqlCtx } from "./context.ts";
import { GovernanceError } from "../governance/port.ts";
import { validateIdempotencyKey } from "../governance/http.ts";
import { installScopeGuard } from "../apps/guard.ts";
import { SHOP_OWN_TYPES, shouldRedactField } from "../governance/pii.ts";
import { discountBulkMutationResolvers, discountTags } from "./discount-bulk.ts";
import { automaticMutationResolvers, automaticQueryResolvers } from "./automatic-discounts.ts";
import { purchaseQueryResolvers } from "./purchase-orders.ts";
import { offerMutationResolvers } from "./offers.ts";
import { catalogLifecycleMutationResolvers, catalogLifecycleQueryResolvers } from "./catalog-lifecycle.ts";
import { optionMutationResolvers } from "./product-options.ts";
import { deliveryProfileQueryResolvers } from "./delivery-profiles.ts";
import { deliveryProfileMutationResolvers } from "./delivery-profile-mutations.ts";
import { inventoryActivationMutationResolvers } from "./inventory-activation.ts";
import { shippingPackageMutationResolvers } from "./shipping-packages.ts";
import { productMediaMutationResolvers } from "./product-media.ts";
import { variantMutationResolvers } from "./variant-operations.ts";
import { publicationQueryResolvers, publicationMutationResolvers } from "./publications.ts";
import { cartTransformQueryResolvers, cartTransformMutationResolvers } from "./cart-transforms.ts";
import { paymentCustomizationQueryResolvers, paymentCustomizationMutationResolvers } from "./payment-customizations.ts";
import { deliveryCustomizationQueryResolvers, deliveryCustomizationMutationResolvers } from "./delivery-customizations.ts";
import { validationQueryResolvers, validationMutationResolvers } from "./validations.ts";
import { shopifyFunctionQueryResolvers } from "./shopify-functions.ts";
import { marketCatalogQueryResolvers } from "./market-catalogs.ts";
import { fixedPriceMutationResolvers } from "./fixed-prices.ts";
import { marketRelationshipQueryResolvers } from "./market-relationships.ts";
import { marketMutationResolvers, marketQueryResolvers } from "./markets.ts";
import { transferMutationResolvers, transferQueryResolvers } from "./inventory-transfers.ts";
import { orderEditMutationResolvers, orderEditQueryResolvers } from "./order-edits.ts";
import { returnMutationResolvers, returnQueryResolvers } from "./returns.ts";
import { shipmentMutationResolvers, shipmentQueryResolvers } from "./shipments.ts";
import { draftOrderMutationResolvers, draftOrderQueryResolvers } from "./draft-orders.ts";
import { editorialMutationResolvers, editorialQueryResolvers } from "./editorial.ts";
import { identifierQueryResolvers } from "./identifiers.ts";
import { shopPolicyMutationResolvers } from "./shop-policies.ts";
import { locationMutationResolvers } from "./locations.ts";
import { navigationMutationResolvers, navigationQueryResolvers } from "./navigation.ts";
import { resolveMetafieldDefinition, metafieldDefinitionMutationResolvers, metafieldDefinitionQueryResolvers } from "./metafield-definitions.ts";
import { giftCardMutationResolvers, giftCardQueryResolvers } from "./gift-cards.ts";
import { abandonedQueryResolvers } from "./abandoned-checkouts.ts";
import { fileMutationResolvers, fileQueryResolvers } from "./files.ts";
import { expandSavedQuery, savedSearchMutationResolvers, savedSearchQueryResolvers } from "./saved-searches.ts";
import { segmentMutationResolvers, segmentQueryResolvers } from "./segments.ts";
import { appMutationResolvers, appQueryResolvers } from "./apps.ts";
import { bulkOperationMutationResolvers, bulkOperationQueryResolvers } from "./bulk-operations.ts";
import { bulkCycleMutationResolvers } from "./bulk-cycles.ts";
import { orderCancelMutationResolvers } from "./order-cancel.ts";
import { paymentCollectionMutationResolvers } from "./payment-collection.ts";
import { tenderQueryResolvers } from "./tender.ts";
import { paymentTermsMutationResolvers, paymentTermsQueryResolvers } from "./payment-terms.ts";
import { webPixelMutationResolvers, webPixelQueryResolvers } from "./web-pixels.ts";
import { savedMethodMutationResolvers, savedMethodQueryResolvers } from "./saved-methods.ts";
import { orderPaymentMutationResolvers } from "./order-payments.ts";
import { customerConsentMutationResolvers } from "./customer-consent.ts";
import { customerDetailMutationResolvers } from "./customer-details.ts";
import { customerCollectionMutationResolvers } from "./customer-collection.ts";
import { discountMetafieldMutationResolvers, discountQueryResolvers } from "./discount-metafields.ts";
import { fulfillmentHoldMutationResolvers } from "./fulfillment-holds.ts";
import { fulfillmentServiceMutationResolvers, fulfillmentServiceQueryResolvers } from "./fulfillment-services.ts";
import { metaobjectMutationResolvers, metaobjectQueryResolvers } from "./metaobjects.ts";
import { mutationResolvers } from "./mutations.ts";
import { emptyConnection } from "./paging.ts";
import { queryResolvers } from "./queries.ts";
import { redeemCodeMutationResolvers, redeemCodeQueryResolvers } from "./redeem-codes.ts";
import { sellingPlanGroupMutationResolvers, sellingPlanGroupQueryResolvers } from "./selling-plan-groups.ts";
import { subscriptionBillingMutationResolvers, subscriptionBillingQueryResolvers } from "./subscription-billing.ts";
import { subscriptionDraftMutationResolvers, subscriptionDraftQueryResolvers } from "./subscription-drafts.ts";
import { subscriptionLifecycleMutationResolvers } from "./subscription-lifecycle.ts";
import { customerSubscriptionResolvers, subscriptionQueryResolvers } from "./subscriptions.ts";
import { metafieldOwner, metaobjectThumbnail, referenceResolvers } from "./metafield-references.ts";
import { metafieldTranslationResolvers, translationMutationResolvers, translationQueryResolvers } from "./translations.ts";
import { imageUrlResolvers, shopImageTransform } from "../storage/image-resolvers.ts";

/** Default field resolver supporting function-valued fields (lazy async loaders on domain nodes). */
export const adminFieldResolver = (source: any, args: any, ctx: AdminGraphqlCtx, info: any) => {
  const value = source?.[info.fieldName];
  if (typeof value === "function") return value(args, ctx, info);
  return value;
};

const personalProjections: Readonly<Record<string, readonly string[]>> = {
  DraftOrder: ["email", "customer", "note2", "shippingAddress", "billingAddress"],
  Order: ["statusPageUrl", "metafield", "metafields"],
  Customer: ["metafield", "metafields", "displayName", "defaultEmailAddress", "defaultPhoneNumber", "addressesV2"],
  MailingAddress: ["formatted", "formattedArea", "name", "createdAt"],
  // The name on a saved card is the cardholder's.
  CustomerCreditCard: ["name"],
  // Words a caller typed about one order's buyer, and Stripe's words about why their renewal payment failed.
  ReturnLineItem: ["customerNote", "returnReasonNote"],
  ReverseDeliveryShippingDeliverable: ["tracking", "label"],
  ReverseDeliveryLabelV2: ["publicFileUrl"],
  ReturnDecline: ["note"],
  FulfillmentEvent: ["message", "address1", "city", "province", "country", "zip", "latitude", "longitude"],
  FulfillmentHold: ["handle", "reasonNotes"],
  SubscriptionBillingAttempt: ["errorMessage"],
  // Where a subscription's events go and what they are filtered on: an address can carry a token, a filter can name a customer. Hidden by type and field, wherever a query reaches them.
  WebhookSubscription: ["uri", "callbackUrl", "filter"],
  WebhookHttpEndpoint: ["callbackUrl"],
  // A fulfilment service's callback URL, held to the same rule: it can carry a token in its query.
  FulfillmentService: ["callbackUrl"],
};
/** An app reads its own subscriptions whole (it made them, and each is visible only to it); every other reader needs the right to read personal data. */
const OWN_TO_APP: ReadonlySet<string> = new Set(["WebhookSubscription", "WebhookHttpEndpoint"]);

function redactedValue(type: GraphQLOutputType): unknown {
  if (!isNonNullType(type)) return null;
  if (isListType(type.ofType)) return [];
  if (isObjectType(type.ofType)) return ["MailingAddressConnection", "MetafieldConnection"].includes(type.ofType.name) ? emptyConnection() : {};
  // A required scalar that is text in all but name (Shopify's URL) is empty text; any other required scalar has no empty value.
  return type.ofType === GraphQLString || (isScalarType(type.ofType) && type.ofType.name === "URL") ? "" : null;
}

function installPersonalDataGuard(schema: GraphQLSchema): void {
  for (const type of Object.values(schema.getTypeMap())) {
    if (!isObjectType(type) || type.name.startsWith("__") || SHOP_OWN_TYPES.has(type.name)) continue;
    for (const field of Object.values(type.getFields())) {
      // These fields contain the imported category path and its public list of product choices.
      if (type.name === "TaxonomyCategory" && (field.name === "fullName" || field.name === "attributes")) continue;
      if (!shouldRedactField(field.name) && !personalProjections[type.name]?.includes(field.name)) continue;
      const resolve = field.resolve ?? adminFieldResolver;
      const redacted = redactedValue(field.type);
      const ownToApp = OWN_TO_APP.has(type.name);
      field.resolve = (source, args, ctx: AdminGraphqlCtx, info) => ctx.canReadPii || (ownToApp && ctx.credential.app !== undefined) ? resolve(source, args, ctx, info) : redacted;
    }
  }
}

function invalidKey(message: string): never {
  throw new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

const requiresKey = new Set([
  "refundCreate",
  "inventoryActivate", "inventoryAdjustQuantities", "inventoryMoveQuantities", "inventorySetQuantities", "locationActivate", "locationDeactivate",
  "inventoryTransferCreate", "inventoryTransferCreateAsReadyToShip", "inventoryTransferDuplicate", "inventoryTransferSetItems", "inventoryShipmentCreate", "inventoryShipmentReceive",
  "inventoryShipmentCreateInTransit", "inventoryShipmentAddItems",
]);

function mutationContext(ctx: AdminGraphqlCtx, info: GraphQLResolveInfo): AdminGraphqlCtx {
  const directive = info.schema.getDirective("idempotent")!;
  const keys = new Set(info.fieldNodes.map((node) => getDirectiveValues(directive, node, info.variableValues)?.key));
  const [key] = keys;
  const required = requiresKey.has(info.fieldName);
  if (keys.size !== 1) invalidKey("Merged fields must have the same idempotency key.");
  if (key == null) {
    if (required) invalidKey(`${info.fieldName} requires @idempotent(key: ...).`);
    return ctx;
  }
  if (!required) {
    invalidKey(`@idempotent is unsupported on ${info.fieldName}.`);
  }
  const header = ctx.hono.req.header("idempotency-key");
  if (header !== undefined && header !== key) invalidKey("Conflicting idempotency keys.");
  if (typeof key !== "string") invalidKey("Invalid idempotency key.");
  try {
    return { ...ctx, directiveKey: validateIdempotencyKey(key) };
  } catch (error) {
    if (error instanceof GovernanceError) invalidKey(error.message);
    throw error;
  }
}

let schemaPromise: Promise<GraphQLSchema> | undefined;

export const adminQueryResolvers = {
  ...queryResolvers,
  ...savedSearchQueryResolvers,
  ...fileQueryResolvers,
  ...abandonedQueryResolvers,
  ...segmentQueryResolvers,
  ...giftCardQueryResolvers,
  ...identifierQueryResolvers,
  ...metafieldDefinitionQueryResolvers,
  ...navigationQueryResolvers,
  ...editorialQueryResolvers,
  ...automaticQueryResolvers,
  discountTags,
  ...purchaseQueryResolvers,
  ...deliveryProfileQueryResolvers,
  ...publicationQueryResolvers,
  ...cartTransformQueryResolvers,
  ...paymentCustomizationQueryResolvers,
  ...deliveryCustomizationQueryResolvers,
  ...validationQueryResolvers,
  ...shopifyFunctionQueryResolvers,
  ...catalogLifecycleQueryResolvers,
  ...marketQueryResolvers,
  ...marketRelationshipQueryResolvers,
  ...marketCatalogQueryResolvers,
  ...transferQueryResolvers,
  ...orderEditQueryResolvers,
  ...returnQueryResolvers,
  ...shipmentQueryResolvers,
  ...draftOrderQueryResolvers,
  ...appQueryResolvers,
  ...fulfillmentServiceQueryResolvers,
  ...discountQueryResolvers,
  ...subscriptionQueryResolvers,
  ...paymentTermsQueryResolvers,
  ...tenderQueryResolvers,
  ...webPixelQueryResolvers,
  ...savedMethodQueryResolvers,
  ...subscriptionDraftQueryResolvers,
  ...subscriptionBillingQueryResolvers,
  ...redeemCodeQueryResolvers,
  ...sellingPlanGroupQueryResolvers,
  ...metaobjectQueryResolvers,
  ...translationQueryResolvers,
  ...bulkOperationQueryResolvers,
};

export const adminMutationResolvers = {
  ...automaticMutationResolvers,
  ...discountBulkMutationResolvers,
  ...offerMutationResolvers,
  ...publicationMutationResolvers,
  ...cartTransformMutationResolvers,
  ...paymentCustomizationMutationResolvers,
  ...deliveryCustomizationMutationResolvers,
  ...validationMutationResolvers,
  ...catalogLifecycleMutationResolvers,
  ...variantMutationResolvers,
  ...productMediaMutationResolvers,
  ...optionMutationResolvers,
  ...deliveryProfileMutationResolvers,
  ...inventoryActivationMutationResolvers,
  ...shippingPackageMutationResolvers,
  ...marketMutationResolvers,
  ...fixedPriceMutationResolvers,
  ...transferMutationResolvers,
  ...orderEditMutationResolvers,
  ...returnMutationResolvers,
  ...shipmentMutationResolvers,
  ...draftOrderMutationResolvers,
  ...orderPaymentMutationResolvers,
  ...bulkCycleMutationResolvers,
  ...paymentTermsMutationResolvers,
  ...paymentCollectionMutationResolvers,
  ...orderCancelMutationResolvers,
  ...webPixelMutationResolvers,
  ...savedMethodMutationResolvers,
  ...customerConsentMutationResolvers,
  ...customerDetailMutationResolvers,
  ...editorialMutationResolvers,
  ...shopPolicyMutationResolvers,
  ...locationMutationResolvers,
  ...navigationMutationResolvers,
  ...metafieldDefinitionMutationResolvers,
  ...giftCardMutationResolvers,
  ...savedSearchMutationResolvers,
  ...fileMutationResolvers,
  ...segmentMutationResolvers,
  ...mutationResolvers,
  ...appMutationResolvers,
  ...customerCollectionMutationResolvers,
  ...discountMetafieldMutationResolvers,
  ...fulfillmentHoldMutationResolvers,
  ...fulfillmentServiceMutationResolvers,
  ...subscriptionDraftMutationResolvers,
  ...metaobjectMutationResolvers,
  ...translationMutationResolvers,
  ...subscriptionLifecycleMutationResolvers,
  ...subscriptionBillingMutationResolvers,
  ...redeemCodeMutationResolvers,
  ...sellingPlanGroupMutationResolvers,
  ...bulkOperationMutationResolvers,
};

/** The executable Admin GraphQL schema, built once per process. */
export function adminGraphqlSchema(): Promise<GraphQLSchema> {
  return schemaPromise ??= Promise.resolve().then(() => {
    const schema = loadAdminGraphqlSchema();
    type Resolve = (parent: unknown, args: any, ctx: AdminGraphqlCtx, info: GraphQLResolveInfo) => unknown;
    const attach = (typeName: string, map: Record<string, Resolve>) => {
      const type = schema.getType(typeName);
      if (!isObjectType(type)) throw new Error(`Admin GraphQL schema is missing object type ${typeName}`);
      const known = type.getFields();
      for (const [fieldName, resolve] of Object.entries(map)) {
        if (!known[fieldName]) throw new Error(`Admin GraphQL schema is missing ${typeName}.${fieldName}`);
        known[fieldName].resolve = resolve;
      }
    };
    attach("QueryRoot", adminQueryResolvers);
    attach("Job", { query: job => (job as { done: boolean }).done ? {} : null });
    // Each root mutation starts with an empty per-request memo, so none answers from what an earlier one in the same request read before it wrote.
    attach("Mutation", Object.fromEntries(Object.entries(adminMutationResolvers).map(([name, resolve]) =>
      [name, (parent: unknown, args: unknown, ctx: AdminGraphqlCtx, info: GraphQLResolveInfo) => {
        ctx.memo.clear();
        return (resolve as Resolve)(parent, args, mutationContext(ctx, info), info);
      }])));
    attach("Customer", customerSubscriptionResolvers);
    // Image.url(transform:) through the shop's image transform, as in the Storefront API. Admin's Image has no transformedSrc.
    const { url, src, originalSrc } = imageUrlResolvers<AdminGraphqlCtx>((ctx) => shopImageTransform(ctx.db, ctx.orgId));
    attach("Image", { url, src, originalSrc });
    attach("Metafield", { owner: metafieldOwner, definition: resolveMetafieldDefinition, ...referenceResolvers, ...metafieldTranslationResolvers });
    attach("MetaobjectField", { ...referenceResolvers, thumbnail: metaobjectThumbnail });
    // Expand saved selectors on both root and nested reads, inside the normal access guards.
    // Mutation target selection takes a versioned snapshot separately before execution.
    for (const type of Object.values(schema.getTypeMap())) {
      if (!isObjectType(type) || type === schema.getMutationType()) continue;
      for (const field of Object.values(type.getFields())) {
        if (!field.args.some(arg => arg.name === "savedSearchId")) continue;
        const resolve = field.resolve ?? adminFieldResolver;
        field.resolve = async (source, args, ctx: AdminGraphqlCtx, info) => resolve(source,
          args.savedSearchId == null ? args : await expandSavedQuery(ctx, field.name, args), ctx, info);
      }
    }
    installPersonalDataGuard(schema);
    // Last, so it wraps every resolver: an app's token is checked against the scopes it was granted (src/apps/guard.ts).
    installScopeGuard(schema, adminFieldResolver);
    // Outside the guards, so it counts what a caller is actually given.
    countListValues(schema, MAX_LIST_VALUES.admin, adminFieldResolver);
    return schema;
  });
}
