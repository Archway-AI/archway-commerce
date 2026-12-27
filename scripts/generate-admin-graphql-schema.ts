// Generates src/admin-graphql/schema.graphql (or an introspection JSON when --output ends with .json) from Shopify's published 2026-10 Admin GraphQL introspection JSON.
// Prunes QueryRoot, Mutation and domain object types to the subset Archway implements, keeping every field's exact
// active Shopify arguments, types, nullability, input objects and enums. Also applies the documented Archway governance
// extensions (UserError.code and PENDING_APPROVAL / GOVERNANCE_DENIED enum codes).
//
// Usage:
//   node scripts/generate-admin-graphql-schema.ts --input /tmp/shopify-admin-2026-10-full.json
//   node scripts/generate-admin-graphql-schema.ts                 # fetches shopify.dev proxy live
//   node scripts/generate-admin-graphql-schema.ts --input ... --check
import { metafieldDefinitionFields, metafieldDefinitionInputs } from "./metafield-definitions-contract.ts";
import { automaticFields, automaticInputs } from "./automatic-discounts-contract.ts";
import { purchaseFields } from "./purchase-orders-contract.ts";
import { publicationFields, publicationInputs } from "./publications-contract.ts";
import { customerConsentFields } from "./customer-consent-contract.ts";
import { abandonedFields } from "./abandoned-checkouts-contract.ts";
import { marketCatalogFields } from "./market-catalogs-contract.ts";
import { fixedPriceFields } from "./fixed-prices-contract.ts";
import { marketFields, marketInputs } from "./markets-contract.ts";
import { offerFields, offerInputs } from "./offers-contract.ts";
import { transferFields, transferInputs } from "./inventory-transfers-contract.ts";
import { orderEditFields } from "./order-edits-contract.ts";
import { returnFields, returnInputs } from "./returns-contract.ts";
import { shipmentFields, shipmentInputs } from "./shipments-contract.ts";
import { locationFields, locationInputs } from "./locations-contract.ts";
import { giftCardFields, giftCardInputs } from "./gift-cards-contract.ts";
import { editorialFields, editorialInputs } from "./editorial-contract.ts";
import { segmentMemberFields, segmentMemberInputs } from "./segment-members-contract.ts";
import { bulkCycleFields, bulkCycleInputs } from "./bulk-cycles-contract.ts";
import { draftOrderFields, draftOrderInputs } from "./draft-orders-contract.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { buildClientSchema, DEFAULT_DEPRECATION_REASON, getIntrospectionQuery, printSchema, validateSchema } from "graphql";
import type { IntrospectionEnumType, IntrospectionField, IntrospectionInputObjectType, IntrospectionInterfaceType, IntrospectionObjectType, IntrospectionQuery, IntrospectionType, IntrospectionTypeRef, IntrospectionUnionType } from "graphql";

const API_VERSION = "2026-10";
const PROXY_URL = `https://shopify.dev/admin-graphql-direct-proxy/${API_VERSION}`;
const DEFAULT_OUTPUT = new URL("../src/admin-graphql/schema.graphql", import.meta.url).pathname;

