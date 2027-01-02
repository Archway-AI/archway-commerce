// What an access token may touch in the Admin GraphQL API. A staff or agent key has no Shopify scopes and is not checked here (governance decides
// for it). An app's token carries the scopes it was granted (cut to the signed-in person's rights for an online token), and every field it asks for
// is checked against this table before the field runs:
//
//   - a field that returns an object type needs that type's scopes (TYPE_NEEDS): `order { customer { email } }` needs read_customers as well as read_orders;
//   - a mutation needs the scopes of MUTATION_NEEDS; the fields of its payload are checked like any other field (an app that may only write fulfillments
//     may not read the order a fulfillment belongs to);
//   - node(id) and nodes(ids) need the scopes of the id's type; tagsAdd and tagsRemove those of the tagged resource's type; metafieldsSet those of every
//     owner type in its batch (METAFIELD_WRITERS: an order's and a product's together need write_orders and write_products).
//
// A denied field answers Shopify's ACCESS_DENIED error at its own path and null in its place, and the rest of the query runs (the response is HTTP 200).
// The error's wording and its extensions are the ones Shopify sends (shopify.dev, "Manage access scopes", troubleshooting ACCESS_DENIED).
// A scope list is "any of": the field opens when the token holds one of them. A write scope grants its read scope (scopes.ts `expand`).
import { GraphQLError, getNamedType, isObjectType } from "graphql";
import type { GraphQLField, GraphQLSchema } from "graphql";
import { parseAdminGid } from "../admin-graphql/gids.ts";
import { FULFILLMENT_ORDER_WRITE_SCOPES, MERCHANT_ROUTING_SCOPES, PLAN_MEMBERSHIP_SCOPES, satisfies } from "./scopes.ts";

export const ACCESS_SCOPES_DOC = "https://shopify.dev/api/usage/access-scopes";

const CONTENT = ["read_content", "read_online_store_pages"] as const;
const WRITE_CONTENT = ["write_content", "write_online_store_pages"] as const;
const DRAFT_ORDERS = ["read_draft_orders"] as const;
const NAVIGATION = ["read_online_store_navigation"] as const;
const WRITE_NAVIGATION = ["write_online_store_navigation"] as const;
const SHIPPING = ["read_shipping"] as const;
const PRODUCTS = ["read_products"] as const;
const CUSTOMERS = ["read_customers"] as const;
const PUBLICATIONS = ["read_publications"] as const;
const MARKETS = ["read_markets"] as const;
const DISCOUNTS = ["read_discounts"] as const;
const ORDER_EDITS = ["read_order_edits"] as const;
const RETURNS = ["read_returns"] as const;
const ORDERS = ["read_orders"] as const;
const FULFILLMENT_ORDERS = ["read_assigned_fulfillment_orders", "read_merchant_managed_fulfillment_orders", "read_third_party_fulfillment_orders"] as const;
/** A fulfillment is read with read_orders, and is what fulfillmentCreate returns to an app that holds only a fulfillment order scope. */
const FULFILLMENTS = [...ORDERS, ...FULFILLMENT_ORDERS] as const;
const INVENTORY = ["read_inventory"] as const;
const INVENTORY_ITEM = ["read_inventory", "read_products"] as const;
const LOCATIONS = ["read_locations", "read_inventory"] as const;
const METAOBJECTS = ["read_metaobjects"] as const;
const DEFINITIONS = ["read_metaobject_definitions"] as const;
const SUBSCRIPTIONS = ["read_own_subscription_contracts"] as const;
const PAYMENT_METHODS = ["read_customer_payment_methods"] as const;
/** Shopify's selling plan group reads: read_products, or read_purchase_options for an app that reads only purchase options. */
const PURCHASE_OPTIONS = ["read_products", "read_purchase_options"] as const;
const OPEN: readonly string[] = [];

