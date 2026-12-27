// A synthetic payload for each Shopify topic Archway sends. "Send test notification" posts one, and the payload contract tests compare the shape of
// Archway's deliveries with them: the keys and JSON types are Shopify's wire contract, and every value is a placeholder written for this file.
// A null marks a field whose type the contract leaves open; an empty array leaves the shape of its elements open.

const AT = "2026-01-15T12:00:00Z";
const LATER = "2026-01-20T12:00:00Z";
const SHOP_DOMAIN = "example-store.example.com";

const ID = 1000000001;
const gid = (type: string, id: number | string = ID) => `gid://shopify/${type}/${id}`;
/** An amount in shop and presentment currency. */
const money = (amount: string) => ({ shop_money: { amount, currency_code: "USD" }, presentment_money: { amount, currency_code: "USD" } });

const PERSON = { first_name: "Alex", last_name: "Rivera" };
const PLACE = { address1: "100 Example Ave", address2: null, city: "Portland", province: "Oregon", province_code: "OR", zip: "97204", country: "United States", country_code: "US" };
const PHONE = "+15035550100";
const EMAIL = "alex.rivera@example.com";

const ADDRESS = { ...PERSON, ...PLACE, name: "Alex Rivera", company: "Rivera Goods", phone: PHONE, latitude: null, longitude: null };
const CUSTOMER_ADDRESS = { id: 1000000011, customer_id: ID, ...PERSON, ...PLACE, name: "Alex Rivera", company: null, phone: PHONE, country_name: "United States", default: true };

/** The customer as an order or a draft order holds it. */
const EMBEDDED_CUSTOMER = {
  id: ID, created_at: null, updated_at: null, ...PERSON, state: "enabled", note: null, verified_email: true, multipass_identifier: null, tax_exempt: false,
  email: EMAIL, phone: null, currency: "USD", tax_exemptions: [], admin_graphql_api_id: gid("Customer"), default_address: CUSTOMER_ADDRESS,
};
const CUSTOMER = { ...EMBEDDED_CUSTOMER, created_at: AT, updated_at: AT, note: "Example note", addresses: [] };

// ---- products and collections ---------------------------------------------------------------------------------------

const variant = (id: number, position: number, title: string, price: string) => ({
  admin_graphql_api_id: gid("ProductVariant", id), barcode: null, compare_at_price: "15.00", created_at: AT, id, inventory_policy: "deny", position, price, product_id: ID,
  sku: null, taxable: true, title, updated_at: AT, option1: title, option2: null, option3: null, image_id: null, inventory_item_id: null,
  inventory_quantity: 10, old_inventory_quantity: 10, barcodes: [],
});
const PRODUCT = {
  admin_graphql_api_id: gid("Product"), body_html: "<p>Example description</p>", created_at: null, handle: "example-product", id: ID, product_type: "Example Type",
  published_at: AT, template_suffix: null, title: "Example Product", updated_at: AT, vendor: "Example Vendor", status: "active", published_scope: "web", tags: "example, placeholder",
  variants: [variant(1000000021, 1, "Small", "10.00"), variant(1000000022, 2, "Large", "12.00")], options: [], images: [], image: null, media: [],
  variant_gids: [{ admin_graphql_api_id: gid("ProductVariant", 1000000021), updated_at: AT }, { admin_graphql_api_id: gid("ProductVariant", 1000000022), updated_at: AT }],
  has_variants_that_requires_components: false, category: null,
};
const COLLECTION = {
  id: ID, handle: "example-collection", title: "Example Collection", updated_at: AT, body_html: "<p>Example description</p>", published_at: AT, sort_order: null, template_suffix: null,
  published_scope: "web", admin_graphql_api_id: gid("Collection"),
};
const LOCATION = {
  id: ID, name: "Example Location", ...PLACE, address2: "Suite 100", phone: PHONE, created_at: AT, updated_at: AT, country_name: "United States", legacy: false, active: true,
  admin_graphql_api_id: gid("Location"),
};
const METAFIELD_DEFINITION = {
  id: null, shop_id: ID, namespace: "custom", key: "example_field", name: "Placeholder Field", description: null, owner_type: "Product", deleting: false, type_name: "single_line_text_field",
  options: [], api_client_id: null, created_at: null, updated_at: null, validation_status: "all_valid", pinned_position: 1, standard_template_id: null, merchant_writeable: null,
  storefront_readable: null, customer_access: null, namespace_owner_api_client_id: null, unique_values: false, smart_collection_condition: false, option_linkable: false,
  admin_filterable: false, admin_filterable_status: null, app_config_managed: false, access_only: false, admin_filter_status: "not_filterable", use_as_collection_condition: false,
};
const METAOBJECT = {
  type: "example_type", handle: "example-entry", created_at: AT, updated_at: AT, display_name: "Example Entry", id: gid("Metaobject"), definition_id: gid("MetaobjectDefinition"),
  fields: { title: "Example Entry" }, created_by_staff_id: gid("StaffMember"), created_by_app_id: gid("App"), capabilities: { publishable: { status: "active" } },
};