/** Explicit field allowlists for root and domain types. Connection, Edge, Input, Enum, Scalar and small value types keep their fields. */
export const FIELD_ALLOWLIST: Record<string, readonly string[]> = {
  ...automaticFields,
  ...abandonedFields,
  ...purchaseFields,
  ...publicationFields,
  CartTransform: ["id", "createdAt", "functionId", "blockOnFailure", "metafield", "metafields"],
  PaymentCustomization: ["id", "createdAt", "enabled", "errorHistory", "functionId", "metafield", "metafields", "shopifyFunction", "title"],
  DeliveryCustomization: ["id", "createdAt", "enabled", "errorHistory", "functionId", "metafield", "metafields", "shopifyFunction", "title"],
  Validation: ["id", "createdAt", "enabled", "blockOnFailure", "errorHistory", "metafield", "metafields", "shopifyFunction", "title"],
  ShopifyFunction: ["id", "apiType", "apiVersion", "app", "appBridge", "appKey", "description", "handle", "inputQuery", "title", "useCreationUi"],
  ...marketFields,
  ...marketCatalogFields,
  ...fixedPriceFields,
  Market: [...marketFields.Market, ...marketCatalogFields.Market],
  ...offerFields,
  ...transferFields,
  ...orderEditFields,
  ...returnFields,
  ...metafieldDefinitionFields,
  ...giftCardFields,
  ...editorialFields,
  ...segmentMemberFields,
  ...bulkCycleFields,
  ...draftOrderFields,
  Menu: ["createdAt", "handle", "id", "isDefault", "items", "title", "translations"],
  ShopPolicy: ["id", "body", "createdAt", "title", "translations", "updatedAt", "url", "type"],
  QueryRoot: [
    ...abandonedFields.QueryRoot,
    "taxonomy",
    "customerPaymentMethod", "webPixel", "paymentTermsTemplates", "tenderTransactions",
    "files",
    "automaticDiscountSavedSearches", "codeDiscountSavedSearches", "collectionSavedSearches", "discountRedeemCodeSavedSearches",
    "draftOrderSavedSearches", "fileSavedSearches", "orderSavedSearches", "productSavedSearches", "urlRedirectSavedSearches",
    ...automaticFields.QueryRoot,
    ...purchaseFields.QueryRoot,
    ...publicationFields.QueryRoot,
    "cartTransforms",
    "paymentCustomization", "paymentCustomizations", "shopifyFunction", "shopifyFunctions",
    "deliveryCustomization", "deliveryCustomizations",
    "validation", "validations",
    ...marketFields.QueryRoot,
    ...marketCatalogFields.QueryRoot,
    ...transferFields.QueryRoot,
    ...orderEditFields.QueryRoot, ...returnFields.QueryRoot, ...shipmentFields.QueryRoot,
    "inventoryProperties",
    "webhookSubscriptionsCount", "discountCodesCount", "translatableResources", "availableLocales",
    ...segmentMemberFields.QueryRoot,
    "segment", "segments", "segmentsCount",
    "giftCard", "giftCards", "giftCardsCount",
    "locationByIdentifier", "collectionByIdentifier", "orderByIdentifier", "customerByIdentifier", "productVariantByIdentifier",
    "metafieldDefinition", "metafieldDefinitions", "metafieldDefinitionTypes", "standardMetafieldDefinitionTemplates",
    "article", "articleAuthors", "articleTags", "articles", "blog", "blogs", "blogsCount", "page", "pages", "pagesCount",
    "draftOrderAvailableDeliveryOptions", "draftOrder", "draftOrders", "draftOrdersCount", "menu", "menus", "urlRedirect", "urlRedirects", "urlRedirectsCount",
    "productTags", "productTypes", "productVendors",
    "publicApiVersions", "shop", "products", "product", "productByHandle", "collections", "collection",
    "deliveryProfile", "deliveryProfiles", "locationsAvailableForDeliveryProfilesConnection",
    "job", "productVariant", "productVariants", "productVariantsCount", "productsCount", "collectionsCount",
    "domain", "manualHoldsFulfillmentOrders", "pendingOrdersCount",
    "orders", "order", "ordersCount", "customers", "customer", "customersCount", "locationsCount",
    "metaobject", "metaobjectByHandle", "metaobjects", "metaobjectDefinition", "metaobjectDefinitionByType", "metaobjectDefinitions",
    "shopLocales", "translatableResourcesByIds", "translatableResource",
    "inventoryItems", "inventoryItem", "inventoryLevel",
    "locations", "location", "node", "nodes",
    "codeDiscountNode", "codeDiscountNodeByCode", "fulfillment", "fulfillmentOrder", "refund",
    "currentAppInstallation", "webhookSubscriptions", "webhookSubscription",
    // CORE-SUB-1: subscription contracts and their billing attempts.
    "subscriptionContracts", "subscriptionContract", "subscriptionBillingAttempts", "subscriptionBillingAttempt",
    // CORE-SUB-1 phase 2: a contract's draft.
    "subscriptionDraft",
    // CORE-SUB-1 phase 3: a contract's upcoming billing cycles.
    "subscriptionBillingCycles", "subscriptionBillingCycle",
    // BULKCODE1: a bulk code creation's result.
    "discountRedeemCodeBulkCreation",
    // SUB-APP-OWNERSHIP2: selling plan groups, which a subscription app makes and owns (db/0807 app_id).
    "sellingPlanGroup", "sellingPlanGroups",
    // T2 bulk operations (db/0894): an operation by id, and the caller's newest of a type.
    "bulkOperation", "bulkOperations", "currentBulkOperation",
    // T2 fulfillment: a 3PL reads its own service and the fulfillment orders assigned to it.
    "fulfillmentService", "assignedFulfillmentOrders",
  ],
  Metaobject: ["id", "type", "handle", "createdAt", "updatedAt", "displayName", "field", "fields", "values", "capabilities"],
  MetaobjectField: ["thumbnail", "definition", "reference", "references", "key", "type", "value", "jsonValue"],
  MetaobjectCapabilityData: ["publishable"],
  MetaobjectDefinition: [
    "id", "name", "type", "description", "displayNameKey", "createdAt", "updatedAt", "fieldDefinitions", "capabilities", "access", "metaobjectsCount",
  ],
  MetaobjectFieldDefinition: ["key", "name", "description", "required", "type", "validations", "capabilities"],
  MetafieldDefinitionType: ["category", "name", "supportedValidations", "supportsDefinitionMigrations"],
  MetafieldDefinitionValidation: ["name", "type", "value"],
  MetaobjectAccess: ["storefront"],
  MetaobjectCapabilities: ["publishable"],
  ShopLocale: ["locale", "name", "primary", "published", "marketWebPresences"],
  TranslatableResource: ["resourceId", "translatableContent", "translations"],
  Translation: ["key", "locale", "market", "outdated", "updatedAt", "value"],
  Mutation: [
    "orderCapture", "transactionVoid",
    "paymentTermsCreate", "paymentTermsUpdate", "paymentTermsDelete", "paymentReminderSend",
    "webPixelCreate", "webPixelUpdate", "webPixelDelete",
    "customerEmailMarketingConsentUpdate", "customerSmsMarketingConsentUpdate", "customerPaymentMethodSendUpdateEmail",
    "fileCreate", "fileUpdate", "fileDelete",
    "urlRedirectBulkDeleteAll", "urlRedirectBulkDeleteByIds", "urlRedirectBulkDeleteBySavedSearch", "urlRedirectBulkDeleteBySearch",
    "savedSearchCreate", "savedSearchUpdate", "savedSearchDelete",
    ...automaticFields.Mutation,
    ...publicationFields.Mutation,
    "cartTransformCreate", "cartTransformDelete",
    "paymentCustomizationCreate", "paymentCustomizationUpdate", "paymentCustomizationDelete", "paymentCustomizationActivation",
    "deliveryCustomizationCreate", "deliveryCustomizationUpdate", "deliveryCustomizationDelete", "deliveryCustomizationActivation",
    "validationCreate", "validationUpdate", "validationDelete",
    ...marketFields.Mutation,
    ...fixedPriceFields.Mutation,
    ...offerFields.Mutation,
    ...transferFields.Mutation,
    ...orderEditFields.Mutation, ...returnFields.Mutation, ...shipmentFields.Mutation,
    "shopPolicyUpdate",
    "segmentCreate", "segmentDelete", "segmentUpdate",
    "giftCardUpdate", "giftCardDeactivate", "collectionDelete",
    "locationAdd", "locationEdit", "locationActivate", "locationDeactivate",
    "customerAddressCreate", "customerAddressUpdate", "customerAddressDelete", "customerUpdateDefaultAddress",
    "customerAddTaxExemptions", "customerRemoveTaxExemptions", "customerReplaceTaxExemptions", "metafieldDefinitionCreate",
    "standardMetafieldDefinitionEnable", "metafieldDefinitionUpdate", "metafieldDefinitionDelete", "metafieldDefinitionPin", "metafieldDefinitionUnpin",
    "metafieldsDelete",
    "articleCreate", "articleUpdate", "articleDelete", "pageCreate", "pageUpdate", "pageDelete", "blogCreate", "blogUpdate", "blogDelete",
    "draftOrderBulkAddTags", "draftOrderBulkRemoveTags", "draftOrderBulkDelete",
    "draftOrderCalculate", "draftOrderCreateFromOrder", "draftOrderDuplicate", "draftOrderInvoicePreview",
    "draftOrderCreate", "draftOrderUpdate", "draftOrderDelete",
    "menuCreate", "menuUpdate", "menuDelete", "urlRedirectCreate", "urlRedirectUpdate", "urlRedirectDelete",
    "metaobjectCreate", "metaobjectUpdate", "metaobjectUpsert", "metaobjectDelete",
    "metaobjectDefinitionCreate", "metaobjectDefinitionUpdate", "metaobjectDefinitionDelete",
    "translationsRegister", "translationsRemove",
    "deliveryProfileCreate", "deliveryProfileUpdate", "deliveryProfileRemove",
    "productOptionsCreate", "productOptionUpdate", "productOptionsDelete", "productOptionsReorder",
    "inventoryBulkToggleActivation", "inventoryDeactivate",
    "shippingPackageDelete", "shippingPackageMakeDefault", "shippingPackageUpdate",
    "productCreate", "productUpdate", "productDelete", "productDuplicate", "collectionDuplicate", "collectionReorderProducts",
    "productReorderMedia", "productVariantAppendMedia", "productVariantDetachMedia",
    "productVariantsBulkCreate", "productVariantsBulkDelete", "productVariantsBulkReorder", "productVariantsBulkUpdate",
    "inventoryItemUpdate", "inventoryActivate",
    "inventorySetQuantities", "inventoryAdjustQuantities", "inventoryMoveQuantities", "tagsAdd", "tagsRemove",
    "orderOpen", "orderClose", "orderCancel", "orderUpdate", "orderMarkAsPaid", "orderCreateManualPayment", "refundCreate", "fulfillmentCreate",
    "customerCreate", "customerUpdate", "collectionCreate", "collectionUpdate",
    "discountCodeBasicCreate", "discountCodeBasicUpdate", "discountCodeActivate", "discountCodeDeactivate", "discountCodeDelete",
    "metafieldsSet", "fulfillmentOrderHold", "fulfillmentOrderReleaseHold",
    "webhookSubscriptionCreate", "webhookSubscriptionUpdate", "webhookSubscriptionDelete", "appUninstall",
    // CORE-SUB-1 phase 2: a contract is changed through a draft, which changes nothing until it is committed.
    "subscriptionContractUpdate", "subscriptionDraftUpdate", "subscriptionDraftLineAdd", "subscriptionDraftLineUpdate", "subscriptionDraftLineRemove",
    "subscriptionDraftDiscountCodeApply", "subscriptionDraftDiscountRemove", "subscriptionDraftCommit",
    // CORE-SUB-1 phase 3: billing. CORE-SUB-2: unskip.
    ...bulkCycleFields.Mutation,
    "subscriptionContractSetNextBillingDate", "subscriptionBillingCycleScheduleEdit", "subscriptionBillingCycleSkip", "subscriptionBillingCycleUnskip", "subscriptionBillingAttemptCreate",
    // CORE-SUB-2: a new contract, through a draft or in one call.
    "subscriptionContractFail", "subscriptionContractPause", "subscriptionContractActivate", "subscriptionContractCancel",
    "subscriptionContractCreate", "subscriptionContractAtomicCreate",
    // BULKCODE1: a code discount's extra codes, added and deleted in bulk.
    "discountRedeemCodeBulkAdd", "discountCodeRedeemCodeBulkDelete",
    // SUB-APP-OWNERSHIP2: an app's selling plan groups and the products and variants they are offered on.
    "sellingPlanGroupCreate", "sellingPlanGroupUpdate", "sellingPlanGroupDelete",
    "productJoinSellingPlanGroups", "productLeaveSellingPlanGroups", "productVariantJoinSellingPlanGroups", "productVariantLeaveSellingPlanGroups",
    "sellingPlanGroupAddProducts", "sellingPlanGroupRemoveProducts", "sellingPlanGroupAddProductVariants", "sellingPlanGroupRemoveProductVariants",
    // SHIPPING-S2B (db/0830): a 3PL registers a fulfillment service; a merchant submits a fulfillment order to it, which accepts or rejects it.
    "fulfillmentServiceCreate", "fulfillmentOrderSubmitFulfillmentRequest", "fulfillmentOrderAcceptFulfillmentRequest", "fulfillmentOrderRejectFulfillmentRequest",
    // T2 bulk operations (db/0894): a bulk query or mutation, its cancel, and the staged upload a bulk mutation reads.
    "bulkOperationRunQuery", "bulkOperationRunMutation", "bulkOperationCancel", "stagedUploadsCreate",
    // T2 fulfillment: a service is changed and removed, a merchant asks it to cancel, and it answers or closes the fulfillment order as incomplete.
    "fulfillmentServiceUpdate", "fulfillmentServiceDelete", "fulfillmentOrderSubmitCancellationRequest", "fulfillmentOrderAcceptCancellationRequest",
    "fulfillmentOrderRejectCancellationRequest", "fulfillmentOrderClose",
  ],
  // Apps: the installation the access token belongs to, and the webhook subscriptions that installation made.
  AppInstallation: ["id", "accessScopes", "app", "launchUrl", "uninstallUrl", "createdAt"],
  App: ["id", "apiKey", "title", "handle", "developerName", "embedded", "requestedAccessScopes", "installation"],
  AccessScope: ["handle", "description"],
  WebhookSubscription: [
    "id", "legacyResourceId", "apiVersion", "topic", "format", "includeFields", "metafieldNamespaces", "metafields", "endpoint", "callbackUrl", "uri", "filter", "name", "createdAt", "updatedAt",
  ],
  WebhookEventBridgeEndpoint: ["arn"],
  WebhookPubSubEndpoint: ["pubSubProject", "pubSubTopic"],
  Shop: [
    "metafield", "metafields",
    "shopPolicies",
    "id", "name", "email", "contactEmail", "myshopifyDomain", "primaryDomain", "url",
    "currencyCode", "currencyFormats", "ianaTimezone", "billingAddress", "description",
    "createdAt", "updatedAt",
  ],
  Domain: ["id", "host", "url", "sslEnabled", "createdAt", "localization", "marketWebPresence"],
  ShopAddress: [
    "address1", "address2", "city", "company", "country", "countryCodeV2",
    "formatted", "phone", "province", "provinceCode", "zip",
  ],
  ProductCompareAtPriceRange: ["minVariantCompareAtPrice", "maxVariantCompareAtPrice"],
  Product: [
    "category", "contextualPricing", "metafields", "combinedListingRole", "defaultCursor", "inCollection", "mediaCount", "compareAtPriceRange", "hasVariantsThatRequiresComponents", "productParents", "hasOutOfStockVariants", "translations",
    ...publicationFields.Publishable,
    "sellingPlanGroups", "sellingPlanGroupsCount",
    "id", "legacyResourceId", "handle", "title", "description", "descriptionHtml",
    "vendor", "productType", "tags", "status", "isGiftCard", "createdAt", "updatedAt", "publishedAt",
    "seo", "options", "variants", "variantsCount", "media", "featuredMedia", "collections",
    "totalInventory", "hasOnlyDefaultVariant", "tracksInventory", "priceRangeV2", "metafield",
  ],
  DeliveryProfile: [
    "id", "name", "default", "createdAt", "version", "productVariantsCount", "profileItems",
    "profileLocationGroups", "zoneCountryCount", "activeMethodDefinitionsCount",
  ],
  DeliveryProfileLocationGroup: ["locationGroup", "locationGroupZones"],
  DeliveryLocationGroup: ["id"],
  DeliveryZone: ["id", "name", "countries"],
  DeliveryCountry: ["code", "provinces"],
  DeliveryProvince: ["code"],
  DeliveryMethodDefinition: ["id", "name", "active", "rateProvider", "methodConditions"],
  DeliveryRateDefinition: ["id", "price"],
  DeliveryCondition: ["field", "operator", "conditionCriteria"],
  ProductOption: ["id", "name", "position", "values", "optionValues"],
  ProductOptionValue: ["id", "name", "hasVariants"],
  ProductVariantBarcode: ["value"],
  ProductVariant: [
    "contextualPricing", "metafields", "defaultCursor", "translations", "sellableOnlineQuantity", "requiresComponents", "productParents",
    "barcodes", "sellingPlanGroups", "sellingPlanGroupsCount",
    "id", "legacyResourceId", "title", "displayName", "sku", "barcode", "price", "compareAtPrice",
    "position", "taxable", "inventoryPolicy", "inventoryQuantity", "availableForSale",
    "selectedOptions", "inventoryItem", "image", "media", "product", "createdAt", "updatedAt", "metafield",
  ],
  Media: ["id", "alt", "mediaContentType", "status", "preview", "createdAt", "mediaErrors", "mediaWarnings"],
  MediaImage: ["originalSource", "fileErrors", "fileStatus", "id", "alt", "mediaContentType", "status", "image", "preview", "mimeType", "createdAt", "updatedAt", "mediaErrors", "mediaWarnings"],
  Video: ["filename", "originalSource", "fileErrors", "fileStatus", "id", "alt", "mediaContentType", "status", "preview", "sources", "createdAt", "updatedAt", "mediaErrors", "mediaWarnings"],
  ExternalVideo: ["fileErrors", "fileStatus", "id", "alt", "mediaContentType", "status", "preview", "embedUrl", "originUrl", "host", "createdAt", "updatedAt", "mediaErrors", "mediaWarnings"],
  Model3d: ["fileErrors", "fileStatus", "filename", "originalSource", "id", "alt", "mediaContentType", "status", "preview", "sources", "createdAt", "updatedAt", "mediaErrors", "mediaWarnings"],
  Image: ["id", "url", "originalSrc", "src", "altText", "width", "height", "createdAt"],
  MediaPreviewImage: ["image", "status"],
  Collection: [
    "translations", "createdAt", "hasProduct",
    "metafields",
    ...publicationFields.Publishable,
    "id", "legacyResourceId", "handle", "title", "description", "descriptionHtml",
    "sortOrder", "updatedAt", "image", "seo", "ruleSet", "products", "productsCount", "metafield",
  ],
  CollectionRuleSet: ["appliedDisjunctively", "rules"],
  CollectionRule: ["column", "relation", "condition"],
  Order: [
    "metafields",
    "paymentTerms", "paymentGatewayNames",
    ...returnFields.Order, "canMarkAsPaid", "capturable", "totalCapturableSet",
    "id", "legacyResourceId", "name", "email", "phone", "note", "tags", "currencyCode", "cartToken", "checkoutToken", "metafield",
    // Include order amounts in both the market and shop currencies, plus order risk.
    "presentmentCurrencyCode", "riskLevel",
    "displayFinancialStatus", "displayFulfillmentStatus", "cancelledAt", "cancelReason", "statusPageUrl",
    "closed", "closedAt", "createdAt", "processedAt", "updatedAt", "customAttributes",
    "shippingAddress", "billingAddress", "customer", "lineItems", "transactions",
    "fulfillments", "fulfillmentOrders", "refunds",
    "subtotalPriceSet", "taxesIncluded", "totalDiscountsSet", "totalShippingPriceSet", "totalTaxSet",
    "totalPriceSet", "totalRefundedSet", "currentTotalPriceSet", "currentSubtotalPriceSet",
    "discountCodes", "fullyPaid", "unpaid",
  ],
  LineItem: [
    "id", "name", "title", "variantTitle", "sku", "quantity", "currentQuantity", "unfulfilledQuantity",
    "nonFulfillableQuantity", "refundableQuantity",
    "requiresShipping", "taxable", "product", "variant",
    "originalUnitPriceSet", "originalTotalSet", "discountedUnitPriceSet", "discountedTotalSet",
    "totalDiscountSet", "customAttributes", "lineItemGroup",
  ],
  LineItemGroup: ["id", "title", "quantity", "productId", "variantId", "variantSku", "customAttributes"],
  TenderTransaction: ["amount", "createdAt", "id", "order", "paymentMethod", "processedAt", "remoteReference", "test"],
  OrderTransaction: [
    "authorizationExpiresAt", "manualPaymentGateway", "manuallyCapturable", "multiCapturable", "totalUnsettledSet", "paymentId",
    "id", "kind", "status", "gateway", "formattedGateway", "amountSet",
    "createdAt", "processedAt", "order", "parentTransaction", "test",
  ],
  Fulfillment: [
    ...shipmentFields.Fulfillment,
    "id", "legacyResourceId", "name", "status", "displayStatus", "createdAt", "updatedAt",
    "trackingInfo", "fulfillmentLineItems", "location", "order", "totalQuantity",
  ],
  FulfillmentLineItem: ["id", "lineItem", "quantity", "createdAt", "originalTotalSet", "discountedTotalSet"],
  FulfillmentOrder: [...shipmentFields.FulfillmentOrder, "id", "status", "requestStatus", "assignedLocation", "lineItems", "order", "createdAt", "updatedAt", "fulfillmentHolds"],
  // SHIPPING-S2B: a third-party fulfillment service and its own location. No permitsSkuSharing or inventory callbacks.
  FulfillmentService: ["id", "serviceName", "handle", "callbackUrl", "trackingSupport", "inventoryManagement", "fulfillmentOrdersOptIn", "requiresShippingMethod", "type", "location", "createdAt"],
  FulfillmentHold: ["id", "handle", "reason", "reasonNotes", "displayReason"],
  FulfillmentOrderAssignedLocation: ["location", "name", "address1", "address2", "city", "countryCode", "phone", "province", "zip"],
  FulfillmentOrderLineItem: ["id", "totalQuantity", "remainingQuantity", "lineItem", "variant", "sku", "productTitle", "variantTitle"],
  Refund: [
    "id", "legacyResourceId", "note", "createdAt", "updatedAt", "totalRefundedSet", "refundLineItems",
    "refundShippingLines", "orderAdjustments", "transactions", "order", "return",
  ],
  RefundLineItem: ["id", "lineItem", "quantity", "restockType", "subtotalSet", "totalTaxSet"],
  RefundShippingLine: ["id", "createdAt", "shippingLine", "subtotalAmountSet", "taxAmountSet"],
  ShippingLine: ["id", "title"],
  OrderAdjustment: ["id", "createdAt", "amountSet", "taxAmountSet", "reason"],
  Customer: [
    "metafield", "metafields",
    "id", "legacyResourceId", "firstName", "lastName", "displayName",
    "defaultEmailAddress", "defaultPhoneNumber", "email", "phone", "note", "tags",
    "taxExempt", "taxExemptions", "verifiedEmail", "state", "createdAt", "updatedAt",
    "defaultAddress", "addresses", "addressesV2", "orders", "numberOfOrders", "amountSpent",
    "emailMarketingConsent",
    // CORE-SUB-1: the customer's saved cards and subscription contracts.
    "paymentMethods", "subscriptionContracts",
  ],
  ...customerConsentFields,
  CustomerEmailMarketingConsentState: ["marketingState", "consentUpdatedAt"],
  PaymentTermsTemplate: ["id", "name", "translatedName", "description", "paymentTermsType", "dueInDays"],
  PaymentTerms: ["id", "paymentTermsName", "translatedName", "paymentTermsType", "dueInDays", "due", "overdue", "order", "draftOrder", "paymentSchedules"],
  PaymentSchedule: ["id", "paymentTerms", "createdAt", "issuedAt", "dueAt", "completedAt", "due", "balanceDue", "totalBalance"],
  PaymentReminderSendPayload: ["success", "userErrors"],
  PaymentReminderSendUserError: ["code", "field", "message"],
  PaymentTermsCreatePayload: ["paymentTerms", "userErrors"],
  PaymentTermsUpdatePayload: ["paymentTerms", "userErrors"],
  PaymentTermsDeletePayload: ["deletedId", "userErrors"],
  PaymentTermsCreateUserError: ["code", "field", "message"],
  PaymentTermsUpdateUserError: ["code", "field", "message"],
  PaymentTermsDeleteUserError: ["code", "field", "message"],
  WebPixel: ["id", "settings"],
  WebPixelInput: ["settings"],
  WebPixelCreatePayload: ["webPixel", "userErrors"],
  WebPixelUpdatePayload: ["webPixel", "userErrors"],
  WebPixelDeletePayload: ["deletedWebPixelId", "userErrors"],
  ErrorsWebPixelUserError: ["code", "field", "message"],
  MailingAddress: [
    "formattedArea", "createdAt", "coordinatesValidated",
    "id", "firstName", "lastName", "name", "company", "address1", "address2",
    "city", "province", "provinceCode", "country", "countryCodeV2", "zip", "phone", "formatted",
  ],
  InventoryItem: [
    "id", "legacyResourceId", "sku", "tracked", "requiresShipping", "createdAt", "updatedAt",
    "variants", "inventoryLevels", "inventoryLevel", "measurement", "unitCost", "countryCodeOfOrigin", "harmonizedSystemCode", "locationsCount",
    "countryHarmonizedSystemCodes", "provinceCodeOfOrigin", "duplicateSkuCount", "trackedEditable", "inventoryHistoryUrl",
  ],
  InventoryLevel: ["id", "isActive", "createdAt", "updatedAt", "location", "item", "quantities", "canDeactivate", "deactivationAlert"],
  InventoryAdjustmentGroup: ["id", "createdAt", "reason", "referenceDocumentUri", "changes"],
  InventoryChange: ["delta", "item", "ledgerDocumentUri", "location", "name", "quantityAfterChange"],
  ...locationFields,
  LocationAddress: ["address1", "address2", "city", "country", "countryCode", "phone", "province", "provinceCode", "zip", "formatted"],
  DiscountCodeNode: ["id", "codeDiscount", "createdAt"],
  DiscountCodeBasic: [
    "createdAt", "updatedAt", "tags", "title", "startsAt", "endsAt", "status", "usageLimit", "appliesOncePerCustomer", "asyncUsageCount",
    "codes", "codesCount", "combinesWith", "customerGets", "discountClasses", "minimumRequirement",
    // CORE-SUB-2 item 3: the cycles a code discounts on a subscription contract.
    "recurringCycleLimit",
  ],
  DiscountCustomerGets: ["value", "items", "appliesOnOneTimePurchase", "appliesOnSubscription"],
  DiscountPercentage: ["percentage"],
  DiscountAmount: ["amount", "appliesOnEachItem"],
  DiscountRedeemCode: ["id", "code", "asyncUsageCount"],
  DiscountRedeemCodeBulkCreation: ["id", "createdAt", "done", "codesCount", "importedCount", "failedCount", "codes", "discountCode"],
  DiscountRedeemCodeBulkCreationCode: ["code", "discountRedeemCode", "errors"],
  DiscountCombinesWith: ["orderDiscounts", "productDiscounts", "shippingDiscounts"],
  Metafield: ["id", "definition", "owner", "reference", "references", "translatable", "translations", "namespace", "key", "type", "value", "ownerType", "legacyResourceId", "compareDigest", "createdAt", "updatedAt", "sizeInBytes", "jsonValue"],
  // Contracts retain the agreed unit price. There are no scheduled price changes on native lines.
  SubscriptionContract: [
    "app",
    "id", "status", "nextBillingDate", "currencyCode", "createdAt", "updatedAt", "note", "customAttributes", "revisionId",
    "billingPolicy", "deliveryPolicy", "deliveryPrice", "deliveryMethod", "lastPaymentStatus", "lastBillingAttemptErrorType",
    "lineCount", "linesCount", "lines", "discounts", "customer", "originOrder", "orders", "billingAttempts",
    "customerPaymentMethod",
  ],
  SubscriptionLine: [
    "id", "title", "variantTitle", "sku", "quantity", "requiresShipping", "taxable", "currentPrice", "lineDiscountedPrice",
    "customAttributes", "discountAllocations", "productId", "variantId", "sellingPlanId", "sellingPlanName", "variantImage", "pricingPolicy",
  ],
  SubscriptionPricingPolicy: ["basePrice", "cycleDiscounts"],
  SubscriptionCyclePriceAdjustment: ["adjustmentType", "adjustmentValue", "afterCycle", "computedPrice"],
  SubscriptionBillingPolicy: ["interval", "intervalCount", "minCycles", "maxCycles", "anchors"],
  SubscriptionDeliveryPolicy: ["interval", "intervalCount", "anchors"],
  SubscriptionDeliveryMethodShipping: ["address", "shippingOption"],
  SubscriptionDeliveryMethodShippingOption: ["code", "description", "presentmentTitle", "title"],
  SubscriptionDeliveryMethodPickup: ["pickupOption"],
  SubscriptionDeliveryMethodPickupOption: ["title", "presentmentTitle"],
  SubscriptionDeliveryMethodLocalDelivery: ["address", "localDeliveryOption"],
  SubscriptionDeliveryMethodLocalDeliveryOption: ["title", "presentmentTitle"],
  // CORE-SUB-1 phase 2: a draft shows what the contract shows, plus the lines it adds and removes. No billing cycles and no delivery options.
  SubscriptionDraft: [
    "id", "status", "currencyCode", "note", "customAttributes", "nextBillingDate", "billingPolicy", "deliveryPolicy", "deliveryPrice", "deliveryMethod",
    "lines", "linesAdded", "linesRemoved", "discounts", "customer", "originalContract",
  ],
  // CORE-SUB-1 phase 3: an upcoming billing cycle. No edited contract (Archway has no per-cycle edits) and no attempts of its own.
  SubscriptionBillingCycle: ["billingAttemptExpectedDate", "cycleEndAt", "cycleIndex", "cycleStartAt", "edited", "skipped", "sourceContract", "status"],
  SubscriptionBillingAttempt: [
    "id", "idempotencyKey", "ready", "completedAt", "createdAt", "errorCode", "errorMessage", "order", "originTime",
    "nextActionUrl", "respectInventoryPolicy", "subscriptionContract", "paymentGroupId", "paymentSessionId",
  ],
  // CORE-SUB-1: a customer's saved card, from Stripe's payment method events. No mandates; no billing address.
  CustomerPaymentMethod: ["id", "createdAt", "customer", "instrument", "revokedAt", "revokedReason", "subscriptionContracts", "mandates"],
  PaymentMandateResource: ["id", "createdAt", "resourceId", "resourceType"],
  CustomerCreditCard: [
    "brand", "expiresSoon", "expiryMonth", "expiryYear", "firstDigits", "isRevocable", "lastDigits", "maskedNumber", "name", "source", "virtualLastDigits",
  ],
  OrderCancelPayload: ["job", "jobResult", "orderCancelUserErrors"],
  OrderCancelJobResult: ["id", "done", "status", "errors", "order"],
  OrderCancelUserError: ["field", "message", "code"],
  Job: ["id", "done", "query"],
  BulkOperation: ["id", "status", "errorCode", "type", "query", "objectCount", "rootObjectCount", "fileSize", "url", "partialDataUrl", "createdAt", "completedAt"],
  // SUB-APP-OWNERSHIP2: what Archway's groups hold. No group description, position, summary or translations; a plan has one fixed pricing policy and
  // recurring billing and delivery that are the same; no metafields, inventory policy or translations.
  SellingPlanGroup: [
    "summary",
    "id", "appId", "name", "merchantCode", "options", "createdAt", "sellingPlans",
    "products", "productsCount", "productVariants", "productVariantsCount", "appliesToProduct", "appliesToProductVariant", "appliesToProductVariants",
  ],
  SellingPlan: ["id", "name", "description", "options", "position", "category", "createdAt", "billingPolicy", "deliveryPolicy", "pricingPolicies"],
};