/** The scopes an object type needs, or [] for a type any token may read. Every object type of the schema is listed (guard.test.ts checks). */
export const TYPE_NEEDS: Readonly<Record<string, readonly string[]>> = {
  StandardMetafieldDefinitionTemplate: OPEN, StandardMetafieldDefinitionEnableUserError: OPEN,
  MetafieldDefinitionConstraints: OPEN, MetafieldDefinitionConstraintValue: OPEN,
  MetafieldDefinition: OPEN, MetafieldIdentifier: OPEN, MetafieldDefinitionIdentifier: OPEN, MetafieldAccess: OPEN,
  MetafieldCapabilities: OPEN, MetafieldCapabilityCartToOrderCopyable: OPEN, MetafieldCapabilityUniqueValues: OPEN,
  MetafieldDefinitionCreateUserError: OPEN, MetafieldDefinitionDeleteUserError: OPEN, MetafieldDefinitionPinUserError: OPEN,
  MetafieldDefinitionUnpinUserError: OPEN, MetafieldDefinitionUpdateUserError: OPEN,
  LocationAddUserError: OPEN, LocationEditUserError: OPEN, LocationActivateUserError: OPEN, LocationDeactivateUserError: OPEN,
  ShopPolicy: ["read_legal_policies"], ShopPolicyUserError: OPEN,
  InventoryProperties: INVENTORY, InventoryQuantityName: INVENTORY,
  CustomerSegmentMember: CUSTOMERS, CustomerSegmentMemberConnection: CUSTOMERS, SegmentMembershipResponse: CUSTOMERS,
  SegmentMembership: CUSTOMERS, SegmentStatistics: CUSTOMERS, SegmentAttributeStatistics: CUSTOMERS, SegmentValue: CUSTOMERS,
  SegmentBooleanFilter: CUSTOMERS, SegmentDateFilter: CUSTOMERS, SegmentStringFilter: CUSTOMERS,
  SegmentEventFilter: CUSTOMERS, SegmentEventFilterParameter: CUSTOMERS,
  SegmentFilter: CUSTOMERS, SegmentAssociationFilter: CUSTOMERS, SegmentEnumFilter: CUSTOMERS,
  SavedSearch: OPEN, SearchFilter: OPEN,
  SegmentFloatFilter: CUSTOMERS, SegmentIntegerFilter: CUSTOMERS, Segment: CUSTOMERS, Locale: ["read_locales"],
  GiftCard: ["read_gift_cards"], GiftCardDeactivateUserError: OPEN,
  Page: CONTENT, Blog: CONTENT, Article: CONTENT, ArticleAuthor: CONTENT,
  ArticleCreateUserError: OPEN, ArticleUpdateUserError: OPEN, ArticleDeleteUserError: OPEN, PageCreateUserError: OPEN, PageUpdateUserError: OPEN, PageDeleteUserError: OPEN, BlogCreateUserError: OPEN, BlogUpdateUserError: OPEN, BlogDeleteUserError: OPEN,
  Menu: NAVIGATION, MenuItem: NAVIGATION, UrlRedirect: NAVIGATION,
  MenuCreateUserError: OPEN, MenuUpdateUserError: OPEN, MenuDeleteUserError: OPEN, UrlRedirectUserError: OPEN,
  CalculatedDraftOrder: DRAFT_ORDERS, CalculatedDraftOrderLineItem: DRAFT_ORDERS,
  PickupInStoreLocation: DRAFT_ORDERS, DraftOrderAvailableDeliveryOptions: DRAFT_ORDERS, DraftOrderShippingRate: DRAFT_ORDERS, ShippingRate: DRAFT_ORDERS,
  DraftOrder: DRAFT_ORDERS, DraftOrderLineItem: DRAFT_ORDERS, DraftOrderAppliedDiscount: DRAFT_ORDERS,
  // products
  ProductVariantBarcode: PRODUCTS,
  DeliveryProfile: SHIPPING, DeliveryProfileItem: SHIPPING, DeliveryProfileLocationGroup: SHIPPING,
  DeliveryLocationGroup: SHIPPING, DeliveryLocationGroupZone: SHIPPING, DeliveryZone: SHIPPING,
  DeliveryCountry: SHIPPING, DeliveryCountryCodeOrRestOfWorld: SHIPPING, DeliveryProvince: SHIPPING,
  DeliveryMethodDefinition: SHIPPING, DeliveryMethodDefinitionCounts: SHIPPING, DeliveryCondition: SHIPPING, DeliveryRateDefinition: SHIPPING,
  ProductDeleteOperation: PRODUCTS, ProductDuplicateOperation: PRODUCTS,
  Taxonomy: OPEN, TaxonomyCategory: OPEN, TaxonomyChoiceListAttribute: OPEN, TaxonomyValue: OPEN,
  Product: PRODUCTS, ProductVariant: PRODUCTS, ProductOption: PRODUCTS, ProductOptionValue: PRODUCTS, ProductPriceRangeV2: PRODUCTS, ProductCompareAtPriceRange: PRODUCTS,
  Collection: PRODUCTS, CollectionRuleSet: PRODUCTS, CollectionRule: PRODUCTS,
  Metafield: OPEN, GenericFile: ["read_files"], FileError: OPEN, FilesUserError: OPEN,
  MediaImageOriginalSource: OPEN, MetaobjectThumbnail: OPEN, MediaImage: PRODUCTS, Video: PRODUCTS, ExternalVideo: PRODUCTS, Model3d: PRODUCTS, Model3dSource: PRODUCTS, VideoSource: PRODUCTS,
  MediaPreviewImage: PRODUCTS, MediaError: PRODUCTS, MediaWarning: PRODUCTS,
  // customers
  CustomerSmsMarketingConsent: CUSTOMERS,
  CustomerEmailMarketingConsentUpdateUserError: OPEN, CustomerSmsMarketingConsentError: OPEN,
  Customer: CUSTOMERS, CustomerEmailAddress: CUSTOMERS, CustomerPhoneNumber: CUSTOMERS, CustomerEmailMarketingConsentState: CUSTOMERS,
  // orders
  AbandonedCheckout: ORDERS, AbandonedCheckoutLineItem: ORDERS, AbandonedCheckoutLineItemComponent: ORDERS,
  OrderCancelJobResult: ORDERS, OrderCancelUserError: OPEN,
  Order: ORDERS, LineItem: ORDERS, LineItemGroup: ORDERS, OrderTransaction: ORDERS, TenderTransaction: ORDERS, Refund: ORDERS, RefundLineItem: ORDERS, RefundShippingLine: ORDERS, ShippingLine: ORDERS, OrderAdjustment: ORDERS,
  ReturnPolicyProfile: ["read_legal_policies"], ReturnPoliciesReturnRules: ["read_legal_policies"],
  CalculatedOrder: ORDER_EDITS, CalculatedLineItem: ORDER_EDITS, CalculatedShippingLine: ORDER_EDITS,
  CalculatedManualDiscountApplication: ORDER_EDITS, OrderEditSession: ORDER_EDITS, CalculatedDiscountApplication: ORDER_EDITS, OrderStagedChangeAddLineItemDiscount: ORDER_EDITS,
  TransactionVoidUserError: OPEN,
  OrderCreateManualPaymentOrderCreateManualPaymentError: OPEN,
  OrderEditAddShippingLineUserError: OPEN, OrderEditRemoveShippingLineUserError: OPEN, OrderEditUpdateShippingLineUserError: OPEN,
  OrderEditUpdateDiscountUserError: OPEN, OrderEditRemoveDiscountUserError: OPEN,
  Return: RETURNS, ReturnLineItem: RETURNS, ReturnLineItemType: RETURNS, ReturnDecline: RETURNS, ReturnReasonDefinition: RETURNS,
  CalculatedReturn: RETURNS, CalculatedReturnLineItem: RETURNS, CalculatedRestockingFee: RETURNS,
  CalculatedReturnShippingFee: RETURNS, ReturnShippingFee: RETURNS, RestockingFee: RETURNS,
  ReturnableFulfillment: RETURNS, ReturnableFulfillmentLineItem: RETURNS, ReturnUserError: OPEN,
  ReverseFulfillmentOrder: RETURNS, ReverseFulfillmentOrderLineItem: RETURNS,
  ReverseFulfillmentOrderDisposition: RETURNS, ReverseFulfillmentOrderThirdPartyConfirmation: RETURNS,
  ReverseDelivery: RETURNS, ReverseDeliveryLineItem: RETURNS, ReverseDeliveryShippingDeliverable: RETURNS,
  ReverseDeliveryTrackingV2: RETURNS, ReverseDeliveryLabelV2: RETURNS,
  FulfillmentEvent: ["read_fulfillments", ...FULFILLMENTS],
  FulfillmentOrderMoveFulfillmentOrderMoveUserError: OPEN, FulfillmentOrderRescheduleUserError: OPEN,
  Fulfillment: FULFILLMENTS, FulfillmentLineItem: FULFILLMENTS, FulfillmentTrackingInfo: FULFILLMENTS,
  FulfillmentOrder: FULFILLMENT_ORDERS, FulfillmentOrderLineItem: FULFILLMENT_ORDERS, FulfillmentOrderAssignedLocation: FULFILLMENT_ORDERS,
  FulfillmentHold: FULFILLMENT_ORDERS,
  // A fulfilment service (db/0830): Shopify's read_fulfillments.
  FulfillmentService: ["read_fulfillments"],
  AllDiscountItems: DISCOUNTS, DiscountCollections: DISCOUNTS, DiscountProducts: DISCOUNTS,
  Publication: PUBLICATIONS, Channel: PUBLICATIONS, Publishable: PRODUCTS,
  CartTransform: ["read_cart_transforms"], CartTransformCreateUserError: OPEN, CartTransformDeleteUserError: OPEN,
  PaymentCustomization: ["read_payment_customizations"], PaymentCustomizationError: OPEN,
  DeliveryCustomization: ["read_delivery_customizations"], DeliveryCustomizationError: OPEN,
  Validation: ["read_validations"], ValidationUserError: OPEN,
  ShopifyFunction: OPEN, FunctionsAppBridge: OPEN, FunctionsErrorHistory: OPEN,
  Catalog: PRODUCTS, MarketCatalog: PRODUCTS, PriceList: PRODUCTS, PriceListAdjustment: PRODUCTS,
  PriceListParent: PRODUCTS, PriceListAdjustmentSettings: PRODUCTS, PriceListPrice: PRODUCTS, PriceListPriceUserError: OPEN, PriceListFixedPricesByProductBulkUpdateUserError: OPEN,
  ProductContextualPricing: PRODUCTS, ProductVariantContextualPricing: PRODUCTS, QuantityRule: PRODUCTS,
  QuantityPriceBreak: PRODUCTS, PricingAuditTrail: PRODUCTS, AuditTrailAdjustment: PRODUCTS,
  MarketRelationship: MARKETS, MarketRelationshipsStatus: MARKETS, MarketWebPresenceRootUrl: MARKETS, DomainLocalization: MARKETS,
  MarketWebPresence: MARKETS, Market: MARKETS, MarketRegion: MARKETS, MarketRegionCountry: MARKETS, MarketConditions: MARKETS,
  RegionsCondition: MARKETS, MarketCurrencySettings: MARKETS, MarketPriceInclusions: MARKETS, CurrencySetting: MARKETS,
  MarketsResolvedValues: MARKETS, ResolvedPriceInclusivity: MARKETS, MarketUserError: OPEN,
  DiscountCodeFreeShipping: DISCOUNTS, DiscountAutomaticFreeShipping: DISCOUNTS,
  DiscountCodeBxgy: DISCOUNTS, DiscountAutomaticBxgy: DISCOUNTS, DiscountCustomerBuys: DISCOUNTS,
  DiscountCountryAll: DISCOUNTS, DiscountCountries: DISCOUNTS, DiscountQuantity: DISCOUNTS, DiscountOnQuantity: DISCOUNTS,
  DiscountNode: DISCOUNTS, DiscountAutomaticNode: DISCOUNTS, DiscountAutomaticBasic: DISCOUNTS,
  DiscountMinimumQuantity: DISCOUNTS, DiscountMinimumSubtotal: DISCOUNTS,
  DiscountCodeNode: DISCOUNTS, DiscountCodeBasic: DISCOUNTS, DiscountRedeemCode: DISCOUNTS, DiscountCombinesWith: DISCOUNTS,
  DiscountCustomerGets: DISCOUNTS, DiscountPercentage: DISCOUNTS, DiscountAmount: DISCOUNTS,
  DiscountRedeemCodeBulkCreation: DISCOUNTS, DiscountRedeemCodeBulkCreationCode: DISCOUNTS, DiscountUserError: OPEN,
  // inventory and locations
  InventoryPurchaseOrder: ["read_inventory_purchase_orders"], InventoryPurchaseOrderLineItem: ["read_inventory_purchase_orders"],
  InventorySupplierSnapshot: ["read_inventory_purchase_orders"],
  InventoryTransferLineItemUpdate: ["read_inventory_transfers"],
  InventoryTransfer: ["read_inventory_transfers"], InventoryTransferLineItem: ["read_inventory_transfers"],
  LocationSnapshot: ["read_inventory_transfers"], InventoryShipmentTracking: ["read_inventory_shipments"],
  InventoryShipment: ["read_inventory_shipments"], InventoryShipmentLineItem: ["read_inventory_shipments"],
  InventoryTransferCreateUserError: OPEN, InventoryTransferDuplicateUserError: OPEN, InventoryTransferEditUserError: OPEN,
  InventoryTransferSetItemsUserError: OPEN, InventoryTransferRemoveItemsUserError: OPEN,
  InventoryTransferCancelUserError: OPEN, InventoryTransferDeleteUserError: OPEN,
  InventoryShipmentAddItemsUserError: OPEN, InventoryShipmentRemoveItemsUserError: OPEN,
  InventoryShipmentUpdateItemQuantitiesUserError: OPEN, InventoryShipmentDeleteUserError: OPEN,
  InventoryShipmentSetTrackingUserError: OPEN, InventoryShipmentSetBarcodeUserError: OPEN,
  InventoryShipmentCreateInTransitUserError: OPEN,
  InventoryShipmentCreateUserError: OPEN, InventoryShipmentMarkInTransitUserError: OPEN, InventoryShipmentReceiveUserError: OPEN,
  EditableProperty: INVENTORY_ITEM, CountryHarmonizedSystemCode: INVENTORY_ITEM,
  InventoryItem: INVENTORY_ITEM, InventoryItemMeasurement: INVENTORY_ITEM, InventoryLevel: INVENTORY_ITEM, InventoryQuantity: INVENTORY,
  InventoryAdjustmentGroup: INVENTORY, InventoryChange: INVENTORY,
  Location: LOCATIONS, LocationAddress: LOCATIONS,
  // subscription contracts (CORE-SUB-1)
  SubscriptionBillingCycleBulkUserError: OPEN,
  SubscriptionContractStatusUpdateUserError: OPEN,
  SubscriptionContract: SUBSCRIPTIONS, SubscriptionLine: SUBSCRIPTIONS, SubscriptionBillingAttempt: SUBSCRIPTIONS, SubscriptionDraft: SUBSCRIPTIONS, SubscriptionBillingCycle: SUBSCRIPTIONS,
  SubscriptionBillingPolicy: SUBSCRIPTIONS, SubscriptionDeliveryPolicy: SUBSCRIPTIONS, SellingPlanAnchor: SUBSCRIPTIONS,
  SubscriptionPricingPolicy: SUBSCRIPTIONS, SubscriptionCyclePriceAdjustment: SUBSCRIPTIONS,
  SubscriptionDeliveryMethodShipping: SUBSCRIPTIONS, SubscriptionDeliveryMethodShippingOption: SUBSCRIPTIONS,
  SubscriptionDeliveryMethodPickup: SUBSCRIPTIONS, SubscriptionDeliveryMethodPickupOption: SUBSCRIPTIONS,
  SubscriptionDeliveryMethodLocalDelivery: SUBSCRIPTIONS, SubscriptionDeliveryMethodLocalDeliveryOption: SUBSCRIPTIONS,
  SubscriptionManualDiscount: SUBSCRIPTIONS, SubscriptionAppliedCodeDiscount: SUBSCRIPTIONS, SubscriptionDiscountAllocation: SUBSCRIPTIONS,
  SubscriptionDiscountEntitledLines: SUBSCRIPTIONS, SubscriptionDiscountFixedAmountValue: SUBSCRIPTIONS, SubscriptionDiscountPercentageValue: SUBSCRIPTIONS,
  // selling plan groups (SUB-APP-OWNERSHIP2). A group's products and variants are read with read_products, as anywhere else.
  SellingPlanGroup: PURCHASE_OPTIONS, SellingPlan: PURCHASE_OPTIONS, SellingPlanRecurringBillingPolicy: PURCHASE_OPTIONS,
  SellingPlanRecurringDeliveryPolicy: PURCHASE_OPTIONS, SellingPlanFixedPricingPolicy: PURCHASE_OPTIONS, SellingPlanPricingPolicyPercentageValue: PURCHASE_OPTIONS,
  SellingPlanRecurringPricingPolicy: PURCHASE_OPTIONS,
  SellingPlanFixedBillingPolicy: PURCHASE_OPTIONS, SellingPlanFixedDeliveryPolicy: PURCHASE_OPTIONS, SellingPlanCheckoutCharge: PURCHASE_OPTIONS,
  SellingPlanCheckoutChargePercentageValue: PURCHASE_OPTIONS,
  SellingPlanGroupUserError: OPEN,
  // customer payment methods (CORE-SUB-1)
  PaymentTerms: ["read_payment_terms"], PaymentSchedule: ["read_payment_terms"], PaymentTermsTemplate: OPEN,
  PaymentReminderSendUserError: OPEN,
  PaymentTermsCreateUserError: OPEN, PaymentTermsUpdateUserError: OPEN, PaymentTermsDeleteUserError: OPEN,
  WebPixel: ["read_pixels"], ErrorsWebPixelUserError: OPEN,
  CustomerPaymentMethod: PAYMENT_METHODS, CustomerCreditCard: PAYMENT_METHODS, PaymentMandateResource: PAYMENT_METHODS,
  // anything a token may read
  Shop: OPEN, Domain: OPEN, ShopAddress: OPEN, CurrencyFormats: OPEN, MailingAddress: OPEN, Image: OPEN, SEO: OPEN, Attribute: OPEN, SelectedOption: OPEN, Weight: OPEN,
  MoneyV2: OPEN, MoneyBag: OPEN, Count: OPEN, PageInfo: OPEN,
  App: OPEN, AppInstallation: OPEN, AccessScope: OPEN,
  WebhookSubscription: OPEN, WebhookSubscriptionMetafieldIdentifier: OPEN, WebhookHttpEndpoint: OPEN, WebhookEventBridgeEndpoint: OPEN, WebhookPubSubEndpoint: OPEN,
  ApiVersion: OPEN, QueryRoot: OPEN, Mutation: OPEN, Job: OPEN,
  // Bulk operations (db/0894) and their staged uploads: open, because what an operation reads or writes is checked field by field against the
  // caller's scopes when it is submitted (src/bulk-operations/inner.ts), and the worker runs it with no more than those scopes.
  Metaobject: METAOBJECTS, MetaobjectField: METAOBJECTS, MetaobjectCapabilityData: METAOBJECTS, MetaobjectCapabilityDataPublishable: METAOBJECTS,
  MetaobjectDefinition: DEFINITIONS, MetaobjectFieldDefinition: DEFINITIONS, MetaobjectAccess: DEFINITIONS, MetaobjectCapabilities: DEFINITIONS,
  MetaobjectFieldDefinitionCapabilities: DEFINITIONS, MetaobjectFieldCapabilityAdminFilterable: DEFINITIONS,
  MetaobjectCapabilitiesPublishable: DEFINITIONS, MetafieldDefinitionType: OPEN, MetafieldDefinitionValidation: OPEN, MetafieldDefinitionSupportedValidation: OPEN,
  ShopLocale: ["read_locales"],
  Translation: ["read_translations"], TranslatableContent: ["read_translations"], TranslatableResource: ["read_translations"],
  TranslationUserError: OPEN,
  BulkOperation: OPEN, StagedMediaUploadTarget: OPEN, StagedUploadParameter: OPEN,
};