// ---- orders, fulfilments and refunds ----------------------------------------------------------------------------------

/** What an order line, a fulfilled line and a refunded line all carry. */
const LINE_ITEM = {
  id: 1000000031, admin_graphql_api_id: gid("LineItem", 1000000031), title: "Example Product", name: "Example Product", quantity: 1, fulfillable_quantity: 1, sku: "EXAMPLE-SKU-1",
  variant_id: null, variant_title: null, variant_inventory_management: null, vendor: null, product_id: ID, product_exists: true, fulfillment_service: "manual", fulfillment_status: null,
  requires_shipping: true, taxable: true, gift_card: false, grams: 100, price: "10.00", price_set: money("10.00"), total_discount: "0.00", total_discount_set: money("0.00"),
  properties: [], discount_allocations: [], duties: [], tax_lines: [],
};
const DISCOUNT_ALLOCATION = { amount: "1.00", amount_set: money("1.00"), discount_application_index: 0 };
const TRACKING_NUMBER = "EXAMPLE-TRACKING-1";
const TRACKING_URL = "https://tracking.example.com/EXAMPLE-TRACKING-1";
const FULFILLMENT = {
  id: ID, order_id: ID, status: "success", created_at: AT, service: null, updated_at: AT, tracking_company: "Example Carrier", shipment_status: null, location_id: null, origin_address: null,
  email: EMAIL, destination: ADDRESS, line_items: [LINE_ITEM], tracking_number: TRACKING_NUMBER, tracking_numbers: [TRACKING_NUMBER], tracking_url: TRACKING_URL, tracking_urls: [TRACKING_URL],
  receipt: {}, name: "#1001.1", admin_graphql_api_id: gid("Fulfillment"),
};
const refundLine = (n: number, discount_allocations: unknown[] = []) => ({
  id: 1000000040 + n, quantity: 1, line_item_id: 1000000030 + n, location_id: null, restock_type: "no_restock", subtotal: 10, total_tax: 0, subtotal_set: money("10.00"), total_tax_set: money("0.00"),
  line_item: { ...LINE_ITEM, id: 1000000030 + n, admin_graphql_api_id: gid("LineItem", 1000000030 + n), discount_allocations },
});
const REFUND = {
  id: ID, order_id: ID, created_at: AT, note: "Example refund note", user_id: ID, processed_at: AT, duties: [], total_duties_set: money("0.00"), return: null, refund_shipping_lines: [],
  restock: false, admin_graphql_api_id: gid("Refund"), order_adjustments: [],
  // The fourth line has a discount: it is where the contract holds the shape of a line's discount allocation.
  refund_line_items: [refundLine(1), refundLine(2), refundLine(3), refundLine(4, [DISCOUNT_ALLOCATION])],
  transactions: [{
    id: ID, order_id: ID, kind: "refund", gateway: "example_gateway", status: "success", message: "Example message", created_at: AT, test: true, authorization: null, location_id: null,
    user_id: null, parent_id: null, processed_at: null, device_id: null, error_code: null, source_name: "web", receipt: {}, amount: "39.00", currency: null, payment_id: "#1001.1",
    total_unsettled_set: { presentment_money: { amount: "0.00", currency: "USD" }, shop_money: { amount: "0.00", currency: "USD" } }, manual_payment_gateway: false, amount_rounding: null,
    admin_graphql_api_id: gid("OrderTransaction"),
  }],
};
const ORDER = {
  id: ID, admin_graphql_api_id: gid("Order"), app_id: null, browser_ip: null, buyer_accepts_marketing: false, cancel_reason: "customer", cancelled_at: LATER, cart_token: null, checkout_token: null,
  client_details: null, closed_at: null, confirmation_number: null, confirmed: true, contact_email: EMAIL, created_at: AT, currency: "USD", current_shipping_price_set: money("5.00"),
  current_subtotal_price: "10.00", current_subtotal_price_set: money("10.00"), current_total_additional_fees_set: null, current_total_discounts: "0.00", current_total_discounts_set: money("0.00"),
  current_total_duties_set: null, current_total_price: "15.00", current_total_price_set: money("15.00"), current_total_tax: "0.00", current_total_tax_set: money("0.00"), customer_locale: "en",
  device_id: null, discount_codes: [], duties_included: false, email: EMAIL, estimated_taxes: false, financial_status: "paid", fulfillment_status: null, landing_site: null, landing_site_ref: null,
  location_id: null, merchant_business_entity_id: "example-entity-1", merchant_of_record_app_id: null, name: "#1001", note: null, note_attributes: [], number: 1, order_number: 1001,
  order_status_url: "https://shop.example.com/orders/example-order", original_total_additional_fees_set: null, original_total_duties_set: null, payment_gateway_names: ["example_gateway"],
  phone: null, po_number: null, presentment_currency: "USD", processed_at: AT, reference: null, referring_site: null, source_identifier: null, source_name: "web", source_url: null,
  subtotal_price: "10.00", subtotal_price_set: money("10.00"), tags: "example, placeholder", tax_exempt: false, tax_lines: [], taxes_included: false, test: true, token: "example-order",
  total_cash_rounding_payment_adjustment_set: money("0.00"), total_cash_rounding_refund_adjustment_set: money("0.00"), total_discounts: "0.00", total_discounts_set: money("0.00"),
  total_line_items_price: "10.00", total_line_items_price_set: money("10.00"), total_outstanding: "0.00", total_price: "15.00", total_price_set: money("15.00"), total_shipping_price_set: money("5.00"),
  total_tax: "0.00", total_tax_set: money("0.00"), total_tip_received: "0.00", total_weight: 100, updated_at: AT, user_id: null, billing_address: ADDRESS, customer: EMBEDDED_CUSTOMER,
  discount_applications: [], fulfillments: [],
  line_items: [{ ...LINE_ITEM, attributed_staffs: [{ id: gid("StaffMember"), quantity: 1 }], current_quantity: 1, sales_line_item_group_id: null, selling_plan_id: null }],
  payment_terms: null, refunds: [], shipping_address: ADDRESS,
  shipping_lines: [{
    id: ID, carrier_identifier: null, code: null, current_discounted_price_set: money("5.00"), discounted_price: "5.00", discounted_price_set: money("5.00"), is_removed: false, phone: null,
    price: "5.00", price_set: money("5.00"), requested_fulfillment_service_id: null, source: "example", title: "Standard Shipping", tax_lines: [], discount_allocations: [],
  }],
  returns: [], line_item_groups: [],
};
const ORDER_EDITED = {
  order_edit: {
    id: ID, app_id: null, created_at: AT, committed_at: AT, notify_customer: false, order_id: ID, staff_note: "Example staff note", user_id: null,
    line_items: { additions: [{ id: 1000000031, delta: 1 }], removals: [{ id: 1000000032, delta: 1 }] }, discounts: { line_item: { additions: [], removals: [] } },
    shipping_lines: { additions: [], removals: [] }, shipping_address: { changed: false },
  },
};
const PAYMENT_SCHEDULE = {
  id: ID, created_at: AT, updated_at: AT, payment_terms_id: ID, reference_id: ID, reference_type: "DraftOrder", issued_at: AT, due_at: LATER, completed_at: null, amount: "15.00", currency: "USD",
  total_price: "15.00", total_price_currency: "USD", balance_due: "15.00", balance_due_currency: "USD", total_balance: "15.00", total_balance_currency: "USD", outstanding_balance: "15.00",
  outstanding_balance_currency: "USD",
};
const DRAFT_ORDER = {
  id: ID, note: null, email: EMAIL, taxes_included: false, currency: "USD", invoice_sent_at: null, created_at: AT, updated_at: AT, tax_exempt: false, completed_at: null, name: "#D1",
  "allow_discount_codes_in_checkout?": false, "b2b?": false, status: "open",
  line_items: [{
    id: 1000000031, variant_id: 1000000021, product_id: ID, title: "Example Product", variant_title: "Small", sku: "EXAMPLE-SKU-1", vendor: "Example Vendor", quantity: 1, requires_shipping: true,
    taxable: true, gift_card: false, fulfillment_service: "manual", grams: 100, tax_lines: [], applied_discount: null, name: "Example Product - Small", properties: [], custom: false,
    price: "10.00", admin_graphql_api_id: gid("DraftOrderLineItem", 1000000031),
  }],
  api_client_id: null, shipping_address: ADDRESS, billing_address: ADDRESS, invoice_url: "https://shop.example.com/invoices/example-draft", created_on_api_version_handle: null,
  applied_discount: { description: "Example discount", value: "1.00", title: "Example Discount", amount: "1.00", value_type: "fixed_amount" }, order_id: null,
  shipping_line: { custom: true, handle: null, title: "Standard Shipping", price: "5.00" }, tax_lines: [{ rate: 0.1, title: "Example Tax", price: "1.00" }], tags: "example, placeholder",
  note_attributes: [], total_price: "15.00", subtotal_price: "9.00", total_tax: "1.00",
  payment_terms: { id: ID, payment_terms_name: "Net 5", payment_terms_type: "net", due_in_days: 5, created_at: AT, updated_at: AT, payment_schedules: [PAYMENT_SCHEDULE], can_pay_early: false },
  admin_graphql_api_id: gid("DraftOrder"), customer: EMBEDDED_CUSTOMER,
};
const DISPUTE = {
  id: ID, admin_graphql_api_id: gid("ShopifyPaymentsDispute"), order_id: ID, type: "chargeback", amount: "15.00", currency: "USD", reason: "general", network_reason_code: "EXAMPLE-1",
  status: "needs_response", evidence_due_by: LATER, evidence_sent_on: null, finalized_on: null, initiated_at: AT,
};