const UNION_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  TaxonomyCategoryAttribute: ["TaxonomyChoiceListAttribute"],
  MetafieldReference: ["Product", "ProductVariant", "Collection", "Article", "Page", "MediaImage", "Video", "GenericFile", "Metaobject"],
  DeliveryRateProvider: ["DeliveryRateDefinition"],
  DiscountItems: ["AllDiscountItems", "DiscountCollections", "DiscountProducts"],
  Discount: [
    "DiscountCodeBasic", "DiscountAutomaticBasic", "DiscountCodeFreeShipping", "DiscountAutomaticFreeShipping",
    "DiscountCodeBxgy", "DiscountAutomaticBxgy",
  ],
  DiscountShippingDestinationSelection: ["DiscountCountryAll", "DiscountCountries"],
  DiscountCustomerBuysValue: ["DiscountQuantity"],
  DiscountEffect: ["DiscountPercentage"],
  DiscountAutomatic: ["DiscountAutomaticBasic", "DiscountAutomaticFreeShipping", "DiscountAutomaticBxgy"],
  DiscountMinimumRequirement: ["DiscountMinimumQuantity", "DiscountMinimumSubtotal"],
  DiscountCode: ["DiscountCodeBasic", "DiscountCodeFreeShipping", "DiscountCodeBxgy"],
  DiscountCustomerGetsValue: ["DiscountPercentage", "DiscountAmount", "DiscountOnQuantity"],
  SubscriptionDeliveryMethod: ["SubscriptionDeliveryMethodShipping", "SubscriptionDeliveryMethodPickup", "SubscriptionDeliveryMethodLocalDelivery"],
  CustomerPaymentInstrument: ["CustomerCreditCard"],
  SellingPlanBillingPolicy: ["SellingPlanFixedBillingPolicy", "SellingPlanRecurringBillingPolicy"],
  SellingPlanDeliveryPolicy: ["SellingPlanFixedDeliveryPolicy", "SellingPlanRecurringDeliveryPolicy"],
  // Clients commonly select the base interface and both concrete fragments in one document.
  // Stored plans currently emit fixed adjustments only. Recurring adjustments still fail on input.
  SellingPlanPricingPolicy: ["SellingPlanFixedPricingPolicy", "SellingPlanRecurringPricingPolicy"],
};