/** What each mutation needs. The three fulfillment scopes are alternatives, as Shopify's are. */
export const MUTATION_NEEDS: Readonly<Record<string, readonly string[]>> = {
  articleCreate: WRITE_CONTENT, articleUpdate: WRITE_CONTENT, articleDelete: WRITE_CONTENT, pageCreate: WRITE_CONTENT, pageUpdate: WRITE_CONTENT, pageDelete: WRITE_CONTENT, blogCreate: WRITE_CONTENT, blogUpdate: WRITE_CONTENT, blogDelete: WRITE_CONTENT,
  customerAddressCreate: ["write_customers"], customerAddressUpdate: ["write_customers"], customerAddressDelete: ["write_customers"],
  customerUpdateDefaultAddress: ["write_customers"], customerAddTaxExemptions: ["write_customers"], customerRemoveTaxExemptions: ["write_customers"],
  customerReplaceTaxExemptions: ["write_customers"],
  // Definitions and value deletes authorize each owner in the resolver.
  standardMetafieldDefinitionEnable: OPEN, metafieldDefinitionCreate: OPEN, metafieldDefinitionUpdate: OPEN, metafieldDefinitionDelete: OPEN,
  metafieldDefinitionPin: OPEN, metafieldDefinitionUnpin: OPEN, metafieldsDelete: OPEN,
  locationAdd: ["write_locations"], locationEdit: ["write_locations"], locationActivate: ["write_locations"], locationDeactivate: ["write_locations"],
  shopPolicyUpdate: ["write_legal_policies"],
  fileCreate: ["write_files"], fileDelete: ["write_files"], fileUpdate: ["write_files"],
  savedSearchCreate: OPEN, savedSearchUpdate: OPEN, savedSearchDelete: OPEN,
  segmentCreate: ["write_customers"], segmentDelete: ["write_customers"], segmentUpdate: ["write_customers"],
  collectionDelete: ["write_products"], giftCardUpdate: ["write_gift_cards"], giftCardDeactivate: ["write_gift_cards"],
  menuCreate: WRITE_NAVIGATION, menuUpdate: WRITE_NAVIGATION, menuDelete: WRITE_NAVIGATION,
  urlRedirectBulkDeleteAll: WRITE_NAVIGATION, urlRedirectBulkDeleteByIds: WRITE_NAVIGATION,
  urlRedirectBulkDeleteBySavedSearch: WRITE_NAVIGATION, urlRedirectBulkDeleteBySearch: WRITE_NAVIGATION,
  urlRedirectCreate: WRITE_NAVIGATION, urlRedirectUpdate: WRITE_NAVIGATION, urlRedirectDelete: WRITE_NAVIGATION,
  draftOrderBulkAddTags: ["write_draft_orders"], draftOrderBulkRemoveTags: ["write_draft_orders"], draftOrderBulkDelete: ["write_draft_orders"],
  draftOrderCreateFromOrder: ["write_draft_orders"],
  draftOrderCalculate: ["write_draft_orders"], draftOrderComplete: ["write_draft_orders"], draftOrderInvoicePreview: ["write_draft_orders"], draftOrderDuplicate: ["write_draft_orders"],
  draftOrderCreate: ["write_draft_orders"], draftOrderUpdate: ["write_draft_orders"], draftOrderDelete: ["write_draft_orders"],
  metaobjectCreate: ["write_metaobjects"], metaobjectUpdate: ["write_metaobjects"], metaobjectUpsert: ["write_metaobjects"],
  metaobjectDelete: ["write_metaobjects"], metaobjectDefinitionCreate: ["write_metaobject_definitions"],
  metaobjectDefinitionUpdate: ["write_metaobject_definitions"], metaobjectDefinitionDelete: ["write_metaobject_definitions"],
  translationsRegister: ["write_translations"], translationsRemove: ["write_translations"],
  deliveryProfileCreate: ["write_shipping"], deliveryProfileUpdate: ["write_shipping"], deliveryProfileRemove: ["write_shipping"],
  productOptionsCreate: ["write_products"], productOptionUpdate: ["write_products"], productOptionsDelete: ["write_products"], productOptionsReorder: ["write_products"],
  inventoryBulkToggleActivation: ["write_inventory"], inventoryDeactivate: ["write_inventory"],
  shippingPackageDelete: ["write_shipping"], shippingPackageMakeDefault: ["write_shipping"], shippingPackageUpdate: ["write_shipping"],
  productDelete: ["write_products"], productDuplicate: ["write_products"], collectionDuplicate: ["write_products"], collectionReorderProducts: ["write_products"],
  productReorderMedia: ["write_products"], productVariantAppendMedia: ["write_products"], productVariantDetachMedia: ["write_products"],
  productVariantsBulkCreate: ["write_products"], productVariantsBulkDelete: ["write_products"], productVariantsBulkReorder: ["write_products"],
  productCreate: ["write_products"], productUpdate: ["write_products"], productVariantsBulkUpdate: ["write_products"],
  inventoryActivate: ["write_inventory"], inventoryItemUpdate: ["write_inventory"],
  inventorySetQuantities: ["write_inventory"], inventoryAdjustQuantities: ["write_inventory"], inventoryMoveQuantities: ["write_inventory"],
  orderCapture: ["write_orders"], transactionVoid: ["write_orders"],
  orderCancel: ["write_orders"],
  orderOpen: ["write_orders"], orderClose: ["write_orders"], orderUpdate: ["write_orders"], orderMarkAsPaid: ["write_orders"], orderCreateManualPayment: ["write_orders"], refundCreate: ["write_orders"],
  customerEmailMarketingConsentUpdate: ["write_customers"], customerSmsMarketingConsentUpdate: ["write_customers"],
  customerPaymentMethodSendUpdateEmail: ["write_customers"],
  customerCreate: ["write_customers"], customerUpdate: ["write_customers"],
  collectionCreate: ["write_products"], collectionUpdate: ["write_products"],
  discountAutomaticBulkDelete: ["write_discounts"], discountCodeBulkActivate: ["write_discounts"],
  discountCodeBulkDeactivate: ["write_discounts"], discountCodeBulkDelete: ["write_discounts"],
  discountBulkTagsAdd: ["write_discounts"], discountBulkTagsRemove: ["write_discounts"],
  discountAutomaticBasicCreate: ["write_discounts"], discountAutomaticBasicUpdate: ["write_discounts"],
  discountAutomaticActivate: ["write_discounts"], discountAutomaticDeactivate: ["write_discounts"], discountAutomaticDelete: ["write_discounts"],
  inventoryTransferCreateAsReadyToShip: ["write_inventory_transfers"], inventoryTransferMarkAsReadyToShip: ["write_inventory_transfers"],
  inventoryTransferCreate: ["write_inventory_transfers"], inventoryTransferEdit: ["write_inventory_transfers"],
  inventoryTransferDuplicate: ["write_inventory_transfers"], inventoryTransferCancel: ["write_inventory_transfers"],
  inventoryTransferDelete: ["write_inventory_transfers"], inventoryTransferRemoveItems: ["write_inventory_transfers"],
  inventoryTransferSetItems: ["write_inventory_transfers"], inventoryShipmentCreate: ["write_inventory_shipments"],
  inventoryShipmentAddItems: ["write_inventory_shipments"], inventoryShipmentRemoveItems: ["write_inventory_shipments"],
  inventoryShipmentUpdateItemQuantities: ["write_inventory_shipments"], inventoryShipmentDelete: ["write_inventory_shipments"],
  inventoryShipmentSetTracking: ["write_inventory_shipments"], inventoryShipmentSetBarcode: ["write_inventory_shipments"],
  inventoryShipmentCreateInTransit: ["write_inventory_shipments"],
  inventoryShipmentMarkInTransit: ["write_inventory_shipments"], inventoryShipmentReceive: ["write_inventory_shipments_received_items"],
  channelUpdate: ["write_channels"], publicationUpdate: ["write_publications"],
  cartTransformCreate: ["write_cart_transforms"], cartTransformDelete: ["write_cart_transforms"],
  paymentCustomizationCreate: ["write_payment_customizations"], paymentCustomizationUpdate: ["write_payment_customizations"],
  paymentCustomizationActivation: ["write_payment_customizations"], paymentCustomizationDelete: ["write_payment_customizations"],
  deliveryCustomizationCreate: ["write_delivery_customizations"], deliveryCustomizationUpdate: ["write_delivery_customizations"],
  deliveryCustomizationActivation: ["write_delivery_customizations"], deliveryCustomizationDelete: ["write_delivery_customizations"],
  validationCreate: ["write_validations"], validationUpdate: ["write_validations"], validationDelete: ["write_validations"],
  publishablePublish: ["write_publications"], publishableUnpublish: ["write_publications"],
  priceListFixedPricesByProductUpdate: ["write_products"],
  priceListFixedPricesAdd: ["write_products"], priceListFixedPricesDelete: ["write_products"], priceListFixedPricesUpdate: ["write_products"],
  paymentReminderSend: ["write_orders"],
  paymentTermsCreate: ["write_payment_terms"], paymentTermsUpdate: ["write_payment_terms"], paymentTermsDelete: ["write_payment_terms"],
  webPixelCreate: ["write_pixels"], webPixelUpdate: ["write_pixels"], webPixelDelete: ["write_pixels"],
  backupRegionUpdate: ["write_markets"],
  marketCreate: ["write_markets"], marketUpdate: ["write_markets"], marketDelete: ["write_markets"],
  discountCodeFreeShippingCreate: ["write_discounts"], discountCodeFreeShippingUpdate: ["write_discounts"],
  discountAutomaticFreeShippingCreate: ["write_discounts"], discountAutomaticFreeShippingUpdate: ["write_discounts"],
  discountCodeBxgyCreate: ["write_discounts"], discountCodeBxgyUpdate: ["write_discounts"],
  discountAutomaticBxgyCreate: ["write_discounts"], discountAutomaticBxgyUpdate: ["write_discounts"],
  discountCodeBasicCreate: ["write_discounts"], discountCodeBasicUpdate: ["write_discounts"],
  discountCodeActivate: ["write_discounts"], discountCodeDeactivate: ["write_discounts"], discountCodeDelete: ["write_discounts"],
  discountRedeemCodeBulkAdd: ["write_discounts"], discountCodeRedeemCodeBulkDelete: ["write_discounts"],
  orderEditBegin: ["write_order_edits"], orderEditCommit: ["write_order_edits"], orderEditSetQuantity: ["write_order_edits"],
  orderEditAddCustomItem: ["write_order_edits"], orderEditAddVariant: ["write_order_edits"],
  orderEditAddLineItemDiscount: ["write_order_edits"], orderEditRemoveDiscount: ["write_order_edits"], orderEditUpdateDiscount: ["write_order_edits"],
  orderEditAddShippingLine: ["write_order_edits"], orderEditUpdateShippingLine: ["write_order_edits"], orderEditRemoveShippingLine: ["write_order_edits"],
  returnRequest: ["write_returns"], returnCreate: ["write_returns"], returnCancel: ["write_returns"], returnClose: ["write_returns"], returnReopen: ["write_returns"],
  returnApproveRequest: ["write_returns"], returnDeclineRequest: ["write_returns"],
  removeFromReturn: ["write_returns"], returnProcess: ["write_returns"], reverseFulfillmentOrderDispose: ["write_returns"],
  reverseDeliveryCreateWithShipping: ["write_returns"], reverseDeliveryShippingUpdate: ["write_returns"],
  fulfillmentOrderMove: MERCHANT_ROUTING_SCOPES, fulfillmentOrderReschedule: MERCHANT_ROUTING_SCOPES,
  fulfillmentCancel: FULFILLMENT_ORDER_WRITE_SCOPES, fulfillmentTrackingInfoUpdate: FULFILLMENT_ORDER_WRITE_SCOPES,
  fulfillmentEventCreate: ["write_fulfillments"],
  fulfillmentCreate: FULFILLMENT_ORDER_WRITE_SCOPES,
  fulfillmentOrderHold: FULFILLMENT_ORDER_WRITE_SCOPES,
  fulfillmentOrderReleaseHold: FULFILLMENT_ORDER_WRITE_SCOPES,
  // A 3PL registers its own service; the merchant submits a fulfilment order to it; the service's app accepts or rejects it.
  fulfillmentServiceCreate: ["write_fulfillments"],
  fulfillmentOrderSubmitFulfillmentRequest: FULFILLMENT_ORDER_WRITE_SCOPES,
  fulfillmentOrderAcceptFulfillmentRequest: ["write_assigned_fulfillment_orders"],
  fulfillmentOrderRejectFulfillmentRequest: ["write_assigned_fulfillment_orders"],
  // The service changes or removes its own service, and answers a cancellation request or closes a fulfilment order as incomplete; the merchant asks.
  fulfillmentServiceUpdate: ["write_fulfillments"], fulfillmentServiceDelete: ["write_fulfillments"],
  fulfillmentOrderSubmitCancellationRequest: FULFILLMENT_ORDER_WRITE_SCOPES,
  fulfillmentOrderAcceptCancellationRequest: ["write_assigned_fulfillment_orders"],
  fulfillmentOrderRejectCancellationRequest: ["write_assigned_fulfillment_orders"],
  fulfillmentOrderClose: ["write_assigned_fulfillment_orders"],
  // tagsAdd and tagsRemove need the scope of the tagged resource: see TAGGABLE. metafieldsSet the scopes of its owners: see METAFIELD_WRITERS.
  tagsAdd: OPEN, tagsRemove: OPEN, metafieldsSet: OPEN,
  // An app uses its own installation and subscriptions: no scope. (Which topics it may subscribe to is checked by the subscribe action.)
  webhookSubscriptionCreate: OPEN, webhookSubscriptionUpdate: OPEN, webhookSubscriptionDelete: OPEN, appUninstall: OPEN,
  // A contract's draft (CORE-SUB-1 phase 2). Governance still refuses every subscription action to an app (scopes.ts AREA_NEEDS).
  subscriptionContractUpdate: ["write_own_subscription_contracts"], subscriptionDraftUpdate: ["write_own_subscription_contracts"],
  subscriptionDraftLineAdd: ["write_own_subscription_contracts"], subscriptionDraftLineUpdate: ["write_own_subscription_contracts"],
  subscriptionDraftLineRemove: ["write_own_subscription_contracts"], subscriptionDraftDiscountCodeApply: ["write_own_subscription_contracts"],
  subscriptionDraftDiscountRemove: ["write_own_subscription_contracts"], subscriptionDraftCommit: ["write_own_subscription_contracts"],
  // Billing (CORE-SUB-1 phase 3).
  subscriptionContractSetNextBillingDate: ["write_own_subscription_contracts"], subscriptionBillingCycleSkip: ["write_own_subscription_contracts"],
  subscriptionBillingCycleScheduleEdit: ["write_own_subscription_contracts"],
  subscriptionBillingCycleBulkCharge: ["write_own_subscription_contracts"],
  subscriptionBillingCycleUnskip: ["write_own_subscription_contracts"], subscriptionBillingAttemptCreate: ["write_own_subscription_contracts"],
  subscriptionContractFail: ["write_own_subscription_contracts"],
  subscriptionContractPause: ["write_own_subscription_contracts"], subscriptionContractActivate: ["write_own_subscription_contracts"],
  subscriptionContractCancel: ["write_own_subscription_contracts"],
  subscriptionContractCreate: ["write_own_subscription_contracts"],
  subscriptionContractAtomicCreate: ["write_own_subscription_contracts"],
  // Selling plan groups (SUB-APP-OWNERSHIP2): an app changes only the groups it owns (src/subscriptions/ownership.ts), checked before submission and again as each action runs.
  sellingPlanGroupCreate: ["write_purchase_options"], sellingPlanGroupUpdate: ["write_purchase_options"], sellingPlanGroupDelete: ["write_purchase_options"],
  productJoinSellingPlanGroups: ["write_products"], productLeaveSellingPlanGroups: ["write_products"],
  productVariantJoinSellingPlanGroups: ["write_products"], productVariantLeaveSellingPlanGroups: ["write_products"],
  sellingPlanGroupAddProducts: ["write_purchase_options"], sellingPlanGroupRemoveProducts: ["write_purchase_options"],
  sellingPlanGroupAddProductVariants: ["write_purchase_options"], sellingPlanGroupRemoveProductVariants: ["write_purchase_options"],
  // Bulk operations: the inner query or mutation is held to the caller's scopes at submission, so the outer mutations need none of their own.
  bulkOperationRunQuery: OPEN, bulkOperationRunMutation: OPEN, bulkOperationCancel: OPEN, stagedUploadsCreate: OPEN,
};

