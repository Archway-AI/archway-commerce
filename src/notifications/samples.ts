// Realistic Shopify-shaped Liquid contexts for every notification handle.
// Used for live preview against a sample order, test emails, and strict default-template verification.
import { DEFAULT_THEME, emailBrand } from "../checkout/theme.ts";
import type { NotificationHandle } from "./catalogue.ts";
import { copyContext, NO_COPY } from "./copy.ts";

export type SampleShopInfo = {
  name?: string;
  email?: string | null;
  currency?: string;
  moneyFormat?: string;
  url?: string;
};

export function sampleContextFor(handle: NotificationHandle, shopInfo: SampleShopInfo = {}): Record<string, unknown> {
  const currency = (shopInfo.currency ?? "USD").toUpperCase();
  const shopName = shopInfo.name || "Archway Goods";
  const shopEmail = shopInfo.email || "orders@archway-goods.example";
  // shop.url is what live mail gets (the shop's storefront address, empty when unset); only the sample's own links fall back to an example.
  const liveShopUrl = (shopInfo.url ?? "").replace(/\/+$/, "");
  const shopUrl = liveShopUrl || "https://shop.archway-goods.example";

  const shop = {
    name: shopName,
    email: shopEmail,
    currency,
    money_format: shopInfo.moneyFormat ?? "${{amount}}",
    url: liveShopUrl,
  };

  const customer = {
    first_name: "Alex",
    last_name: "Rivera",
    name: "Alex Rivera",
    email: "alex.rivera@example.com",
    phone: "+1 416-555-0199",
    orders_count: 3,
    accepts_marketing: true,
    account_activation_url: `${shopUrl}/account/activate/sample-token`,
    reset_password_url: `${shopUrl}/account/reset/sample-token`,
    account_url: `${shopUrl}/account`,
  };

  const lineItems = [
    {
      title: "Canvas Chore Jacket",
      variant_title: "Medium / Olive",
      sku: "CJ-MED-OLV",
      quantity: 1,
      price: 12000,
      original_line_price: 12000,
      line_level_total_discount: 0,
      final_line_price: 12000,
      variant: { title: "Medium / Olive", sku: "CJ-MED-OLV" },
      properties: [["Monogram", "A.R."]],
    },
    {
      title: "Heavyweight Cotton Tee",
      variant_title: "Default Title",
      sku: "CT-BLK",
      quantity: 2,
      price: 3500,
      original_line_price: 7000,
      line_level_total_discount: 0,
      final_line_price: 7000,
      variant: { title: "Default Title", sku: "CT-BLK" },
      properties: [],
    },
  ];

  const discounts = [{ code: "WELCOME10", amount: 1900 }];

  const shippingAddress = {
    name: "Alex Rivera",
    address1: "120 Queen Street West",
    address2: "Suite 400",
    city: "Toronto",
    province_code: "ON",
    zip: "M5H 2N2",
    country: "CA",
    lines: ["Alex Rivera", "120 Queen Street West", "Suite 400", "Toronto, ON M5H 2N2", "CA"],
  };

  const giftCards = [{ code: "ARCH-GIFT-2026-ABCD", initial_value: 5000, balance: 5000, currency, expires_on: "2027-12-31" }];

  const order = {
    name: "#1001",
    order_number: 1001,
    email: customer.email,
    currency,
    financial_status: "paid",
    fulfillment_status: "fulfilled",
    created_at: "2026-12-06T14:24:00Z",
    subtotal_price: 19000,
    discounts_amount: 1900,
    shipping_price: 1200,
    taxes_included: false,
    tax_price: 2223,
    total_price: 20523,
    cancel_reason: "Customer changed mind",
    cancelled_at: "2026-12-06T15:00:00Z",
    note: "Leave at front desk",
    tags: "vip",
    order_status_url: `${shopUrl}/orders/status/sample-1001`,
    confirmation_url: `${shopUrl}/orders/thanks?session_id=sample-1001`,
    line_items: lineItems,
    discounts,
    shipping_address: shippingAddress,
    billing_address: shippingAddress,
    shipping_method: { title: "Standard Shipping" },
    gift_cards: giftCards,
    customer,
  };

  const fulfillment = {
    tracking_company: "UPS",
    tracking_number: "1Z999AA10123456784",
    tracking_url: "https://www.ups.com/track?tracknum=1Z999AA10123456784",
    shipment_status: handle === "out_for_delivery" ? "out_for_delivery" : handle === "delivered" ? "delivered" : "in_transit",
    line_items: lineItems,
    fulfillment_line_items: lineItems.map((line_item) => ({ quantity: line_item.quantity, line_item })),
  };

  const refund = {
    amount: 3500,
    refunded_total: 3500,
    order_total: 20523,
    is_full: false,
    note: "Item returned",
    created_at: "2026-12-06T16:00:00Z",
    refund_line_items: [{ quantity: 1, subtotal: 3500, line_item: lineItems[1] }],
  };

  const giftCard = {
    code: "ARCH-GIFT-2026-ABCD",
    initial_value: 5000,
    balance: 5000,
    currency,
    expires_on: "2027-12-31",
    recipient: { name: customer.name, email: customer.email },
  };

  const checkout = {
    id: "chk_sample_1001",
    email: customer.email,
    currency,
    line_items: lineItems,
    subtotal_price: 19000,
    total_price: 19000,
    url: `${shopUrl}/cart`,
    abandoned_checkout_url: `${shopUrl}/cart`,
  };

  const draftOrder = {
    name: "#D101",
    invoice_url: `${shopUrl}/invoices/sample-d101`,
    subtotal_price: 19000,
    shipping_price: 1200,
    taxes_included: false,
    tax_price: 2223,
    total_price: 22423,
    line_items: lineItems,
    note: "Net 15 invoice",
  };

  const returnObj = {
    name: "#1001-R1",
    id: "ret_sample_1",
    status: handle === "return_approved" ? "open" : handle === "return_declined" ? "declined" : "requested",
    order_name: order.name,
    decline_reason: "Return window expired",
    decline_note: "Items must be returned within 30 days of delivery.",
    return_line_items: [{ title: "Canvas Chore Jacket", variant_title: "Medium / Olive", quantity: 1, reason: "SIZE_TOO_SMALL" }],
  };

  const exchange = {
    name: "#1001-EX1",
    order_name: order.name,
    return_line_items: [{ title: "Canvas Chore Jacket (Medium / Olive)", quantity: 1 }],
    add_items: [{ title: "Canvas Chore Jacket (Large / Olive)", quantity: 1 }],
    total_price: 0,
  };

  const location = {
    name: "Queen West Flagship",
    address: "120 Queen Street West, Toronto, ON M5H 2N2",
    instructions: "Bring your order confirmation email and photo ID.",
  };

  // Order edit, balance, payment and account samples for the templates added with notifications parity.
  const orderEdit = {
    additions: [{ title: "Wool Beanie / Charcoal", quantity: 1 }],
    removals: [{ title: "Linen Tote Bag", quantity: 1 }],
    price_difference: -500,
    price_difference_abs: 500,
  };

  const invoice = { url: `${shopUrl}/orders/pay/sample-1001`, due_date: "2026-12-20", overdue: false };

  const transaction = { amount: 20523, gateway_display_name: "Visa ending in 4242", created_at: "2026-12-06T14:25:00Z" };

  const paymentMethod = { brand: "Visa", last_digits: "4242", expiry: "08/2027", url: `${shopUrl}/account/payment-methods/sample-token` };

  const issuedStoreCredit = { amount: 2500, balance: 4000, expires_at: "2027-06-30" };

  const giftCardPurchase = {
    initial_value: 5000,
    last_characters: "ABCD",
    send_on: "2026-12-24",
    recipient: { name: "Jordan Lee", email: "jordan.lee@example.com" },
  };

  const returnLabel = { tracking_url: `${shopUrl}/returns/track/sample-1001-r1`, url: `${shopUrl}/returns/labels/sample-1001-r1`, tracking_company: "Canada Post", tracking_number: "7023 4567 8901 2345" };

  const dispute = { id: "dp_sample_1001", kind: "chargeback", amount: "205.23", currency, reason: "fraudulent", evidence_due_by: "2026-12-27" };

  const fulfillmentRequest = {
    service_name: "Northside Fulfillment",
    message: "Please use the gift wrap for this order.",
    line_items: lineItems.map((l) => ({ title: l.title, variant_title: l.variant_title, sku: l.sku, quantity: l.quantity })),
  };

  const inventoryLevel = {
    product_title: "Canvas Chore Jacket",
    variant_title: "Medium / Olive",
    sku: "CJ-MED-OLV",
    available: 2,
    threshold: 5,
    location_name: "Queen West Flagship",
  };

  const staffPath = handle === "staff_new_order" ? "/orders/1001" : handle === "staff_new_draft_order" ? "/drafts/sample"
    : handle === "staff_order_dispute_update" ? "/finance/disputes/dp_sample_1001" : "";
  return {
    ...(staffPath ? { admin_url: "https://admin.example" + staffPath } : {}),
    ...(staffPath || handle === "staff_new_return_request" ? { can_reply: true } : {}),
    shop,
    order,
    currency,
    name: handle === "draft_order_invoice" || handle === "staff_new_draft_order" ? draftOrder.name : order.name,
    order_number: order.order_number,
    email: order.email,
    financial_status: order.financial_status,
    fulfillment_status: order.fulfillment_status,
    created_at: order.created_at,
    subtotal_price: order.subtotal_price,
    discounts_amount: order.discounts_amount,
    shipping_price: order.shipping_price,
    taxes_included: order.taxes_included,
    tax_price: order.tax_price,
    total_price: handle === "draft_order_invoice" ? draftOrder.total_price : order.total_price,
    cancel_reason: order.cancel_reason,
    order_status_url: order.order_status_url,
    confirmation_url: order.confirmation_url,
    line_items: lineItems,
    discounts,
    shipping_address: shippingAddress,
    billing_address: shippingAddress,
    shipping_method: order.shipping_method,
    gift_cards: giftCards,
    customer,
    fulfillment,
    fulfillments: [fulfillment],
    refund,
    refunds: [refund],
    gift_card: handle === "gift_card_receipt" ? giftCardPurchase : giftCard,
    checkout,
    draft_order: draftOrder,
    return: handle === "staff_new_return_request" ? {
      ...returnObj, review_url: "https://admin.example/returns/sample",
      return_line_items: [{ title: "Serving bowl, moss", quantity: 1, reason: "DAMAGED", customer_note: "The rim is chipped." }],
    } : returnObj,
    exchange,
    location,
    inventory_level: inventoryLevel,
    product: { title: "Canvas Chore Jacket", url: `${shopUrl}/products/canvas-chore-jacket` },
    variant: { title: "Medium / Olive" },
    // Top-level aliases every delivered mail gets (deliver-hook.ts): shop_name beside shop.name, order_name beside name.
    shop_name: shopName,
    order_name: handle === "draft_order_invoice" || handle === "staff_new_draft_order" ? draftOrder.name : order.name,
    "has_high_risks?": false,
    order_edit: orderEdit,
    outstanding_amount: handle === "order_payment_receipt" ? 0 : 5000,
    invoice,
    transaction,
    payment_method: paymentMethod,
    issued_store_credit: issuedStoreCredit,
    return_label: returnLabel,
    dispute,
    fulfillment_request: fulfillmentRequest,
    invite: { custom_message: "" },
    email_change: { new_email: "alex.r@example.com", confirmation_url: `${shopUrl}/account/email/confirm/sample-token` },
    marketing_confirmation: { url: `${shopUrl}/account/subscribe/confirm/sample-token` },
    message: {
      subject: "",
      body: "Your custom engraving is finished and looks great. We will ship it with the rest of your order tomorrow.",
      sender_name: "Sam",
    },
    // The default look; a preview or test email of a themed shop replaces it with the shop's own (service.ts).
    brand: emailBrand(DEFAULT_THEME),
    // The default wording (no structured copy); a preview or test email replaces it with the shop's own and the draft's (service.ts).
    copy: copyContext(NO_COPY, {}),
  };
}