/** Concrete types that must be kept whenever their interface (Media) is reachable. */
const EXTRA_INTERFACE_IMPLEMENTORS: Record<string, readonly string[]> = {
  File: ["MediaImage", "Video", "GenericFile", "ExternalVideo", "Model3d"],
  Publishable: ["Product", "Collection"],
  SegmentFilter: ["SegmentAssociationFilter", "SegmentEnumFilter", "SegmentFloatFilter", "SegmentIntegerFilter", "SegmentBooleanFilter", "SegmentDateFilter", "SegmentEventFilter", "SegmentStringFilter"],
  MarketRegion: ["MarketRegionCountry"],
  CalculatedDiscountApplication: ["CalculatedManualDiscountApplication"],
  ReturnLineItemType: ["ReturnLineItem"],
  Media: ["MediaImage", "Video", "ExternalVideo", "Model3d"],
};

const GOVERNANCE_CODES = [
  { name: "PENDING_APPROVAL", description: "Archway governance paused this write pending human approval.", isDeprecated: false, deprecationReason: null },
  { name: "GOVERNANCE_DENIED", description: "Archway governance denied this write.", isDeprecated: false, deprecationReason: null },
] as const;

function namedOf(ref: IntrospectionTypeRef): string {
  let cur: IntrospectionTypeRef | null | undefined = ref;
  while (cur && (cur.kind === "NON_NULL" || cur.kind === "LIST")) cur = cur.ofType;
  if (!cur || !cur.name) throw new Error(`Unnamed type ref: ${JSON.stringify(ref)}`);
  return cur.name;
}

