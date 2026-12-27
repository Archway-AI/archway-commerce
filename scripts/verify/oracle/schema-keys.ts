// The object keys the anonymizer keeps as they are: Shopify's field names, in Admin GraphQL (the bulk JSONL src/importer/bulk.ts reads) and REST
// form, taken from the fields src/importer/bulk.ts and scripts/verify/oracle/model.ts read, the synthetic export, and Shopify's REST order and
// customer resources. Any other object key is replaced by a KEY_ token and everything under it is tokenized: a key is data too (a personalization
// app can name a field after a child). Compared case-insensitively without underscores, so createdAt and created_at are one entry.
export const SCHEMA_KEYS: readonly string[] = [
  // GraphQL, as read by the importer and the oracle, or present in the synthetic export
  // Read by src/importer/bulk.ts (round 4: importer-reader.test.ts asserts every field the reader reads is here)
  "lastOrder", "adjustmentType", "adjustmentValue", "afterCycle", "allocationMethod", "altText", "appliesOnEachItem", "collections", "effect", "fullName",
  "greaterThanOrEqualToQuantity", "greaterThanOrEqualToSubtotal", "height", "interval", "intervalCount", "isActive", "isDefault", "isOneTimePurchase", "location",
  "measurement", "minimumRequirement", "merchantCode", "options", "orderDiscounts", "parentTransaction", "path", "pricingPolicies", "productDiscounts",
  "productVariants", "publishable", "quantities", "required", "resourceId", "sellingPlans", "shippingDiscounts", "storefront", "target", "targetSelection",
  "targetType", "unit", "url", "usageLimit", "usesPerOrderLimit", "value", "variant", "weight", "width", "inventoryLevels", "media", "originalSource",
  "__parentId", "__typename", "access", "address1", "address2", "addresses", "allItems", "allocatedAmountSet", "alt", "amount", "amountSet", "amountSpent",
  "appId", "appName", "appliesOnOneTimePurchase", "appliesOnSubscription", "appliesOncePerCustomer", "appliedDisjunctively", "author", "authorizationCode",
  "automaticDiscount", "available", "balance", "barcode", "billingAddress", "billingPolicy", "blog", "body", "browserIp", "cancelledAt", "capabilities",
  "category", "city", "clientDetails", "clientIp", "closedAt", "code", "codeDiscount", "codes", "column", "combinesWith", "company", "compareAtPrice",
  "condition", "confirmationNumber", "consentUpdatedAt", "contactEmail", "context", "country", "countryCode", "countryCodeV2", "createdAt",
  "creditCardCompany", "creditCardNumber", "currencyCode", "currentTotalPriceSet", "customAttributes", "customer", "customerBuys", "customerGets",
  "customerLocale", "customerNote", "dateOfBirth", "defaultAddress", "defaultEmailAddress", "defaultPhoneNumber", "deliveryPolicy", "description",
  "descriptionHtml", "destinationSelection", "discount", "discountAllocations", "discountApplications", "discountClasses", "discountCodes",
  "discountedPriceSet", "discountedUnitPriceSet", "displayFinancialStatus", "displayFulfillmentStatus", "displayName", "displayNameKey", "edges", "email",
  "emailAddress", "emailMarketingConsent", "enabled", "endsAt", "exchangeLineItems", "expirationMonth", "expirationYear", "expiresOn", "fieldDefinitions",
  "fields", "firstName", "format", "formatted", "formattedArea", "fulfillmentLineItem", "fulfillmentLineItems", "fulfillments", "gateway", "handle",
  "happenedAt", "hasVariantsThatRequiresComponents", "ianaTimezone", "id", "image", "initialValue", "inventoryItem", "inventoryPolicy", "inventoryQuantity",
  "invoiceUrl", "isGiftCard", "isPublished", "items", "key", "kind", "landingPageUrl", "lastCharacters", "lastName", "latitude", "legacyResourceId",
  "lineItem", "lineItems", "locale", "longitude", "marketingOptInLevel", "marketingState", "marketingUpdatedAt", "maskedCode", "maximumShippingPrice",
  "media", "merchantCode", "message", "metafields", "minimumRequirement", "multipassIdentifier", "myshopifyDomain", "name", "namespace", "netPaymentSet",
  "node", "nodes", "note", "number", "numberOfOrders", "options", "order", "originalPriceSet", "originalSource", "originalTotalPriceSet",
  "originalUnitPrice", "originalUnitPriceSet", "path", "paymentDetails", "paymentId", "percentage", "phone", "phoneNumber", "poNumber", "position",
  "preferredName", "presentmentCurrencyCode", "presentmentMoney", "price", "priceSet", "pricingPolicies", "processedAt", "product", "productMetafield",
  "productType", "productVariant", "productVariantComponents", "products", "province", "provinceCode", "publishedAt", "quantity", "rate", "reason",
  "receiptJson", "recipientAttributes", "referrerUrl", "refundLineItems", "refundShippingLines", "relation", "requiresComponents", "requiresShipping",
  "resourceId", "restockType", "returnLineItems", "returnReason", "returnReasonNote", "rules", "ruleSet", "sales", "selectedOptions", "sellingPlan",
  "sendNotificationAt", "seo", "shippingAddress", "shippingLine", "shopMoney", "sku", "smsMarketingConsent", "sortOrder", "source", "sourceName", "src",
  "startsAt", "state", "status", "statusPageUrl", "subtotalAmountSet", "subtotalPriceSet", "subtotalSet", "summary", "tags", "target", "taxAmountSet",
  "taxExempt", "taxLines", "taxable", "taxesIncluded", "title", "totalAmount", "totalDiscountSet", "totalDiscountsSet", "totalOutstandingSet",
  "totalPriceSet", "totalRefundedSet", "totalShippingPriceSet", "totalTaxSet", "tracked", "trackingInfo", "type", "url", "usageLimit", "user",
  "usesPerOrderLimit", "value", "values", "variant", "variantOption", "variantTitle", "variants", "vendor", "weight", "zip", "bin",
  // REST (order, customer, line item, transaction, refund, fulfillment, metafield)
  "admin_graphql_api_id", "order_number", "financial_status", "fulfillment_status", "line_items", "product_id", "variant_id", "shipping_lines",
  "note_attributes", "properties", "refunds", "transactions", "tracking_number", "tracking_numbers", "tracking_url", "tracking_urls", "tracking_company",
  "total_price", "subtotal_price", "total_tax", "total_discounts", "total_line_items_price", "current_total_price", "current_subtotal_price",
  "current_total_tax", "current_total_discounts", "total_outstanding", "currency", "updated_at", "source_name", "user_agent", "accept_language",
  "session_hash", "country_name", "orders_count", "total_spent", "accepts_marketing", "verified_email", "opt_in_level", "gift_card", "payment_details",
  "credit_card_name", "authorization", "receipt", "owner_id", "owner_resource", "checkout_id", "checkout_token", "cart_token", "token",
  "order_status_url", "landing_site", "referring_site", "contact_email", "destination_location", "location_id", "order_id", "customer_id",
  "line_item_id", "refund_id", "fulfillment_id", "inventory_item_id", "processing_method", "exp_month", "exp_year", "last4", "charge", "card",
  "payment_method_details", "billing_details", "number", "taxes_included",
];

export const SCHEMA_KEY_SET: ReadonlySet<string> = new Set(SCHEMA_KEYS.map((k) => k.replace(/_/g, "").toLowerCase()));