// ---- fulfilment orders --------------------------------------------------------------------------------------------------

const fulfillmentOrder = (status: string, more: Record<string, unknown> = {}, id = ID) => ({ id: gid("FulfillmentOrder", id), status, ...more });
const FULFILLMENT_ORDER_LINE = { id: gid("FulfillmentOrderLineItem"), quantity: 1 };
const HOLD = { id: gid("FulfillmentHold"), reason: "other", reason_notes: "Example hold note", held_by_requesting_app: true, handle: "example-hold", held_by_app: { id: gid("App") } };

// ---- returns ------------------------------------------------------------------------------------------------------------

const ORDER_REF = { id: ID, admin_graphql_api_id: gid("Order") };
const RETURN = { id: ID, admin_graphql_api_id: gid("Return") };
const RETURN_REQUESTED = {
  ...RETURN, status: "requested", order: ORDER_REF, total_return_line_items: 1, name: null, return_line_items: [], return_shipping_fees: [], exchange_line_items: [], total_exchange_line_items: 0,
  requested_at: AT,
};

// ---- the shop and its apps ------------------------------------------------------------------------------------------------

const SHOP = {
  id: ID, name: "Example Store", email: "store@example.com", domain: null, province: "Oregon", country: "US", address1: "100 Example Ave", zip: "97204", city: "Portland", source: null, phone: PHONE,
  latitude: null, longitude: null, primary_locale: "en", address2: null, created_at: null, updated_at: null, country_code: "US", country_name: "United States", currency: "USD",
  customer_email: "support@example.com", timezone: "(GMT-08:00) America/Los_Angeles", iana_timezone: null, shop_owner: "Alex Rivera", money_format: "${{amount}}",
  money_with_currency_format: "${{amount}} USD", weight_unit: "lb", province_code: "OR", taxes_included: null, auto_configure_tax_inclusivity: null, tax_shipping: null, county_taxes: null,
  plan_display_name: "Example Plan", plan_name: "example", has_discounts: false, has_gift_cards: false, myshopify_domain: null, google_apps_domain: null, google_apps_login_enabled: null,
  money_in_emails_format: "${{amount}}", money_with_currency_in_emails_format: "${{amount}} USD", eligible_for_payments: true, requires_extra_payments_agreement: false, password_enabled: null,
  has_storefront: true, finances: true, primary_location_id: ID, checkout_api_supported: true, multi_location_enabled: false, setup_required: false, pre_launch_enabled: false,
  enabled_presentment_currencies: ["USD"], marketing_sms_consent_enabled_at_checkout: false, marketing_email_consent_enabled_at_checkout: false, transactional_sms_disabled: false,
};
const COMPLIANCE_CUSTOMER = { id: ID, admin_graphql_api_id: gid("Customer"), email: EMAIL, phone: PHONE };
const PAYMENT_METHOD = {
  admin_graphql_api_id: gid("CustomerPaymentMethod", "example-payment-method"), token: "example-payment-method", customer_id: ID, admin_graphql_api_customer_id: gid("Customer"),
  instrument_type: "CustomerCreditCard", payment_instrument: { last_digits: "0000", month: 1, year: 2030, name: "Alex Rivera", brand: "example" }, resource_type: "Subscriptions",
};
const DISCOUNT = { admin_graphql_api_id: gid("DiscountCodeNode"), title: "Example Discount", status: "ACTIVE", created_at: AT, updated_at: AT };
const MARKET = { id: ID, name: "Example Market", type: "REGION", status: "ACTIVE" };