function allowedFields(type: IntrospectionObjectType | IntrospectionInterfaceType): readonly IntrospectionField[] {
  // An offline snapshot can include deprecated inputs that regular introspection omits.
  // Filter before walking references so their legacy input types stay unreachable.
  return selectedFields(type).map((field) => ({
    ...field,
    args: field.args.filter((arg) => !arg.isDeprecated),
  }));
}

function selectedFields(type: IntrospectionObjectType | IntrospectionInterfaceType): readonly IntrospectionField[] {
  const allow = FIELD_ALLOWLIST[type.name];
  if (allow) {
    const allowed = new Set(allow);
    const out = type.fields.filter((f) => allowed.has(f.name));
    const missing = allow.filter((n) => !out.some((f) => f.name === n));
    if (missing.length) throw new Error(`Shopify schema ${type.name} is missing allowlisted fields: ${missing.join(", ")}`);
    return out.map((field) => type.name === "Order" && field.name === "statusPageUrl" && field.type.kind === "NON_NULL"
      ? { ...field, args: [], type: field.type.ofType }
      : field);
  }
  if (type.name.endsWith("Connection")) {
    return type.fields.filter((f) => f.name === "edges" || f.name === "nodes" || f.name === "pageInfo");
  }
  if (type.name.endsWith("Edge")) {
    return type.fields.filter((f) => f.name === "cursor" || f.name === "node");
  }
  return type.fields;
}