/** The scopes tagsAdd and tagsRemove need, by the type of the id they are given. */
export const TAGGABLE: Readonly<Record<string, readonly string[]>> = {
  Product: ["write_products"], Order: ["write_orders"], Customer: ["write_customers"],
};

/** The scopes metafieldsSet needs for each owner type it writes (Shopify's per-resource rule). Every type in a batch must be met. */
export const METAFIELD_WRITERS: Readonly<Record<string, readonly string[]>> = {
  Market: ["write_markets"], Product: ["write_products"], ProductVariant: ["write_products"], Collection: ["write_products"], Order: ["write_orders"],
};

/**
 * The first scope group a metafieldsSet batch lacks, or undefined when the token may write all of it. An owner id of no listed type is left to the mutation, which
 * answers it with a userError before anything is written (and runGoverned refuses an app any owner src/apps/scopes.ts does not list).
 */
function missingMetafieldScope(scopes: ReadonlySet<string>, inputs: unknown): readonly string[] | undefined {
  if (!Array.isArray(inputs)) return undefined;
  for (const input of inputs) {
    const type = typeof input?.ownerId === "string" ? parseAdminGid(input.ownerId)?.type : undefined;
    const need = type && Object.hasOwn(METAFIELD_WRITERS, type) ? METAFIELD_WRITERS[type] : undefined;
    if (need && !satisfies(scopes, need)) return need;
  }
  return undefined;
}