// ---- subscriptions ----------------------------------------------------------------------------------------------------------

const SELLING_PLAN_GROUP = {
  admin_graphql_api_id: gid("SellingPlanGroup"), id: ID, name: "Example Subscription", merchant_code: "example-subscription", admin_graphql_api_app: gid("App"), app_id: null, description: null,
  options: ["Delivery interval"], position: null, summary: "1 example plan",
  selling_plans: [{
    name: "Monthly", options: ["1 month"], position: null, description: null, billing_policy: { interval: "month", interval_count: 1, min_cycles: null, max_cycles: null },
    delivery_policy: { interval: "month", interval_count: 1, anchors: [], cutoff: null, pre_anchor_behavior: "asap" }, pricing_policies: [],
  }],
  product_variants: [], products: [],
};
const subscriptionContract = (status: string) => ({
  admin_graphql_api_id: gid("SubscriptionContract"), id: ID, billing_policy: { interval: "month", interval_count: 1, min_cycles: 1, max_cycles: 12 }, currency_code: "USD", customer_id: ID,
  admin_graphql_api_customer_id: gid("Customer"), delivery_policy: { interval: "month", interval_count: 1 }, status, admin_graphql_api_origin_order_id: gid("Order"), origin_order_id: ID,
  revision_id: "1000000001",
});
const billingCycle = (skipped: boolean) => ({
  subscription_contract_id: ID, cycle_start_at: AT, cycle_end_at: "2026-02-15T12:00:00Z", cycle_index: 1, contract_edit: null, billing_attempt_expected_date: "2026-02-15T12:00:00Z", skipped, edited: false,
});
const BILLING_ATTEMPT = {
  id: ID, admin_graphql_api_id: gid("SubscriptionBillingAttempt"), idempotency_key: "example-attempt-1", order_id: ID, admin_graphql_api_order_id: gid("Order"), subscription_contract_id: ID,
  admin_graphql_api_subscription_contract_id: gid("SubscriptionContract"), ready: true, error_message: null, error_code: null,
};
const failedAttempt = (error_code: string) => ({ ...BILLING_ATTEMPT, order_id: null, admin_graphql_api_order_id: null, error_message: "Example error message", error_code });