// Exclude unsupported writes before following input references, so validation rejects
// a mixed request as a whole instead of applying just the fields we understand.
const INPUT_ALLOWLIST: Record<string, readonly string[]> = {
  ...metafieldDefinitionInputs,
  DeliveryProfileInput: ["name", "variantsToAssociate", "variantsToDissociate", "locationGroupsToCreate", "locationGroupsToUpdate"],
  DeliveryProfileLocationGroupInput: ["id", "zonesToCreate"],
  DeliveryLocationGroupZoneInput: ["name", "countries", "methodDefinitionsToCreate"],
  DeliveryMethodDefinitionInput: ["name", "active", "rateDefinition", "weightConditionsToCreate", "priceConditionsToCreate"],
  DeliveryRateDefinitionInput: ["price"],
  OrderIdentifierInput: ["id"],
  ...locationInputs,
  ...automaticInputs,
  ...publicationInputs,
  PaymentCustomizationInput: ["functionHandle", "title", "enabled", "metafields"],
  DeliveryCustomizationInput: ["functionHandle", "title", "enabled", "metafields"],
  ValidationCreateInput: ["functionHandle", "title", "enable", "blockOnFailure", "metafields"],
  ValidationUpdateInput: ["title", "enable", "blockOnFailure", "metafields"],
  ...marketInputs,
  ContextualPricingContext: ["country"],
  ...offerInputs,
  ...transferInputs,
  ...returnInputs,
  ...shipmentInputs,
  ...giftCardInputs,
  ...editorialInputs,
  ...segmentMemberInputs,
  PaymentTermsCreateInput: ["paymentTermsTemplateId", "paymentSchedules"],
  PaymentTermsUpdateInput: ["paymentTermsId", "paymentTermsAttributes"],
  PaymentTermsInput: ["paymentTermsTemplateId", "paymentSchedules"],
  PaymentTermsDeleteInput: ["paymentTermsId"],
  PaymentScheduleInput: ["issuedAt", "dueAt"],
  OrderCancelRefundMethodInput: ["originalPaymentMethodsRefund", "storeCreditRefund"],
  OrderCancelStoreCreditRefundInput: ["expiresAt"],
  ...bulkCycleInputs,
  ...draftOrderInputs,
  MetaobjectAccessInput: ["storefront"],
  MetaobjectCapabilityCreateInput: ["publishable"],
  MetaobjectCapabilityUpdateInput: ["publishable"],
  MetaobjectCapabilityDataInput: ["publishable"],
  MetaobjectFieldDefinitionCreateInput: ["key", "type", "name", "description", "required", "validations", "capabilities"],
  MetaobjectFieldDefinitionUpdateInput: ["key", "name", "description", "required", "validations", "capabilities"],
  MetaobjectFieldDefinitionOperationInput: ["create", "update"],
  MetaobjectDefinitionUpdateInput: ["name", "description", "fieldDefinitions", "access", "displayNameKey", "capabilities"],
  MetaobjectUpdateInput: ["handle", "fields", "capabilities", "values"],
};