/** Location inventory access alone does not grant access to location metafields. */
export function metafieldReadScopes(owner: string) {
  if (owner === "Location") return ["read_locations"];
  if (owner === "Market") return ["read_markets", "read_market_metafields"];
  return TYPE_NEEDS[owner];
}

/** The scopes a node(id) read needs, by the type of the id. */
const needOfGid = (id: unknown): readonly string[] => {
  const parsed = typeof id === "string" ? parseAdminGid(id) : null;
  if (!parsed) return OPEN;
  if (parsed.type === "MailingAddress") return CUSTOMERS;
  if (["MediaImage", "Video"].includes(parsed.type)) return ["read_files", "read_products"];
  return parsed.type in TYPE_NEEDS ? TYPE_NEEDS[parsed.type] : OPEN;
};

const list = (need: readonly string[]) => need.map((h) => `\`${h}\` access scope`);
const join = (items: string[]) => items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;

/** Shopify's ACCESS_DENIED error for a field. */
export function accessDenied(fieldName: string, need: readonly string[]): GraphQLError {
  const required = `${join(list(need))}.`;
  return new GraphQLError(`Access denied for ${fieldName} field. Required access: ${required}`, { extensions: { code: "ACCESS_DENIED", documentation: ACCESS_SCOPES_DOC, requiredAccess: required } });
}