/** Keyed by the topic name a delivery carries in X-Shopify-Topic. */
export const SAMPLES: Record<string, unknown> = {
  "products/create": PRODUCT,
  "products/update": PRODUCT,
  "products/delete": { id: ID },
  "variants/in_stock": variant(1000000021, 1, "Small", "10.00"),
  "collections/create": COLLECTION,
  "collections/update": COLLECTION,
  "product_publications/update": { product_id: ID, admin_graphql_api_id: gid("Product"), channel: "google", published: true },
  "collection_publications/update": { collection_id: ID, admin_graphql_api_id: gid("Collection"), channel: "google", published: true },
  "collections/delete": { id: ID, published_scope: "web", admin_graphql_api_id: gid("Collection") },
  "inventory_levels/update": { inventory_item_id: ID, location_id: ID, available: 10, updated_at: AT, admin_graphql_api_id: `${gid("InventoryLevel")}?inventory_item_id=${ID}` },
  "inventory_transfers/cancel": { id: gid("InventoryTransfer"), happened_at: AT, origin: { id: gid("Location") }, destination: { id: gid("Location", 1000000002) }, status: "CANCELED" },
  "inventory_shipments/create": {
    id: gid("InventoryShipment"), inventory_transfer_id: gid("InventoryTransfer"), status: "DRAFT", happened_at: AT,
    tracking: { arrives_at: LATER, tracking_number: "12345", tracking_url: "https://carrier.example.com/12345", company: "Example" },
    line_items: [{ id: gid("InventoryShipmentLineItem"), quantity: 2 }],
  },
  "inventory_shipments/delete": { id: gid("InventoryShipment"), inventory_transfer_id: gid("InventoryTransfer"), happened_at: AT },
  "locations/create": LOCATION,
  "locations/update": LOCATION,
  "locations/deactivate": { ...LOCATION, active: false },
  "metafield_definitions/create": METAFIELD_DEFINITION,
  "metafield_definitions/update": METAFIELD_DEFINITION,
  "metafield_definitions/delete": { id: gid("MetafieldDefinition"), type: "ShopifyMetafields::Types::SingleLineTextFieldType", created_by_app_id: null },
  "metaobjects/create": METAOBJECT,
  "metaobjects/update": METAOBJECT,
  "metaobjects/delete": { id: gid("Metaobject"), type: "example_type", handle: "example-entry", created_by_app_id: gid("App") },

  "orders/create": ORDER,
  "orders/paid": ORDER,
  "orders/updated": ORDER,
  "orders/cancelled": ORDER,
  "orders/fulfilled": ORDER,
  "orders/partially_fulfilled": ORDER,
  "orders/edited": ORDER_EDITED,
  "orders/risk_assessment_changed": { provider_id: null, provider_title: null, risk_level: "LOW", created_at: null, order_id: null, admin_graphql_api_order_id: null },
  "refunds/create": REFUND,
  "fulfillments/create": FULFILLMENT,
  "fulfillments/update": FULFILLMENT,
  "draft_orders/create": DRAFT_ORDER,
  "draft_orders/update": DRAFT_ORDER,
  "draft_orders/delete": { id: ID },
  "disputes/create": DISPUTE,
  "disputes/update": DISPUTE,

  "fulfillment_events/create": {
    id: ID, fulfillment_id: ID, status: "in_transit", message: "Example message", happened_at: AT, city: null, province: null, country: "US", zip: null, address1: null, latitude: null, longitude: null,
    shop_id: ID, created_at: AT, updated_at: AT, estimated_delivery_at: null, order_id: ID, admin_graphql_api_id: gid("FulfillmentEvent"),
  },
  "fulfillment_orders/order_routing_complete": { fulfillment_order: fulfillmentOrder("open") },
  "fulfillment_orders/hold_released": { fulfillment_order: fulfillmentOrder("open") },
  "fulfillment_orders/rescheduled": { fulfillment_order: fulfillmentOrder("scheduled", { fulfill_at: LATER }) },
  "fulfillment_orders/placed_on_hold": {
    fulfillment_order: fulfillmentOrder("on_hold", { fulfillment_holds: [HOLD] }), remaining_fulfillment_order: fulfillmentOrder("open", {}, 1000000002),
    held_fulfillment_order_line_items: [FULFILLMENT_ORDER_LINE], created_fulfillment_hold: HOLD,
  },
  "fulfillment_orders/moved": {
    original_fulfillment_order: fulfillmentOrder("closed", { assigned_location_id: gid("Location") }),
    moved_fulfillment_order: fulfillmentOrder("open", { assigned_location_id: gid("Location", 1000000002) }, 1000000002),
    destination_location_id: gid("Location", 1000000002), fulfillment_order_line_items_requested: [FULFILLMENT_ORDER_LINE], source_location: { id: gid("Location") },
  },
  "fulfillment_orders/fulfillment_request_submitted": {
    original_fulfillment_order: fulfillmentOrder("open", { request_status: "unsubmitted" }), submitted_fulfillment_order: fulfillmentOrder("open", { request_status: "submitted" }),
    fulfillment_order_merchant_request: { id: gid("FulfillmentOrderMerchantRequest"), message: "Example message" },
  },
  "fulfillment_orders/fulfillment_request_accepted": { fulfillment_order: fulfillmentOrder("in_progress", { request_status: "accepted" }), message: "Example message" },
  "fulfillment_orders/fulfillment_request_rejected": { fulfillment_order: fulfillmentOrder("open", { request_status: "rejected" }), message: "Example message" },
  "shipping_labels/carrier_adjustment": { id: gid("ShippingLabelLedgerEntry"), label_id: gid("ShippingLabel"), order_id: gid("Order"), fulfillment_id: null, currency: "USD", carrier_cost: "1.25", platform_fee: "0.06", billed: "1.31", billing_mode: "platform_consolidated", provider_reference: "adj_example", reason: "Reweighed by the carrier", declared_weight_grams: 454, actual_weight_grams: 680 },
  "fulfillment_orders/cancellation_request_submitted": {
    fulfillment_order: fulfillmentOrder("open", { request_status: "cancellation_requested" }),
    fulfillment_order_merchant_request: { id: gid("FulfillmentOrderMerchantRequest"), message: "Example message", kind: "CANCELLATION_REQUEST" },
  },
  "fulfillment_orders/cancellation_request_accepted": { fulfillment_order: fulfillmentOrder("open", { request_status: "cancellation_accepted" }), message: "Example message" },
  "fulfillment_orders/cancellation_request_rejected": { fulfillment_order: fulfillmentOrder("open", { request_status: "cancellation_rejected" }), message: "Example message" },
  "fulfillment_orders/fulfillment_service_failed_to_complete": { fulfillment_order: fulfillmentOrder("incomplete", { request_status: "closed" }), message: "Example message" },

  "reverse_deliveries/attach_deliverable": {
    id: ID, admin_graphql_api_id: gid("ReverseDelivery"), return: RETURN,
    shipping_deliverable: {
      tracking: { carrier_name: "USPS", tracking_number: "9400111899220000000000", tracking_url: "https://example.com/tracking/return" },
      label: { public_file_url: "https://example.com/labels/return.pdf", created_at: AT },
    },
  },
  "reverse_fulfillment_orders/dispose": {
    id: ID, admin_graphql_api_id: gid("ReverseFulfillmentOrder"),
    dispositions: [{
      reverse_fulfillment_order_line_item: { id: ID, admin_graphql_api_id: gid("ReverseFulfillmentOrderLineItem") },
      reverse_delivery_line_item: null, type: "restocked", location: { id: ID, admin_graphql_api_id: gid("Location") }, quantity: 1,
    }],
    total_dispositions: 1,
  },
  "returns/update": {
    admin_graphql_api_id: gid("Return"),
    return_line_items: { removals: [{ admin_graphql_api_id: gid("ReturnLineItem"), delta: 2 }] },
    restocking_fees: { updates: [], removals: [] },
    return_shipping_fees: { updates: [], removals: [] },
  },
  "returns/request": RETURN_REQUESTED,
  "returns/approve": {
    ...RETURN_REQUESTED, status: "open", return_shipping_fees: [{ id: ID, admin_graphql_api_id: gid("ReturnShippingFee"), price: money("5.00") }],
    exchange_line_items: [{ id: ID, admin_graphql_api_id: gid("ExchangeLineItem"), line_item: null }], total_exchange_line_items: 1,
  },
  // Archway sends its own return record for this topic.
  "returns/process": {
    ...RETURN, name: "#1001-R1", status: "OPEN", order_id: ID, order_name: "#1001", order_admin_graphql_api_id: gid("Order"), requested_at: AT, approved_at: AT, closed_at: null, updated_at: AT,
    decline: null,
    return_line_items: [{ id: "example-return-line", line_item_id: "example-order-line", quantity: 1, return_reason: "OTHER", customer_note: null, processed_quantity: 1, restocked_quantity: 0 }],
  },
  "returns/decline": { ...RETURN, status: "declined", order: ORDER_REF, decline: { reason: "other", note: "Example decline note" } },
  "returns/cancel": { ...RETURN, order_id: ID, status: "canceled" },
  "returns/close": { ...RETURN, order_id: ID, status: "closed" },
  "returns/reopen": { ...RETURN, order_id: ID, status: "open" },

  "customers/create": CUSTOMER,
  "customers/update": CUSTOMER,
  "customers/enable": CUSTOMER,
  "customers/delete": { id: ID, tax_exemptions: [], admin_graphql_api_id: gid("Customer") },
  "customers/merge": {
    admin_graphql_api_customer_kept_id: gid("Customer"), admin_graphql_api_customer_deleted_id: gid("Customer", 1000000002), admin_graphql_api_job_id: null, status: "failed",
    errors: [{ customer_ids: [ID], field: "example_field", message: "Example error message" }],
  },
  "customers_email_marketing_consent/update": {
    customer_id: ID, email_address: EMAIL, email_marketing_consent: { state: "subscribed", opt_in_level: null, consent_updated_at: null },
  },
  "customers_marketing_consent/update": {
    id: ID, phone: PHONE, sms_marketing_consent: { state: "subscribed", opt_in_level: "single_opt_in", consent_updated_at: AT, consent_collected_from: "other" },
  },
  "customers/data_request": { shop_id: ID, shop_domain: SHOP_DOMAIN, customer: COMPLIANCE_CUSTOMER, orders_requested: [ID], data_request: { id: ID } },
  "customers/redact": { shop_id: ID, shop_domain: SHOP_DOMAIN, customer: COMPLIANCE_CUSTOMER, orders_to_redact: [ID] },
  "shop/redact": { shop_id: ID, shop_domain: SHOP_DOMAIN },
  "customer_payment_methods/create": PAYMENT_METHOD,
  "customer_payment_methods/update": PAYMENT_METHOD,
  "customer_payment_methods/revoke": PAYMENT_METHOD,

  "shop/update": SHOP,
  "app/uninstalled": SHOP,
  "bulk_operations/finish": { admin_graphql_api_id: gid("BulkOperation"), completed_at: AT, created_at: AT, error_code: null, status: "completed", type: "query" },
  "app/scopes_update": {
    id: ID, admin_graphql_api_id: gid("AppInstallation"), shop_id: gid("Shop"), previous: ["read_products"], current: ["read_products", "write_products"], updated_at: AT,
  },
  "markets/create": MARKET,
  "markets/update": MARKET,
  "markets/delete": { id: ID },
  "markets_backup_region/update": { admin_graphql_api_id: gid("MarketRegion"), code: "US" },
  "discounts/create": DISCOUNT,
  "discounts/update": DISCOUNT,
  // Shopify 2026-10: one code per event.
  "discounts/redeemcode_added": { admin_graphql_api_id: gid("DiscountCodeNode"), redeem_code: { id: gid("DiscountRedeemCode"), code: "code1" }, updated_at: AT },
  "discounts/redeemcode_removed": { admin_graphql_api_id: gid("DiscountCodeNode"), redeem_code: { id: gid("DiscountRedeemCode"), code: "code1" }, updated_at: AT },
  "discounts/delete": { admin_graphql_api_id: gid("DiscountCodeNode"), deleted_at: AT },

  "selling_plan_groups/create": SELLING_PLAN_GROUP,
  "selling_plan_groups/update": SELLING_PLAN_GROUP,
  "selling_plan_groups/delete": { admin_graphql_api_id: gid("SellingPlanGroup"), id: ID },
  "subscription_contracts/create": subscriptionContract("active"),
  "subscription_contracts/update": subscriptionContract("active"),
  "subscription_contracts/activate": subscriptionContract("active"),
  "subscription_contracts/pause": subscriptionContract("paused"),
  "subscription_contracts/cancel": subscriptionContract("cancelled"),
  "subscription_contracts/fail": subscriptionContract("failed"),
  "subscription_contracts/expire": subscriptionContract("expired"),
  "subscription_billing_cycles/skip": billingCycle(true),
  "subscription_billing_cycles/unskip": billingCycle(false),
  "subscription_billing_attempts/success": BILLING_ATTEMPT,
  "subscription_billing_attempts/failure": failedAttempt("payment_method_declined"),
  "subscription_billing_attempts/challenged": failedAttempt("authentication_error"),
};