function supportedInputs(type: Extract<IntrospectionType, { kind: "INPUT_OBJECT" }>) {
  const fields = INPUT_ALLOWLIST[type.name];
  const active = type.inputFields.filter((field) => !field.isDeprecated);
  if (!fields) return active;
  const inputs = active.filter((field) => fields.includes(field.name));
  if (inputs.length !== fields.length) throw new Error(`Missing supported inputs on ${type.name}`);
  return inputs;
}

export function pruneIntrospection(full: IntrospectionQuery): { data: IntrospectionQuery } {
  const byName = new Map<string, IntrospectionType>();
  for (const t of full.__schema.types) byName.set(t.name, t);

  const visited = new Set<string>();
  const queue: string[] = [];
  const enqueue = (name: string) => {
    if (name.startsWith("__") || visited.has(name)) return;
    if (!byName.has(name)) throw new Error(`Referenced type ${name} not found in full schema`);
    visited.add(name);
    queue.push(name);
  };

  enqueue(full.__schema.queryType.name);
  if (full.__schema.mutationType) enqueue(full.__schema.mutationType.name);

  while (queue.length) {
    const name = queue.shift()!;
    const t = byName.get(name)!;
    if (t.kind === "OBJECT" || t.kind === "INTERFACE") {
      for (const f of allowedFields(t)) {
        enqueue(namedOf(f.type));
        for (const a of f.args) enqueue(namedOf(a.type));
      }
      if (name === "SellingPlanFixedPricingPolicy") enqueue("SellingPlanPricingPolicyBase");
      for (const impl of EXTRA_INTERFACE_IMPLEMENTORS[name] ?? []) enqueue(impl);
    } else if (t.kind === "INPUT_OBJECT") {
      for (const f of supportedInputs(t)) enqueue(namedOf(f.type));
    } else if (t.kind === "UNION") {
      for (const p of t.possibleTypes) {
        if (UNION_ALLOWLIST[name]?.includes(p.name) ?? true) enqueue(p.name);
      }
    }
  }

  // First pass: clone kept types with pruned field sets.
  const kept = new Map<string, IntrospectionType>();
  for (const t of full.__schema.types) {
    if (t.name.startsWith("__")) {
      kept.set(t.name, structuredClone(t));
      continue;
    }
    if (!visited.has(t.name)) continue;
    const copy = structuredClone(t);
    if ((t.kind === "OBJECT" || t.kind === "INTERFACE") && (copy.kind === "OBJECT" || copy.kind === "INTERFACE")) {
      Object.assign(copy, { fields: structuredClone(allowedFields(t) as IntrospectionField[]) });
    }
    if (copy.kind === "INPUT_OBJECT") Object.assign(copy, { inputFields: supportedInputs(copy) });
    if (copy.kind === "ENUM" && copy.name === "TranslatableResourceType") {
      Object.assign(copy, { enumValues: copy.enumValues.filter((v) => !v.isDeprecated) });
    }
    kept.set(copy.name, copy);
  }

  // Apply documented Archway governance extensions.
  const userError = kept.get("UserError") as IntrospectionObjectType | undefined;
  if (userError && !userError.fields.some((f) => f.name === "code")) {
    (userError.fields as IntrospectionField[]).push({
      name: "code",
      description: "Archway governance or validation error code (for example PENDING_APPROVAL or GOVERNANCE_DENIED).",
      args: [],
      type: { kind: "SCALAR", name: "String" },
      isDeprecated: false,
      deprecationReason: null,
    });
  }
  const transferErrorCodes = transferFields.Mutation.map((name) => name[0].toUpperCase() + name.slice(1) + "UserErrorCode");
  for (const enumName of [
    "CartTransformCreateUserErrorCode", "CartTransformDeleteUserErrorCode",
    "PaymentCustomizationErrorCode",
    "DeliveryCustomizationErrorCode",
    "ValidationUserErrorCode",
    "PaymentTermsCreateUserErrorCode", "PaymentTermsUpdateUserErrorCode", "PaymentTermsDeleteUserErrorCode", "PaymentReminderSendUserErrorCode",
    "SubscriptionBillingCycleBulkUserErrorCode",
    "ErrorsWebPixelUserErrorCode", "CustomerEmailMarketingConsentUpdateUserErrorCode", "CustomerSmsMarketingConsentErrorCode",
    ...transferErrorCodes, "MarketUserErrorCode", "PriceListPriceUserErrorCode", "PriceListFixedPricesByProductBulkUpdateUserErrorCode", "ChannelUpdateUserErrorCode", "PublicationUserErrorCode",
    "ArticleCreateUserErrorCode", "ArticleUpdateUserErrorCode", "ArticleDeleteUserErrorCode", "PageCreateUserErrorCode", "PageUpdateUserErrorCode", "PageDeleteUserErrorCode", "BlogCreateUserErrorCode", "BlogUpdateUserErrorCode", "BlogDeleteUserErrorCode",
    "MetafieldDefinitionCreateUserErrorCode", "MetafieldDefinitionUpdateUserErrorCode", "MetafieldDefinitionDeleteUserErrorCode",
    "MetafieldDefinitionPinUserErrorCode", "MetafieldDefinitionUnpinUserErrorCode", "StandardMetafieldDefinitionEnableUserErrorCode",
    "LocationAddUserErrorCode", "LocationEditUserErrorCode", "LocationActivateUserErrorCode", "LocationDeactivateUserErrorCode",
    "OrderCancelUserErrorCode", "OrderCreateManualPaymentOrderCreateManualPaymentErrorCode",
    "OrderEditAddShippingLineUserErrorCode", "OrderEditRemoveShippingLineUserErrorCode", "OrderEditUpdateShippingLineUserErrorCode",
    "OrderEditRemoveDiscountUserErrorCode", "OrderEditUpdateDiscountUserErrorCode",
    "ReturnErrorCode", "FulfillmentOrderMoveFulfillmentOrderMoveUserErrorCode", "FulfillmentOrderRescheduleUserErrorCode",
    "ShopPolicyErrorCode", "GiftCardDeactivateUserErrorCode",
    "MenuCreateUserErrorCode", "MenuUpdateUserErrorCode", "MenuDeleteUserErrorCode", "UrlRedirectErrorCode",
    "InventoryAdjustQuantitiesUserErrorCode", "InventoryMoveQuantitiesUserErrorCode",
    "InventoryBulkToggleActivationUserErrorCode", "ProductOptionUpdateUserErrorCode", "ProductOptionsCreateUserErrorCode",
    "ProductOptionsDeleteUserErrorCode", "ProductOptionsReorderUserErrorCode",
    "MediaUserErrorCode", "ProductVariantsBulkCreateUserErrorCode", "ProductVariantsBulkDeleteUserErrorCode", "ProductVariantsBulkReorderUserErrorCode",
    "CollectionDuplicateUserErrorCode", "CollectionReorderProductsUserErrorCode", "ProductVariantsBulkUpdateUserErrorCode", "InventorySetQuantitiesUserErrorCode",
    "DiscountErrorCode", "MetafieldsSetUserErrorCode", "FulfillmentOrderHoldUserErrorCode", "FulfillmentOrderReleaseHoldUserErrorCode",
    "MetaobjectUserErrorCode", "TranslationErrorCode", "SubscriptionContractStatusUpdateErrorCode",
    "SubscriptionDraftErrorCode", "SellingPlanGroupUserErrorCode", "BulkOperationUserErrorCode", "BulkMutationErrorCode",
  ]) {
    const e = kept.get(enumName) as IntrospectionEnumType | undefined;
    if (!e) throw new Error(`Expected enum ${enumName} in pruned schema`);
    for (const extra of GOVERNANCE_CODES) {
      if (!e.enumValues.some((v) => v.name === extra.name)) {
        (e.enumValues as unknown as typeof GOVERNANCE_CODES[number][]).push({ ...extra });
      }
    }
  }
  for (const enumName of [...transferErrorCodes, "OrderCreateManualPaymentOrderCreateManualPaymentErrorCode", "FulfillmentOrderHoldUserErrorCode", "FulfillmentOrderReleaseHoldUserErrorCode", "FulfillmentOrderMoveFulfillmentOrderMoveUserErrorCode", "FulfillmentOrderRescheduleUserErrorCode"]) {
    const e = kept.get(enumName) as IntrospectionEnumType;
    (e.enumValues as IntrospectionEnumType["enumValues"][number][]).push({
      name: "INVALID", description: "Archway refused an invalid or unsupported input.", isDeprecated: false, deprecationReason: null,
    });
  }

  // Reconcile interfaces and possibleTypes so every object only claims interfaces that were kept and whose kept fields it satisfies.
  const interfaceFieldNames = new Map<string, Set<string>>();
  for (const t of kept.values()) {
    if (t.kind === "INTERFACE" && !t.name.startsWith("__")) {
      interfaceFieldNames.set(t.name, new Set(t.fields.map((f) => f.name)));
    }
  }

  const implsByInterface = new Map<string, { kind: "OBJECT"; name: string }[]>();
  for (const name of interfaceFieldNames.keys()) implsByInterface.set(name, []);

  for (const t of kept.values()) {
    if (t.kind !== "OBJECT" || t.name.startsWith("__")) continue;
    const objFields = new Set(t.fields.map((f) => f.name));
    const validIfaces = (t.interfaces ?? []).filter((ref) => {
      const needed = interfaceFieldNames.get(ref.name);
      return needed !== undefined && [...needed].every((fn) => objFields.has(fn));
    });
    Object.assign(t, { interfaces: validIfaces });
    for (const ref of validIfaces) {
      implsByInterface.get(ref.name)!.push({ kind: "OBJECT", name: t.name });
    }
  }

  for (const t of kept.values()) {
    if (t.kind === "INTERFACE" && !t.name.startsWith("__")) {
      const updates: Record<string, unknown> = { possibleTypes: implsByInterface.get(t.name) ?? [] };
      if (t.interfaces) {
        const selfFields = interfaceFieldNames.get(t.name)!;
        updates.interfaces = t.interfaces.filter((ref) => {
          const needed = interfaceFieldNames.get(ref.name);
          return needed !== undefined && [...needed].every((fn) => selfFields.has(fn));
        });
      }
      Object.assign(t, updates);
    } else if (t.kind === "UNION") {
      Object.assign(t, { possibleTypes: t.possibleTypes.filter((p) => kept.has(p.name) && (UNION_ALLOWLIST[t.name]?.includes(p.name) ?? true)) });
    }
  }

  // Keep standard directives and the inventory request key directive.
  const directives = full.__schema.directives.filter((d) =>
    ["include", "skip", "deprecated", "specifiedBy", "oneOf", "idempotent"].includes(d.name)
    && d.args.every((a) => kept.has(namedOf(a.type))),
  );

  // Strip all descriptions and custom deprecation reasons so committed schema artifacts carry zero upstream prose.
  const stripDescriptions = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(stripDescriptions);
    if (node && typeof node === "object") {
      const obj = node as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (k === "description") out[k] = null;
        else if (k === "deprecationReason") out[k] = obj.isDeprecated === true ? DEFAULT_DEPRECATION_REASON : null;
        else out[k] = stripDescriptions(v);
      }
      return out;
    }
    return node;
  };

  const pruned: IntrospectionQuery = stripDescriptions({
    __schema: {
      queryType: full.__schema.queryType,
      mutationType: full.__schema.mutationType,
      subscriptionType: null,
      types: [...kept.values()],
      directives,
    },
  }) as IntrospectionQuery;

  // Verify the pruned schema builds and passes full GraphQL schema validation cleanly.
  const schema = buildClientSchema(pruned);
  const errors = validateSchema(schema);
  if (errors.length) {
    throw new Error(`Pruned schema failed validation:\n${errors.map((e) => e.message).join("\n")}`);
  }
  return { data: pruned };
}