type Resolver = (source: unknown, args: any, ctx: any, info: any) => unknown;
type GrantCtx = { credential?: { app?: { scopes: ReadonlySet<string> } } };

/** The scopes a field of `typeName` needs before it runs ([] for none). The guard below checks it as the field resolves; a bulk operation checks its inner query with it before the query is stored. */
export function fieldNeed(typeName: string, field: GraphQLField<unknown, unknown>): readonly string[] {
  if (typeName === "Mutation") return MUTATION_NEEDS[field.name] ?? ["__unlisted_mutation__"];
  // A location snapshot belongs to the purchasing document. Its nested location has its own grants.
  if (typeName === "InventoryPurchaseOrder" && field.name === "destination") return ["read_inventory_purchase_orders"];
  // Both the file library and the product catalog can return media. The parent checked the corresponding grant.
  if ((typeName === "MediaImage" || typeName === "Video") && ["sources", "originalSource", "preview", "mediaErrors", "mediaWarnings"].includes(field.name)) return OPEN;
  // The owner field already checked access to this connection.
  if ((typeName === "MetafieldConnection" && field.name === "nodes") || (typeName === "MetafieldEdge" && field.name === "node")) return OPEN;
  if ((typeName === "Product" || typeName === "Collection" || typeName === "Publishable") &&
      ["publishedOnPublication", "availablePublicationsCount", "resourcePublicationsCount", "unpublishedPublications"].includes(field.name)) return PUBLICATIONS;
  if (typeName === "Market" && field.name === "catalogsCount") return PRODUCTS;
  if (typeName === "MarketCatalog" && field.name === "marketsCount") return MARKETS;
  if (typeName === "InventoryItem" && field.name === "unitCost") return INVENTORY;
  // A Count does not identify the underlying resource, so enforce its scope before counting.
  if (typeName === "QueryRoot") {
    switch (field.name) {
      case "discountTags": case "discountNodesCount": case "discountCodesCount": return DISCOUNTS;
      case "publicationsCount": case "publishedProductsCount": return PUBLICATIONS;
      case "customerSegmentMembers":
      case "customerSegmentMembership":
      case "segmentFilters":
      case "segmentFilterSuggestions":
      case "segmentValueSuggestions":
      case "segmentsCount": return CUSTOMERS;
      case "locationByIdentifier": return ["read_locations"];
      case "giftCardsCount": return ["read_gift_cards"];
      case "productTags": case "productTypes": case "productVendors": return PRODUCTS;
      case "articleTags": case "blogsCount": case "pagesCount": return CONTENT;
      case "urlRedirectsCount": return NAVIGATION;
      case "productSavedSearches": case "collectionSavedSearches": return PRODUCTS;
      case "orderSavedSearches": return ORDERS;
      case "files":
      case "fileSavedSearches": return ["read_files"];
      case "automaticDiscountSavedSearches": case "codeDiscountSavedSearches": case "discountRedeemCodeSavedSearches": return DISCOUNTS;
      case "urlRedirectSavedSearches": return NAVIGATION;
      case "draftOrderSavedSearches":
      case "draftOrdersCount": return DRAFT_ORDERS;
      case "catalogsCount": case "productsCount": case "productVariantsCount": case "collectionsCount": return PRODUCTS;
      case "pendingOrdersCount": case "abandonedCheckoutsCount": case "ordersCount": return ORDERS;
      case "locationsAvailableForDeliveryProfilesConnection": return ["read_locations", "read_shipping"];
      case "customersCount": return CUSTOMERS;
      case "locationsCount": return LOCATIONS;
    }
  }
  // A payload's fields are checked like any other field: the mutation was allowed, what it returns is read with the reader's scopes.
  let returned = getNamedType(field.type);
  // A connection needs what its nodes need.
  if (isObjectType(returned) && /Connection$/.test(returned.name)) returned = getNamedType(returned.getFields().nodes?.type ?? returned);
  // An order's metafield follows order access. The personal-data guard also requires customer access.
  // metafieldsSet's payload holds only what the caller just wrote, each owner of which METAFIELD_WRITERS already checked.
  const need = (field.name === "metafield" || field.name === "metafields") && ["Product", "ProductVariant", "Collection"].includes(typeName) ? PRODUCTS
    : typeName === "Order" && (field.name === "metafield" || field.name === "metafields") ? ORDERS
    : typeName === "MetafieldDefinition" && field.name === "metafields" ? OPEN
    : (typeName === "Location" || typeName === "Market") && (field.name === "metafield" || field.name === "metafields") ? metafieldReadScopes(typeName)
    : TYPE_NEEDS[typeName] === CONTENT && (field.name === "metafield" || field.name === "metafields") ? CONTENT
    : typeName === "MetafieldsSetPayload" && field.name === "metafields" ? OPEN
    : TYPE_NEEDS[returned.name] ?? OPEN;
  return need.length && sameScopes(need, TYPE_NEEDS[typeName] ?? OPEN) ? OPEN : need;
}