export function introspectionToSdl(query: IntrospectionQuery): string {
  return `${printSchema(buildClientSchema(query))}\n`;
}

async function fetchFullIntrospection(): Promise<IntrospectionQuery> {
  const query = getIntrospectionQuery({ inputValueDeprecation: true, specifiedByUrl: false, schemaDescription: false });
  const res = await fetch(PROXY_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query }),
  });
  if (!res.ok) throw new Error(`Shopify proxy returned HTTP ${res.status}`);
  const body = (await res.json()) as { data?: IntrospectionQuery; errors?: unknown[] };
  if (body.errors?.length || !body.data) throw new Error(`Introspection failed: ${JSON.stringify(body.errors)}`);
  return body.data;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const inputPath = flag("--input");
  const outputPath = flag("--output") ?? DEFAULT_OUTPUT;
  const check = args.includes("--check");

  const raw = inputPath
    ? (JSON.parse(readFileSync(inputPath, "utf8")) as { data?: IntrospectionQuery } & Partial<IntrospectionQuery>)
    : { data: await fetchFullIntrospection() };
  const full = raw.data ?? (raw as IntrospectionQuery);
  const result = pruneIntrospection(full);
  const serialized = outputPath.endsWith(".json") ? `${JSON.stringify(result, null, 2)}\n` : introspectionToSdl(result.data);

  if (check) {
    const existing = readFileSync(outputPath, "utf8");
    if (existing !== serialized) {
      console.error(`${outputPath} is out of date; rerun scripts/generate-admin-graphql-schema.ts`);
      process.exit(1);
    }
    console.log(`${outputPath} matches generated output (${result.data.__schema.types.length} types, ${serialized.length} bytes)`);
  } else {
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, serialized, "utf8");
    console.log(`wrote ${outputPath} (${result.data.__schema.types.length} types, ${serialized.length} bytes)`);
  }
}