/** Sets a checking resolver on every field of `schema` that needs scopes. `defaultResolver` runs a field that has none of its own. */
export function installScopeGuard(schema: GraphQLSchema, defaultResolver: Resolver): void {
  for (const type of Object.values(schema.getTypeMap())) {
    if (!isObjectType(type) || type.name.startsWith("__")) continue;
    for (const field of Object.values(type.getFields())) {
      const inner: Resolver = (field.resolve as Resolver | undefined) ?? defaultResolver;
      const need = fieldNeed(type.name, field);
      const byId = type.name === "QueryRoot" && (field.name === "node" || field.name === "nodes");
      const planMembership = type.name === "Mutation" && /^product(Variant)?(Join|Leave)SellingPlanGroups$/.test(field.name);
      const tagged = type.name === "Mutation" && (field.name === "tagsAdd" || field.name === "tagsRemove");
      const metafieldWrite = type.name === "Mutation" && field.name === "metafieldsSet";
      if (!need.length && !byId && !tagged && !metafieldWrite) continue;
      field.resolve = (source, args, ctx: GrantCtx, info) => {
        const scopes = ctx?.credential?.app?.scopes;
        if (!scopes) return inner(source, args, ctx, info);
        if (need.length && !satisfies(scopes, need)) throw accessDenied(field.name, need);
        if (type.name === "QueryRoot" && field.name === "manualHoldsFulfillmentOrders" && !satisfies(scopes, ORDERS)) {
          throw accessDenied(field.name, ORDERS);
        }
        if (type.name === "Mutation" && field.name === "draftOrderCreateFromOrder" && !satisfies(scopes, ["write_orders"])) {
          throw accessDenied(field.name, ["write_orders"]);
        }
        if (planMembership && !satisfies(scopes, PLAN_MEMBERSHIP_SCOPES)) throw accessDenied(field.name, PLAN_MEMBERSHIP_SCOPES);
        if (tagged) {
          const type = typeof args.id === "string" ? parseAdminGid(args.id)?.type : undefined;
          const writes = type ? TAGGABLE[type] : undefined;
          if (!writes || !satisfies(scopes, writes)) throw accessDenied(field.name, writes ?? Object.values(TAGGABLE).flat());
        }
        if (metafieldWrite) {
          const missing = missingMetafieldScope(scopes, args.metafields);
          if (missing) throw accessDenied(field.name, missing);
        }
        if (byId) {
          if (field.name === "node") {
            const needed = needOfGid(args.id);
            if (needed.length && !satisfies(scopes, needed)) throw accessDenied(field.name, needed);
          } else {
            // An id the token may not read answers an error in its place; the others are read.
            const ids = (args.ids ?? []) as string[];
            const allowed = ids.filter((id) => satisfies(scopes, needOfGid(id)));
            const read = Promise.resolve(inner(source, { ...args, ids: allowed }, ctx, info)) as Promise<unknown[]>;
            return read.then((values) => {
              let next = 0;
              return ids.map((id) => (satisfies(scopes, needOfGid(id)) ? values[next++] : accessDenied(field.name, needOfGid(id))));
            });
          }
        }
        return inner(source, args, ctx, info);
      };
    }
  }
}

const sameScopes = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((h) => b.includes(h));

/** Orders older than this are hidden from an app that lacks read_all_orders (Shopify: an app sees the last 60 days of orders without it). Null: no limit. */
export const ORDER_WINDOW_DAYS = 60;
export function ordersCutoff(credential: { app?: { scopes: ReadonlySet<string> } }, now = Date.now()): Date | null {
  const app = credential.app;
  return !app || app.scopes.has("read_all_orders") ? null : new Date(now - ORDER_WINDOW_DAYS * 86_400_000);
}
