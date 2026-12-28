// Shopify-shaped Settings > Notifications catalogue with default Liquid templates.
// Each entry defines its handle, category/group, whether Shopify allows disabling it,
// documented Liquid variables, and default Liquid subject and HTML body.
import { CSS } from "../email/templates.ts";
import type { CopyField } from "./copy.ts";

export type NotificationCategory = "customer" | "staff";
export type NotificationGroup =
  | "Orders"
  | "Checkout"
  | "Shipping"
  | "Payments"
  | "Local pickup"
  | "Local delivery"
  | "Gift cards"
  | "Store credit"
  | "Customer"
  | "Saved payment methods"
  | "Returns"
  | "Fulfillment requests"
  | "Staff notifications";

export type VariableDoc = { name: string; description: string };

export type NotificationSpec = {
  handle: NotificationHandle;
  title: string;
  description: string;
  category: NotificationCategory;
  group: NotificationGroup;
  canDisable: boolean;
  defaultEnabled: boolean;
  /**
   * The outbox topic whose rows src/email/deliver.ts turns into this mail, or null when nothing sends it automatically yet: the merchant
   * can still edit, preview and test it, and the admin labels it "Not sent automatically". A test holds every non-null topic to DISPATCHED_TOPICS.
   */
  topic: string | null;
  variables: readonly VariableDoc[];
  defaultSubject: string;
  defaultBody: string;
  defaultText?: string;
  /** The pieces of the default wording a shop may change (copy.ts): every mail has a heading and a closing line; most an opening line and a button. */
  copyFields: readonly CopyField[];
  /** The default wording of each piece the shop may change, as template source (the closing line has none: it is added only when set). */
  defaultCopy: Partial<Record<CopyField, string>>;
  /** Pieces this mail has whose default shows values plain text cannot hold (an amount, a return's name): they keep the default wording. */
  lockedCopyFields: readonly CopyField[];
};
type BaseSpec = Omit<NotificationSpec, "copyFields" | "defaultCopy" | "lockedCopyFields">;

export const NOTIFICATION_HANDLES = [
  // Customer — Orders
  "order_confirmation",
  "order_edited",
  "draft_order_invoice",
  "order_cancelled",
  "order_refund",
  "order_invoice",
  "order_link",
  // Customer — Payments
  "order_payment_receipt",
  "pending_payment_success",
  "pending_payment_error",
  "payment_reminder",
  // Customer — Checkout
  "abandoned_checkout",
  "payment_error",
  // Customer — Shipping
  "shipping_confirmation",
  "shipping_update",
  "out_for_delivery",
  "delivered",
  // Customer — Local pickup
  "local_pickup_ready",
  "local_pickup_picked_up",
  // Customer — Local delivery
  "local_delivery_out_for_delivery",
  "local_delivery_delivered",
  "local_delivery_missed",
  // Customer — Gift cards
  "gift_card_created",
  "gift_card_receipt",
  // Customer — Store credit
  "store_credit_issued",
  // Customer — Back in stock
  "back_in_stock",
  // Customer — Customer accounts
  "customer_account_invite",
  "customer_account_welcome",
  "customer_password_reset",
  "customer_email_change_confirmation",
  "customer_marketing_confirmation",
  "contact_customer",
  // Customer — Saved payment methods
  "customer_payment_method_add_request",
  "customer_payment_method_update_request",
  "customer_payment_method_restore_request",
  // Customer — Returns & exchanges
  "return_request_confirmation",
  "return_approved",
  "return_declined",
  "return_received",
  "exchange_created",
  "return_label_created",
  // Staff
  "staff_new_order",
  "staff_new_draft_order",
  "staff_order_dispute_update",
  "staff_new_return_request",
  "staff_low_stock",
  // Fulfillment services
  "fulfillment_request_notification",
] as const;

export type NotificationHandle = (typeof NOTIFICATION_HANDLES)[number];

export const isNotificationHandle = (value: unknown): value is NotificationHandle =>
  typeof value === "string" && (NOTIFICATION_HANDLES as readonly string[]).includes(value);

/**
 * Every default body's frame. Its styles, logo and notes come from `brand` (src/checkout/theme.ts emailBrand), which Archway builds from the shop's
 * parsed checkout theme: style strings from validated tokens, the logo only while it is on one of the shop's hosts, and the notes as plain text. Without
 * a theme the default template supplies its own header and primary action. Custom templates retain their original brand tokens.
 */
const emailShell = (titleExpr: string, inner: string, staff = false): string => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${titleExpr}</title></head>
<body style="{% if brand.themed %}{{ brand.body_style }}{% else %}margin:0;background:#ffffff;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.45;color:#1a1a1a;{% endif %}">
<div style="{% if brand.themed %}{{ brand.card_style }}{% else %}max-width:600px;margin:0 auto;padding:16px;box-sizing:border-box;border-radius:12px;overflow-wrap:anywhere;{% endif %}">
{% if brand.themed %}<div style="{{ brand.header_style }}">{% if brand.logo_url != blank %}<img src="{{ brand.logo_url }}" alt="{{ shop.name }}" height="{{ brand.logo_height }}" style="display:block;border:0;height:{{ brand.logo_height }}px;width:auto;max-width:100%;">{% else %}{{ shop.name }}{% endif %}</div>{% else %}<p style="margin:0 0 12px;font-size:14px;font-weight:500;color:#1a1a1a;">{{ shop.name }}</p>{% endif %}{% if brand.header_note != blank %}
<p style="margin:0 0 16px;font-size:14px;color:#4a4a4a;">{{ brand.header_note }}</p>{% endif %}
<div style="min-height:240px;">
${inner}{% if copy.footer_text != blank %}
<p style="margin:24px 0 0;padding-top:16px;border-top:1px solid #e5e5e0;">{{ copy.footer_text }}</p>{% endif %}
</div>
<footer style="margin:12px -16px 0;padding:12px 16px 0;border-top:1px solid #eaeaea;font-size:14px;${staff ? "font-weight:500;" : ""}">{{ shop.name }}</footer>{% if brand.footer_note != blank %}
<p style="margin:24px 0 0;font-size:14px;color:#4a4a4a;">{{ brand.footer_note }}</p>{% endif %}
</div>
</body>
</html>`;

/** A link's style: the theme's accent (brand.link_style). */
const LINK = "{{ brand.link_style }}";

const staffButton = (url: string, label: string) =>
  `{% if ${url} != blank %}<p style="margin:12px 0 0;"><a href="{{ ${url} }}" style="display:inline-block;background:#1c1917;color:white;text-decoration:none;border-radius:6px;padding:7px 12px;font-size:13px;line-height:18px;font-weight:500;">${label}</a></p><p style="margin:4px 0 0;font-size:13px;color:#57534e;">Use the button above to act in Admin.</p>{% endif %}`;

const SHIPMENT_TRACKING = `{% if fulfillment.tracking_number != "" or fulfillment.tracking_url != "" %}<h2 style="font-size:18px;margin:24px 0 8px;">Tracking</h2>
<p style="margin:0;">{% if fulfillment.tracking_company != "" %}{{ fulfillment.tracking_company }}<br>{% endif %}{% if fulfillment.tracking_number != "" %}Tracking number: <strong>{{ fulfillment.tracking_number }}</strong>{% endif %}</p>
{% if fulfillment.tracking_url != "" %}<p style="margin:16px 0 0;"><a href="{{ fulfillment.tracking_url }}" style="${LINK}">Track shipment</a></p>{% endif %}{% endif %}
{% if order_status_url != "" %}<p style="margin:24px 0 0;"><a href="{{ order_status_url }}" style="{% if brand.themed %}{{ brand.link_style }}{% else %}color:#57534e;text-decoration:none;{% endif %}">Check your order status</a></p>{% endif %}`;

// The provider supplies a decimal amount. Keep every digit, including whole major units.
const DISPUTE_AMOUNT = '{% case dispute.currency %}{% when "USD" %}${{ dispute.amount }}{% when "GBP" %}£{{ dispute.amount }}{% when "EUR" %}€{{ dispute.amount }}{% when "JPY" %}¥{{ dispute.amount }}{% else %}{{ dispute.amount }} {{ dispute.currency }}{% endcase %}';
const DISPUTE_REASON = `{% if dispute.reason == "fraudulent" %}Suspected fraud{% elsif dispute.reason == blank %}Not known{% else %}{{ dispute.reason | replace: "_", " " | capitalize }}{% endif %}`;

const SHOP_VARS: readonly VariableDoc[] = [
  { name: "shop.name", description: "Store name" },
  { name: "shop_name", description: "Store name (top-level alias of shop.name)" },
  { name: "shop.email", description: "Store contact email" },
  { name: "shop.url", description: "Storefront URL" },
];

const ORDER_CORE_VARS: readonly VariableDoc[] = [
  ...SHOP_VARS,
  { name: "name", description: "Order name (for example #1001)" },
  { name: "order.name", description: "Order name (nested)" },
  { name: "order_name", description: "Order name (top-level alias of name)" },
  { name: "order_number", description: "Numeric order number" },
  { name: "customer.first_name", description: "Customer first name" },
  { name: "customer.email", description: "Customer email address" },
  { name: "line_items", description: "Items in the order (title, variant_title, quantity, price, original_line_price, final_line_price after line discounts, line_level_total_discount, properties: the [name, value] pairs a shopper may see)" },
  { name: "subtotal_price", description: "Order subtotal (use | money_with_currency)" },
  { name: "shipping_price", description: "Shipping charge (use | money_with_currency)" },
  { name: "taxes_included", description: "Whether prices include tax" },
  { name: "tax_price", description: "Tax total (use | money_with_currency)" },
  { name: "total_price", description: "Order total (use | money_with_currency)" },
  { name: "shipping_address", description: "Shipping address (name, address1, address2, city, province_code, zip, country)" },
  { name: "order_status_url", description: "Link to the customer order status page" },
];

const SHIPPING_VARS: readonly VariableDoc[] = [
  ...SHOP_VARS,
  { name: "name", description: "Order name (for example #1001)" },
  { name: "fulfillment.tracking_company", description: "Shipping carrier name" },
  { name: "fulfillment.tracking_number", description: "Carrier tracking number" },
  { name: "fulfillment.tracking_url", description: "Carrier tracking link" },
  { name: "fulfillment.fulfillment_line_items", description: "Items included in this shipment" },
  { name: "order_status_url", description: "Link to the customer order status page" },
];

const LOCAL_VARS: readonly VariableDoc[] = [
  ...SHOP_VARS,
  { name: "name", description: "Order name (for example #1001)" },
  { name: "location.name", description: "Location the order is collected from or delivered by" },
  { name: "location.instructions", description: "The location's delivery or pickup instructions" },
  { name: "fulfillment.fulfillment_line_items", description: "Items included in this fulfillment" },
  { name: "order_status_url", description: "Link to the customer order status page" },
];

const PAYMENT_METHOD_VARS: readonly VariableDoc[] = [
  ...SHOP_VARS,
  { name: "customer.first_name", description: "Customer first name" },
  { name: "payment_method.brand", description: "Card brand or payment type of the saved method" },
  { name: "payment_method.last_digits", description: "Last digits of the saved card" },
  { name: "payment_method.expiry", description: "Expiry month and year of the saved card" },
  { name: "payment_method.url", description: "Secure link where the customer adds or updates the method" },
];

/** A table of a fulfilment's items with their quantities, under a caption. */
const ITEMS_TABLE = (caption: string) => `<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
<caption style="text-align:left;font-size:18px;font-weight:700;padding-bottom:8px;">${caption}</caption>
<tbody>
{% for item in fulfillment.fulfillment_line_items %}<tr><td style="${CSS.cell}">{{ item.line_item.title }}{% if item.line_item.variant_title != "" and item.line_item.variant_title != "Default Title" %}<br><span style="color:#4a4a4a;">{{ item.line_item.variant_title }}</span>{% endif %}</td><td style="${CSS.cell}${CSS.right}">Quantity: {{ item.quantity }}</td></tr>
{% endfor %}</tbody>
</table>`;

const BASE_CATALOGUE: Record<NotificationHandle, BaseSpec> = {
  order_confirmation: {
    handle: "order_confirmation",
    title: "Order confirmation",
    description: "Sent automatically to the customer after they place an order.",
    category: "customer",
    group: "Orders",
    canDisable: false,
    defaultEnabled: true,
    topic: "orders/create",
    variables: [
      ...ORDER_CORE_VARS,
      { name: "discounts", description: "Applied discounts (code, amount)" },
      { name: "discounts_amount", description: "Total discount amount" },
      { name: "gift_cards", description: "Gift cards purchased in this order (code, initial_value)" },
      { name: "confirmation_url", description: "Link to the order confirmation page" },
    ],
    defaultSubject: "Order {{ name }} confirmed",
    defaultBody: emailShell(
      "Order {{ name }} confirmed",
      `<h1 style="font-size:24px;font-weight:600;margin:0 0 8px;">Thank you for your order</h1>
<p style="margin:0 0 16px;">Order <strong>{{ name }}</strong> is confirmed. We will email you again if anything changes.</p>
{% if confirmation_url != "" %}<p style="margin:0 0 16px;"><a href="{{ confirmation_url }}" style="${LINK}">View your order confirmation page</a></p>{% endif %}
<table aria-label="Items" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;border-top:1px solid #e5e5e0;">
<thead style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);"><tr><th scope="col">Item</th><th scope="col">Price</th></tr></thead>
<tbody>
{% for line in line_items %}<tr>
<td style="${CSS.cell}">
<table role="presentation" cellspacing="0" cellpadding="0"><tr>
<td style="padding-right:12px;"><div aria-hidden="true" style="width:48px;line-height:48px;text-align:center;border-radius:8px;background:#f5f5f4;color:#57534e;font-size:18px;">{{ line.title | strip | slice: 0, 1 | upcase }}</div></td>
<td style="font-size:13px;"><span style="font-size:14px;font-weight:500;">{{ line.title }}</span>{% if line.variant_title != "" and line.variant_title != "Default Title" %}<br><span style="color:#4a4a4a;">{{ line.variant_title }}</span>{% endif %}{% for p in line.properties %}<br><span style="color:#4a4a4a;">{{ p.first }}: {{ p.last }}</span>{% endfor %}<br><span style="color:#4a4a4a;">Quantity: {{ line.quantity }}</span></td>
</tr></table>
</td>
<td style="${CSS.cell}${CSS.right}vertical-align:middle;">{{ line.original_line_price | money_with_currency }}</td>
</tr>{% endfor %}</tbody>
</table>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-top:16px;">
<caption style="text-align:left;font-size:18px;font-weight:700;padding-bottom:8px;">Order summary</caption>
<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:400;">Subtotal</th><td style="${CSS.cell}${CSS.right}font-weight:400;">{{ subtotal_price | money_with_currency }}</td></tr>
{% if discounts_amount > 0 %}<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:400;">Discount{% if discounts.size > 0 %} ({% for d in discounts %}{{ d.code }}{% unless forloop.last %}, {% endunless %}{% endfor %}){% endif %}</th><td style="${CSS.cell}${CSS.right}font-weight:400;">&minus;{{ discounts_amount | money_with_currency }}</td></tr>
{% endif %}<tr><th scope="row" style="${CSS.cell}text-align:left;font-size:13px;color:#57534e;font-weight:400;">Shipping</th><td style="${CSS.cell}${CSS.right}font-weight:400;">{{ shipping_price | money_with_currency }}</td></tr>
<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:400;">{% if taxes_included %}Included tax{% else %}Tax{% endif %}</th><td style="${CSS.cell}${CSS.right}font-weight:400;">{{ tax_price | money_with_currency }}</td></tr>
<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:500;">Total</th><td style="${CSS.cell}${CSS.right}font-weight:500;">{{ total_price | money_with_currency }}</td></tr>
</table>
{% if shipping_address.lines.size > 0 %}<h2 style="font-size:18px;margin:24px 0 8px;">Shipping address</h2>
<p style="margin:0;">{% for addr_line in shipping_address.lines %}{{ addr_line }}{% unless forloop.last %}<br>{% endunless %}{% endfor %}</p>{% endif %}
{% if gift_cards.size > 0 %}<h2 style="font-size:18px;margin:24px 0 8px;">Your gift cards</h2>
{% for gc in gift_cards %}<p style="margin:0 0 4px;"><code>{{ gc.code }}</code> &middot; {{ gc.initial_value | money_with_currency }}</p>
{% endfor %}{% endif %}
{% if order_status_url != "" %}<p style="margin:8px 0 0;"><a href="{{ order_status_url }}" style="${LINK}">Check your order status</a></p>{% endif %}`,
    ),
    defaultText: `{{ shop.name }}

{% if brand.header_note != blank %}{{ brand.header_note }}

{% endif %}{% if copy.heading != blank %}{{ copy.heading }}

{% else %}Thank you for your order. {% endif %}{% if copy.intro_text != blank %}{{ copy.intro_text }}{% else %}Order {{ name }} is confirmed.{% endif %}
{% if confirmation_url != "" %}
{% if copy.cta_label != blank %}{{ copy.cta_label }}{% else %}View your order confirmation page{% endif %}: {{ confirmation_url }}
{% endif %}
Items
{% for line in line_items %}- {{ line.title }}{% if line.variant_title != "" and line.variant_title != "Default Title" %} ({{ line.variant_title }}){% endif %}, quantity {{ line.quantity }}: {{ line.original_line_price | money_with_currency }}{% for p in line.properties %}
  {{ p.first }}: {{ p.last }}{% endfor %}
{% endfor %}
Subtotal: {{ subtotal_price | money_with_currency }}
{% if discounts_amount > 0 %}Discount{% if discounts.size > 0 %} ({% for d in discounts %}{{ d.code }}{% unless forloop.last %}, {% endunless %}{% endfor %}){% endif %}: -{{ discounts_amount | money_with_currency }}
{% endif %}Shipping: {{ shipping_price | money_with_currency }}
{% if taxes_included %}Included tax{% else %}Tax{% endif %}: {{ tax_price | money_with_currency }}
Total: {{ total_price | money_with_currency }}
{% if shipping_address.lines.size > 0 %}
Shipping address
{% for addr_line in shipping_address.lines %}{{ addr_line }}
{% endfor %}{% endif %}{% if gift_cards.size > 0 %}
Your gift cards
{% for gc in gift_cards %}{{ gc.code }}: {{ gc.initial_value | money_with_currency }}
{% endfor %}{% endif %}{% if order_status_url != "" %}Check your order status: {{ order_status_url }}
{% endif %}{% if copy.footer_text != blank %}
{{ copy.footer_text }}
{% endif %}
{{ shop.name }}{% if brand.footer_note != blank %}
{{ brand.footer_note }}
{% endif %}`,
  },

  order_edited: {
    handle: "order_edited",
    title: "Order edited",
    description: "Sent to the customer after their order is edited if you choose to notify them.",
    category: "customer",
    group: "Orders",
    canDisable: false,
    defaultEnabled: true,
    topic: "orders/edited",
    variables: [
      ...ORDER_CORE_VARS,
      { name: "order_edit.additions", description: "Items the edit added (title, quantity)" },
      { name: "order_edit.removals", description: "Items the edit took off (title, quantity)" },
      { name: "order_edit.price_difference", description: "How much the edit changed the price, negative when it went down (use | money_with_currency)" },
      { name: "order_edit.price_difference_abs", description: "The size of that change, always positive (use | money_with_currency)" },
    ],
    defaultSubject: "Changes to order {{ name }}",
    defaultBody: emailShell(
      "Changes to order {{ name }}",
      `<h1 style="font-size:18px;margin:0 0 8px;">Your order was updated</h1>
<p style="margin:0 0 16px;">Order <strong>{{ name }}</strong> has been edited. Here is your updated summary.</p>
{% if order_edit.additions.size > 0 %}<h2 style="font-size:18px;margin:16px 0 8px;">Added</h2>
<ul style="margin:0 0 8px;padding-left:20px;">{% for item in order_edit.additions %}<li>{{ item.title }}, quantity {{ item.quantity }}</li>{% endfor %}</ul>
{% endif %}{% if order_edit.removals.size > 0 %}<h2 style="font-size:18px;margin:16px 0 8px;">Removed</h2>
<ul style="margin:0 0 8px;padding-left:20px;">{% for item in order_edit.removals %}<li>{{ item.title }}, quantity {{ item.quantity }}</li>{% endfor %}</ul>
{% endif %}<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
<tbody>
{% for line in line_items %}<tr><td style="${CSS.cell}">{{ line.title }}{% if line.variant_title != "" and line.variant_title != "Default Title" %}<br><span style="color:#4a4a4a;">{{ line.variant_title }}</span>{% endif %}<br><span style="color:#4a4a4a;">Quantity: {{ line.quantity }}</span></td><td style="${CSS.cell}${CSS.right}">{{ line.original_line_price | money_with_currency }}</td></tr>
{% endfor %}</tbody>
</table>
{% if order_edit.price_difference %}<p style="margin:16px 0 0;">Change in price: {% if order_edit.price_difference < 0 %}-{% else %}+{% endif %}{{ order_edit.price_difference_abs | money_with_currency }}</p>
{% endif %}<p style="margin:16px 0 0;"><strong>Updated total: {{ total_price | money_with_currency }}</strong></p>
{% if order_status_url != "" %}<p style="margin:24px 0 0;"><a href="{{ order_status_url }}" style="${LINK}">View your order</a></p>{% endif %}`,
    ),
  },

  draft_order_invoice: {
    handle: "draft_order_invoice",
    title: "Order invoice",
    description: "Sent to the customer when a draft order invoice is ready to pay.",
    category: "customer",
    group: "Orders",
    canDisable: false,
    defaultEnabled: true,
    topic: "draft_orders/update",
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order or invoice name" },
      { name: "draft_order.invoice_url", description: "Payment link for the invoice" },
      { name: "total_price", description: "Amount due (use | money_with_currency)" },
      { name: "customer.first_name", description: "Customer first name" },
    ],
    defaultSubject: "Invoice for draft {{ name }}",
    defaultBody: emailShell(
      "Invoice for draft {{ name }}",
      `<h1 style="font-size:18px;margin:0 0 8px;">Invoice for draft {{ name }}</h1>
<p style="margin:0 0 16px;">Amount due: <strong>{{ total_price | money_with_currency }}</strong>.</p>
{% if draft_order.invoice_url != "" %}<p style="margin:24px 0 0;"><a href="{{ draft_order.invoice_url }}" style="${LINK}">Pay this invoice</a></p>{% endif %}`,
    ),
  },

  order_cancelled: {
    handle: "order_cancelled",
    title: "Order cancelled",
    description: "Sent automatically to the customer if their order is cancelled.",
    category: "customer",
    group: "Orders",
    canDisable: false,
    defaultEnabled: true,
    topic: "orders/cancelled",
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "cancel_reason", description: "Reason the order was cancelled" },
      { name: "total_price", description: "Order total (use | money_with_currency)" },
      { name: "customer.first_name", description: "Customer first name" },
    ],
    defaultSubject: "Order {{ name }} was canceled",
    defaultBody: emailShell(
      "Order {{ name }} was canceled",
      `<h1 style="font-size:18px;margin:0 0 8px;">Your order was canceled</h1>
<p style="margin:0 0 16px;">Your order {{ name }} was canceled.</p>
{% if cancel_reason != "" %}<p style="margin:0 0 16px;color:#4a4a4a;">Reason: {{ cancel_reason }}</p>{% endif %}`,
    ),
  },

  order_refund: {
    handle: "order_refund",
    title: "Order refund",
    description: "Sent automatically to the customer if their order is refunded.",
    category: "customer",
    group: "Orders",
    canDisable: false,
    defaultEnabled: true,
    topic: "refunds/create",
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "refund.amount", description: "Amount of this refund (use | money_with_currency)" },
      { name: "refund.refunded_total", description: "Total refunded across the order" },
      { name: "refund.order_total", description: "Original order total" },
      { name: "refund.is_full", description: "True when the whole order has been refunded" },
      { name: "order_status_url", description: "Link to view the order" },
    ],
    defaultSubject: "Refund for order {{ name }}",
    defaultBody: emailShell(
      "Refund for order {{ name }}",
      `<h1 style="font-size:18px;margin:0 0 8px;">Your refund is on its way</h1>
<p style="margin:0 0 16px;">We refunded <strong>{{ refund.amount | money_with_currency }}</strong> for order <strong>{{ name }}</strong>. It can take 5 to 10 business days to appear on your statement.</p>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
<caption style="text-align:left;font-size:18px;font-weight:700;padding-bottom:8px;">Refund summary</caption>
<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:400;">This refund</th><td style="${CSS.cell}${CSS.right}font-weight:400;">{{ refund.amount | money_with_currency }}</td></tr>
<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:400;">{% if refund.is_full %}Refunded in total (the whole order){% else %}Refunded in total{% endif %}</th><td style="${CSS.cell}${CSS.right}font-weight:400;">{{ refund.refunded_total | money_with_currency }}</td></tr>
<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:700;">Order total</th><td style="${CSS.cell}${CSS.right}font-weight:700;">{{ refund.order_total | money_with_currency }}</td></tr>
</table>
{% if order_status_url != "" %}<p style="margin:24px 0 0;"><a href="{{ order_status_url }}" style="${LINK}">View your order</a></p>{% endif %}`,
    ),
  },

  abandoned_checkout: {
    handle: "abandoned_checkout",
    title: "Abandoned checkout",
    description: "Sent automatically to a customer who leaves checkout without completing payment.",
    category: "customer",
    group: "Checkout",
    canDisable: true,
    defaultEnabled: true,
    topic: "checkouts/abandoned",
    variables: [
      ...SHOP_VARS,
      { name: "checkout.line_items", description: "Items left in the cart" },
      { name: "checkout.subtotal_price", description: "Cart subtotal (use | money_with_currency)" },
      { name: "checkout.abandoned_checkout_url", description: "Link to return to the cart" },
      { name: "customer.first_name", description: "Customer first name" },
    ],
    defaultSubject: "You left something in your cart at {{ shop.name }}",
    defaultBody: emailShell(
      "You left something in your cart at {{ shop.name }}",
      `<h1 style="font-size:18px;margin:0 0 8px;">Still thinking it over?</h1>
<p style="margin:0 0 16px;">You started checking out and did not finish. Your items are below. We cannot hold stock for you, so they may sell out.</p>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
<caption style="text-align:left;font-size:18px;font-weight:700;padding-bottom:8px;">In your cart</caption>
<tbody>
{% for line in checkout.line_items %}<tr><td style="${CSS.cell}">{{ line.title }}{% if line.variant_title != "" and line.variant_title != "Default Title" %}<br><span style="color:#4a4a4a;">{{ line.variant_title }}</span>{% endif %}<br><span style="color:#4a4a4a;">Quantity: {{ line.quantity }}</span></td><td style="${CSS.cell}${CSS.right}">{{ line.final_line_price | money_with_currency }}</td></tr>
{% endfor %}</tbody>
</table>
<p style="margin:16px 0 0;"><strong>Subtotal: {{ checkout.subtotal_price | money_with_currency }}</strong></p>
{% if checkout.abandoned_checkout_url != "" %}<p style="margin:24px 0 0;"><a href="{{ checkout.abandoned_checkout_url }}" style="${LINK}">Return to your cart</a></p>{% endif %}
<p style="margin:24px 0 0;font-size:14px;color:#4a4a4a;">This is the only reminder we will send about this cart.</p>`,
    ),
  },

  shipping_confirmation: {
    handle: "shipping_confirmation",
    title: "Shipping confirmation",
    description: "Sent automatically to the customer when their order is fulfilled.",
    category: "customer",
    group: "Shipping",
    canDisable: false,
    defaultEnabled: true,
    topic: "fulfillments/create",
    variables: SHIPPING_VARS,
    defaultSubject: "Order {{ name }} has shipped",
    defaultBody: emailShell(
      "Order {{ name }} has shipped",
      `<h1 style="font-size:18px;font-weight:600;margin:0 0 8px;">Your order is on its way</h1>
<p style="margin:0 0 16px;">Order {{ name }} has shipped. Here is what is in this shipment and how to follow it.</p>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
<caption style="text-align:left;font-size:18px;font-weight:700;padding-bottom:8px;">In this shipment</caption>
<tbody>
{% for item in fulfillment.fulfillment_line_items %}<tr><td style="${CSS.cell}">{{ item.line_item.title }}{% if item.line_item.variant_title != "" and item.line_item.variant_title != "Default Title" %}<br><span style="color:#4a4a4a;">{{ item.line_item.variant_title }}</span>{% endif %}{% for p in item.line_item.properties %}<br><span style="color:#4a4a4a;">{{ p.first }}: {{ p.last }}</span>{% endfor %}</td><td style="${CSS.cell}${CSS.right}">Quantity: {{ item.quantity }}</td></tr>
{% endfor %}</tbody>
</table>
${SHIPMENT_TRACKING}`,
    ),
  },

  shipping_update: {
    handle: "shipping_update",
    title: "Shipping update",
    description: "Sent automatically to the customer if their fulfilled order's tracking number is updated.",
    category: "customer",
    group: "Shipping",
    canDisable: false,
    defaultEnabled: true,
    topic: "fulfillments/update",
    variables: SHIPPING_VARS,
    defaultSubject: "Shipping update for order {{ name }}",
    defaultBody: emailShell(
      "Shipping update for order {{ name }}",
      `<h1 style="font-size:18px;font-weight:600;margin:0 0 8px;">Your tracking details changed</h1>
<p style="margin:0 0 16px;">The tracking information for your shipment of order {{ name }} changed. This is the current information.</p>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
<caption style="text-align:left;font-size:18px;font-weight:700;padding-bottom:8px;">In this shipment</caption>
<tbody>
{% for item in fulfillment.fulfillment_line_items %}<tr><td style="${CSS.cell}">{{ item.line_item.title }}{% if item.line_item.variant_title != "" and item.line_item.variant_title != "Default Title" %}<br><span style="color:#4a4a4a;">{{ item.line_item.variant_title }}</span>{% endif %}{% for p in item.line_item.properties %}<br><span style="color:#4a4a4a;">{{ p.first }}: {{ p.last }}</span>{% endfor %}</td><td style="${CSS.cell}${CSS.right}">Quantity: {{ item.quantity }}</td></tr>
{% endfor %}</tbody>
</table>
${SHIPMENT_TRACKING}`,
    ),
  },

  out_for_delivery: {
    handle: "out_for_delivery",
    title: "Out for delivery",
    description: "Sent to the customer automatically after orders with tracking information are out for delivery.",
    category: "customer",
    group: "Shipping",
    canDisable: true,
    defaultEnabled: true,
    topic: "fulfillments/update",
    variables: SHIPPING_VARS,
    defaultSubject: "Order {{ name }} is out for delivery",
    defaultBody: emailShell(
      "Order {{ name }} is out for delivery",
      `<h1 style="font-size:18px;margin:0 0 8px;">Your order is out for delivery</h1>
<p style="margin:0 0 16px;">Your shipment for order <strong>{{ name }}</strong> is out for delivery today.</p>
{% if fulfillment.tracking_number != "" or fulfillment.tracking_url != "" %}<p style="margin:0 0 16px;">{% if fulfillment.tracking_company != "" %}{{ fulfillment.tracking_company }} &middot; {% endif %}{% if fulfillment.tracking_number != "" %}Tracking: <strong>{{ fulfillment.tracking_number }}</strong>{% endif %}{% if fulfillment.tracking_url != "" %}<br><a href="{{ fulfillment.tracking_url }}" style="${LINK}">Track your package</a>{% endif %}</p>{% endif %}
{% if order_status_url != "" %}<p style="margin:24px 0 0;"><a href="{{ order_status_url }}" style="${LINK}">Check your order status</a></p>{% endif %}`,
    ),
  },

  delivered: {
    handle: "delivered",
    title: "Delivered",
    description: "Sent to the customer automatically after orders with tracking information are delivered.",
    category: "customer",
    group: "Shipping",
    canDisable: true,
    defaultEnabled: true,
    topic: "fulfillments/update",
    variables: SHIPPING_VARS,
    defaultSubject: "Order {{ name }} has been delivered",
    defaultBody: emailShell(
      "Order {{ name }} has been delivered",
      `<h1 style="font-size:18px;font-weight:600;margin:0 0 8px;">Your order was delivered</h1>
<p style="margin:0 0 16px;">Your shipment for order <strong>{{ name }}</strong> has been delivered.</p>
{% if fulfillment.tracking_number != "" %}<p style="margin:0 0 16px;">Tracking number: <strong>{{ fulfillment.tracking_number }}</strong></p>{% endif %}
{% if order_status_url != "" %}<p style="margin:24px 0 0;"><a href="{{ order_status_url }}" style="${LINK}">View your order</a></p>{% endif %}`,
    ),
  },

  local_pickup_ready: {
    handle: "local_pickup_ready",
    title: "Ready for local pickup",
    description: "Sent to the customer when their order is ready to be picked up.",
    category: "customer",
    group: "Local pickup",
    canDisable: false,
    defaultEnabled: true,
    topic: "fulfillments/update",
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "location.name", description: "Pickup location name" },
      { name: "location.address", description: "Pickup location address" },
      { name: "order_status_url", description: "Link to view the order" },
    ],
    defaultSubject: "Order {{ name }} is ready for pickup",
    defaultBody: emailShell(
      "Order {{ name }} is ready for pickup",
      `<h1 style="font-size:18px;font-weight:600;margin:0 0 8px;">Your order is ready</h1>
{% if location.name != "" %}<p style="margin:0 0 16px;">Collect order {{ name }} at {{ location.name }}.</p>{% else %}<p style="margin:0 0 16px;">You can collect order {{ name }} now.</p>{% endif %}
{% if location.address != "" %}<p style="margin:0 0 16px;color:#4a4a4a;">{{ location.address }}</p>{% endif %}
{% if order_status_url != "" %}<p style="margin:24px 0 0;"><a href="{{ order_status_url }}" style="${LINK}">View your order</a></p>{% endif %}`,
    ),
  },

  gift_card_created: {
    handle: "gift_card_created",
    title: "Gift card created",
    description: "Sent automatically to the customer or recipient when a gift card is issued.",
    category: "customer",
    group: "Gift cards",
    canDisable: false,
    defaultEnabled: true,
    topic: "gift_cards/create",
    variables: [
      ...SHOP_VARS,
      { name: "gift_card.code", description: "Gift card redemption code" },
      { name: "gift_card.initial_value", description: "Gift card initial value (use | money_with_currency)" },
      { name: "gift_card.balance", description: "Current balance (use | money_with_currency)" },
      { name: "gift_card.expires_on", description: "Expiry date if set" },
      { name: "customer.first_name", description: "Recipient first name" },
    ],
    defaultSubject: "Your gift card from {{ shop.name }}",
    defaultBody: emailShell(
      "Your gift card from {{ shop.name }}",
      `<h1 style="font-size:18px;margin:0 0 8px;">You received a gift card</h1>
<p style="margin:0 0 16px;">Your {{ gift_card.initial_value | money_with_currency }} gift card is ready to use.</p>
<p style="margin:0 0 16px;">Gift card code: <code>{{ gift_card.code }}</code></p>
{% if gift_card.expires_on != "" %}<p style="margin:0;color:#4a4a4a;">Expires on: {{ gift_card.expires_on | calendar_day }}</p>{% endif %}`,
    ),
  },

  customer_account_invite: {
    handle: "customer_account_invite",
    title: "Customer account invite",
    description: "Sent to the customer with account activation instructions.",
    category: "customer",
    group: "Customer",
    canDisable: false,
    defaultEnabled: true,
    topic: "customer_invites/create",
    variables: [
      ...SHOP_VARS,
      { name: "customer.first_name", description: "Customer first name" },
      { name: "customer.email", description: "Customer email address" },
      { name: "customer.account_activation_url", description: "Link to activate the customer account" },
      { name: "invite.custom_message", description: "The personal message written when the invitation was sent" },
    ],
    defaultSubject: "Customer account activation for {{ shop.name }}",
    defaultBody: emailShell(
      "Customer account activation",
      `<h1 style="font-size:18px;margin:0 0 8px;">You're invited</h1>
<p style="margin:0 0 16px;">Hi {{ customer.first_name }}, you have been invited to activate your customer account at {{ shop.name }}.</p>{% if invite.custom_message != blank %}
<p style="margin:0 0 16px;">{{ invite.custom_message }}</p>{% endif %}
{% if customer.account_activation_url != "" %}<p style="margin:24px 0 0;"><a href="{{ customer.account_activation_url }}" style="${LINK}">Open your account</a></p>{% endif %}`,
    ),
  },

  customer_account_welcome: {
    handle: "customer_account_welcome",
    title: "Customer account welcome",
    description: "Sent automatically to the customer when they complete account activation.",
    category: "customer",
    group: "Customer",
    canDisable: false,
    defaultEnabled: true,
    topic: "customers/enable",
    variables: [
      ...SHOP_VARS,
      { name: "customer.first_name", description: "Customer first name" },
      { name: "customer.email", description: "Customer email address" },
      { name: "customer.account_url", description: "Link to the customer account page" },
    ],
    defaultSubject: "Welcome to {{ shop.name }}",
    defaultBody: emailShell(
      "Welcome to {{ shop.name }}",
      `<h1 style="font-size:18px;margin:0 0 8px;">Your account is ready</h1>
<p style="margin:0 0 16px;">Hi {{ customer.first_name }}, your customer account is active. You can view your order history and manage your details any time.</p>
{% if customer.account_url != "" %}<p style="margin:24px 0 0;"><a href="{{ customer.account_url }}" style="${LINK}">Sign in</a></p>{% endif %}`,
    ),
  },

  customer_password_reset: {
    handle: "customer_password_reset",
    title: "Customer account password reset",
    description: "Available for preview only. Customer sign-in is passwordless and uses a one-time code (OTP).",
    category: "customer",
    group: "Customer",
    canDisable: false,
    defaultEnabled: true,
    topic: null,
    variables: [
      ...SHOP_VARS,
      { name: "customer.first_name", description: "Customer first name" },
      { name: "customer.email", description: "Customer email address" },
      { name: "customer.reset_password_url", description: "Link to reset the password" },
    ],
    defaultSubject: "Reset your password for {{ shop.name }}",
    defaultBody: emailShell(
      "Reset your password",
      `<h1 style="font-size:18px;margin:0 0 8px;">Reset your password</h1>
<p style="margin:0 0 16px;">Hi {{ customer.first_name }}, follow the link below to reset your password for {{ shop.name }}.</p>
{% if customer.reset_password_url != "" %}<p style="margin:24px 0 0;"><a href="{{ customer.reset_password_url }}" style="${LINK}">Reset your password</a></p>{% endif %}
<p style="margin:24px 0 0;font-size:14px;color:#4a4a4a;">If you did not request a password reset, you can safely ignore this email.</p>`,
    ),
  },

  return_request_confirmation: {
    handle: "return_request_confirmation",
    title: "Return request confirmation",
    description: "Sent automatically to the customer when they submit a return request.",
    category: "customer",
    group: "Returns",
    canDisable: false,
    defaultEnabled: true,
    topic: "returns/request",
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "return.name", description: "Return identifier" },
      { name: "return.return_line_items", description: "Items requested for return (title, quantity, reason)" },
    ],
    defaultSubject: "Return request received for order {{ name }}",
    defaultBody: emailShell(
      "Return request received for order {{ name }}",
      `<h1 style="font-size:18px;margin:0 0 8px;">We received your request</h1>
<p style="margin:0 0 16px;">Your return request <strong>{{ return.name }}</strong> for order <strong>{{ name }}</strong> is being reviewed.</p>
<ul>{% for item in return.return_line_items %}<li>{{ item.title }} (Quantity: {{ item.quantity }})</li>{% endfor %}</ul>`,
    ),
  },

  return_approved: {
    handle: "return_approved",
    title: "Return approved",
    description: "Sent automatically to the customer when their return request is approved.",
    category: "customer",
    group: "Returns",
    canDisable: false,
    defaultEnabled: true,
    topic: "returns/approve",
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "return.name", description: "Return identifier" },
      { name: "return.return_line_items", description: "Approved return items" },
    ],
    defaultSubject: "Return approved for order {{ name }}",
    defaultBody: emailShell(
      "Return approved for order {{ name }}",
      `<h1 style="font-size:18px;margin:0 0 8px;">Your return was approved</h1>
<p style="margin:0 0 16px;">Return <strong>{{ return.name }}</strong> for order <strong>{{ name }}</strong> has been approved. Please ship the approved items back to us.</p>
<ul>{% for item in return.return_line_items %}<li>{{ item.title }} (Quantity: {{ item.quantity }})</li>{% endfor %}</ul>`,
    ),
  },

  return_declined: {
    handle: "return_declined",
    title: "Return declined",
    description: "Sent automatically to the customer if their return request is declined.",
    category: "customer",
    group: "Returns",
    canDisable: false,
    defaultEnabled: true,
    topic: "returns/decline",
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "return.name", description: "Return identifier" },
      { name: "return.decline_reason", description: "Reason the return was declined" },
      { name: "return.decline_note", description: "Additional note from staff" },
    ],
    defaultSubject: "Return request declined for order {{ name }}",
    defaultBody: emailShell(
      "Return request declined for order {{ name }}",
      `<h1 style="font-size:18px;margin:0 0 8px;">Your return was declined</h1>
<p style="margin:0 0 16px;">We could not approve return <strong>{{ return.name }}</strong> for order <strong>{{ name }}</strong>.</p>
{% if return.decline_reason != "" %}<p style="margin:0 0 8px;">Reason: {{ return.decline_reason }}</p>{% endif %}
{% if return.decline_note != "" %}<p style="margin:0;color:#4a4a4a;">{{ return.decline_note }}</p>{% endif %}`,
    ),
  },

  return_received: {
    handle: "return_received",
    title: "Return received",
    description: "Sent automatically to the customer when their returned items arrive.",
    category: "customer",
    group: "Returns",
    canDisable: false,
    defaultEnabled: true,
    topic: "returns/receive",
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "return.name", description: "Return identifier" },
    ],
    defaultSubject: "Return received for order {{ name }}",
    defaultBody: emailShell(
      "Return received for order {{ name }}",
      `<h1 style="font-size:18px;margin:0 0 8px;">We received your return</h1>
<p style="margin:0 0 16px;">Your items from order {{ name }} arrived.</p>`,
    ),
  },

  exchange_created: {
    handle: "exchange_created",
    title: "Exchange created",
    description: "Sent to the customer when an exchange is created for their order.",
    category: "customer",
    group: "Returns",
    canDisable: false,
    defaultEnabled: true,
    topic: "returns/approve",
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "exchange.name", description: "Exchange reference" },
      { name: "exchange.return_line_items", description: "Items being returned" },
      { name: "exchange.add_items", description: "Replacement items being sent" },
    ],
    defaultSubject: "Exchange confirmation for order {{ name }}",
    defaultBody: emailShell(
      "Exchange confirmation for order {{ name }}",
      `<h1 style="font-size:18px;margin:0 0 8px;">Your exchange is confirmed</h1>
<p style="margin:0 0 16px;">Exchange <strong>{{ exchange.name }}</strong> for order <strong>{{ name }}</strong> has been created.</p>
<h2 style="font-size:18px;margin:16px 0 8px;">Replacement items</h2>
<ul>{% for item in exchange.add_items %}<li>{{ item.title }} (Quantity: {{ item.quantity }})</li>{% endfor %}</ul>`,
    ),
  },

  staff_new_order: {
    handle: "staff_new_order",
    title: "New order",
    description: "Sent to configured staff notification addresses when a customer places an order.",
    category: "staff",
    group: "Staff notifications",
    canDisable: true,
    defaultEnabled: true,
    topic: "staff_notifications/new_order",
    variables: [
      { name: "admin_url", description: "Link to this record in Admin" },
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "email", description: "Customer email address" },
      { name: "total_price", description: "Order total (use | money_with_currency)" },
      { name: "line_items", description: "Items in the order" },
      { name: "has_high_risks?", description: "True when the order's latest risk assessment is high" },
    ],
    defaultSubject: "New order {{ name }}",
    defaultBody: emailShell(
      "New order {{ name }}",
      `{% if copy.heading != blank or email == blank %}
<h1 style="font-size:18px;margin:0 0 8px;">New order {{ name }}</h1>
{% if email != blank %}<p style="margin:0 0 8px;">Customer: {{ email }}</p>{% endif %}
{% else %}
<h1 style="font-size:18px;font-weight:600;margin:0 0 8px;">{{ email }} placed an order</h1>
{% endif %}
<p style="margin:0 0 8px;">Order {{ name }}</p>
<p style="margin:0 0 16px;">Order total: {{ total_price | money_with_currency }}.</p>
${staffButton("admin_url", "Open order")}`,
      true,
    ),
  },

  staff_new_return_request: {
    handle: "staff_new_return_request",
    title: "New return request",
    description: "Sent to store staff when a customer submits a new return request.",
    category: "staff",
    group: "Staff notifications",
    canDisable: true,
    defaultEnabled: true,
    topic: "returns/request",
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "return.name", description: "Return identifier" },
      { name: "customer.email", description: "Customer email address" },
      { name: "return.return_line_items", description: "Items requested for return, including reason and customer_note" },
      { name: "return.review_url", description: "Link to the return in Admin" },
    ],
    defaultSubject: "New return request {{ return.name }} for order {{ name }}",
    defaultBody: emailShell(
      "New return request {{ return.name }}",
      `{% if copy.heading != blank or customer.email == blank %}
<h1 style="font-size:18px;margin:0 0 8px;">New return request</h1>
{% if customer.email != blank %}<p style="margin:0 0 8px;">Customer: {{ customer.email }}</p>{% endif %}
{% else %}
<h1 style="font-size:18px;font-weight:600;margin:0 0 8px;">{{ customer.email }} requested a return</h1>
{% endif %}
<p style="margin:0 0 16px;">Return <strong>{{ return.name }}</strong> was requested for order <strong>{{ name }}</strong>.</p>
{% for item in return.return_line_items %}<p style="margin:0 0 8px;">{{ item.quantity }} {{ item.title }}.{% if item.reason != blank and item.reason != "UNKNOWN" %} Reason given: {{ item.reason | downcase | replace: "_", " " }}.{% endif %}{% if item.customer_note != blank %}<br>Note: {{ item.customer_note }}{% endif %}</p>{% endfor %}
${staffButton("return.review_url", "Review return")}`,
      true,
    ),
  },

  staff_low_stock: {
    handle: "staff_low_stock",
    title: "Low stock alert",
    description: "Sent to store staff when available inventory drops to or below its low-stock threshold.",
    category: "staff",
    group: "Staff notifications",
    canDisable: true,
    defaultEnabled: true,
    topic: "inventory_levels/low_stock",
    variables: [
      ...SHOP_VARS,
      { name: "inventory_level.product_title", description: "Product title" },
      { name: "inventory_level.variant_title", description: "Variant title" },
      { name: "inventory_level.sku", description: "Variant SKU" },
      { name: "inventory_level.available", description: "Current available quantity" },
      { name: "inventory_level.threshold", description: "Configured low-stock threshold" },
      { name: "inventory_level.location_name", description: "Inventory location name" },
    ],
    defaultSubject: "Low stock alert: {{ inventory_level.product_title }} ({{ inventory_level.available }} left)",
    defaultBody: emailShell(
      "Low stock alert",
      `<h1 style="font-size:18px;margin:0 0 8px;">Low stock alert</h1>
<p style="margin:0 0 16px;"><strong>{{ inventory_level.product_title }}</strong>{% if inventory_level.variant_title != "" and inventory_level.variant_title != "Default Title" %} ({{ inventory_level.variant_title }}){% endif %} is low on stock at {{ inventory_level.location_name }}.</p>
<p style="margin:0;">SKU: {{ inventory_level.sku }}<br>Available: <strong>{{ inventory_level.available }}</strong> (threshold: {{ inventory_level.threshold }})</p>`,
    ),
  },
  order_invoice: {
    handle: "order_invoice",
    title: "Order invoice (balance due)",
    description: "Sent to the customer when an order still has a balance to pay, for example after an edit added items, with a link to pay it.",
    category: "customer",
    group: "Orders",
    canDisable: false,
    defaultEnabled: true,
    topic: "orders/edited",
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "total_price", description: "Order total (use | money_with_currency)" },
      { name: "outstanding_amount", description: "What is left to pay (use | money_with_currency)" },
      { name: "invoice.url", description: "Payment link for the balance" },
      { name: "invoice.due_date", description: "Date the balance is due, when one is set" },
      { name: "customer.first_name", description: "Customer first name" },
    ],
    defaultSubject: "Balance due on order {{ name }}",
    defaultBody: emailShell(
      "Balance due on order {{ name }}",
      `<h1 style="font-size:18px;margin:0 0 8px;">A balance is due on your order</h1>
<p style="margin:0 0 16px;">Order <strong>{{ name }}</strong> has <strong>{{ outstanding_amount | money_with_currency }}</strong> left to pay.</p>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:400;">Order total</th><td style="${CSS.cell}${CSS.right}font-weight:400;">{{ total_price | money_with_currency }}</td></tr>
<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:700;">Left to pay</th><td style="${CSS.cell}${CSS.right}font-weight:700;">{{ outstanding_amount | money_with_currency }}</td></tr>
</table>
{% if invoice.due_date != blank %}<p style="margin:16px 0 0;">Please pay by {{ invoice.due_date }}.</p>{% endif %}
{% if invoice.url != blank %}<p style="margin:24px 0 0;"><a href="{{ invoice.url }}" style="${LINK}">Pay the balance</a></p>{% endif %}`,
    ),
  },

  order_link: {
    handle: "order_link",
    title: "Order status link",
    description: "Sent to a customer who asks for a fresh link to the status page of an order they placed as a guest.",
    category: "customer",
    group: "Orders",
    canDisable: false,
    defaultEnabled: true,
    topic: "orders/link_sent",
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "order_status_url", description: "Link to the customer order status page" },
      { name: "customer.first_name", description: "Customer first name" },
    ],
    defaultSubject: "Your link to order {{ name }}",
    defaultBody: emailShell(
      "Your link to order {{ name }}",
      `<h1 style="font-size:18px;margin:0 0 8px;">Here is your order link</h1>
<p style="margin:0 0 16px;">Use the link below to see the latest on order <strong>{{ name }}</strong>.</p>
{% if order_status_url != "" %}<p style="margin:24px 0 0;"><a href="{{ order_status_url }}" style="${LINK}">Open your order</a></p>{% endif %}
<p style="margin:24px 0 0;font-size:14px;color:#4a4a4a;">If you did not ask for this link, you can ignore this email. Nobody can change your order with it.</p>`,
    ),
  },

  order_payment_receipt: {
    handle: "order_payment_receipt",
    title: "Payment receipt",
    description: "Sent to the customer when a payment is recorded against their order.",
    category: "customer",
    group: "Payments",
    canDisable: true,
    defaultEnabled: true,
    topic: "orders/paid",
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "transaction.amount", description: "Amount of this payment (use | money_with_currency)" },
      { name: "transaction.gateway_display_name", description: "How the customer paid" },
      { name: "transaction.created_at", description: "When the payment was recorded" },
      { name: "outstanding_amount", description: "What is still left to pay (use | money_with_currency)" },
      { name: "order_status_url", description: "Link to the customer order status page" },
    ],
    defaultSubject: "Payment received for order {{ name }}",
    defaultBody: emailShell(
      "Payment received for order {{ name }}",
      `<h1 style="font-size:18px;margin:0 0 8px;">We received your payment</h1>
<p style="margin:0 0 16px;">Thank you. We recorded <strong>{{ transaction.amount | money_with_currency }}</strong> against order <strong>{{ name }}</strong>.</p>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
{% if transaction.gateway_display_name != blank %}<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:400;">Paid with</th><td style="${CSS.cell}${CSS.right}font-weight:400;">{{ transaction.gateway_display_name }}</td></tr>
{% endif %}<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:400;">Amount</th><td style="${CSS.cell}${CSS.right}font-weight:400;">{{ transaction.amount | money_with_currency }}</td></tr>
<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:700;">Still to pay</th><td style="${CSS.cell}${CSS.right}font-weight:700;">{{ outstanding_amount | money_with_currency }}</td></tr>
</table>
{% if order_status_url != "" %}<p style="margin:24px 0 0;"><a href="{{ order_status_url }}" style="${LINK}">View your order</a></p>{% endif %}`,
    ),
  },

  pending_payment_success: {
    handle: "pending_payment_success",
    title: "Pending payment succeeded",
    description: "Sent to the customer when a payment that took time to clear, such as a bank transfer, goes through.",
    category: "customer",
    group: "Payments",
    canDisable: true,
    defaultEnabled: true,
    topic: "orders/paid",
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "total_price", description: "Order total (use | money_with_currency)" },
      { name: "order_status_url", description: "Link to the customer order status page" },
      { name: "customer.first_name", description: "Customer first name" },
    ],
    defaultSubject: "Payment cleared for order {{ name }}",
    defaultBody: emailShell(
      "Payment cleared for order {{ name }}",
      `<h1 style="font-size:18px;margin:0 0 8px;">Your payment has cleared</h1>
<p style="margin:0 0 16px;">Good news: the payment for order <strong>{{ name }}</strong> went through, and we are getting your order ready.</p>
<p style="margin:0 0 16px;">Amount paid: <strong>{{ total_price | money_with_currency }}</strong></p>
{% if order_status_url != "" %}<p style="margin:24px 0 0;"><a href="{{ order_status_url }}" style="${LINK}">Follow your order</a></p>{% endif %}`,
    ),
  },

  pending_payment_error: {
    handle: "pending_payment_error",
    title: "Pending payment failed",
    description: "Sent to the customer when a payment that took time to clear, such as a bank transfer, does not go through.",
    category: "customer",
    group: "Payments",
    canDisable: true,
    defaultEnabled: true,
    topic: "orders/cancelled",
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "total_price", description: "Order total (use | money_with_currency)" },
      { name: "order_status_url", description: "Link to the customer order status page" },
      { name: "customer.first_name", description: "Customer first name" },
    ],
    defaultSubject: "Payment for order {{ name }} did not clear",
    defaultBody: emailShell(
      "Payment for order {{ name }} did not clear",
      `<h1 style="font-size:18px;margin:0 0 8px;">Your payment did not clear</h1>
<p style="margin:0 0 16px;">The payment for order <strong>{{ name }}</strong> was not completed, so we cannot send this order.</p>
<p style="margin:0 0 16px;">If you still want these items, you are welcome to place the order again with another payment method. Reply to this email if you need a hand.</p>
{% if order_status_url != "" %}<p style="margin:24px 0 0;"><a href="{{ order_status_url }}" style="${LINK}">View your order</a></p>{% endif %}`,
    ),
  },

  payment_reminder: {
    handle: "payment_reminder",
    title: "Payment reminder",
    description: "Sent to the customer before or after a payment on their order falls due.",
    category: "customer",
    group: "Payments",
    canDisable: true,
    defaultEnabled: true,
    topic: "orders/payment_reminder",
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "outstanding_amount", description: "What is left to pay (use | money_with_currency)" },
      { name: "invoice.url", description: "Payment link for the balance" },
      { name: "invoice.due_date", description: "Date the payment is due" },
      { name: "invoice.overdue", description: "True once the due date has passed" },
      { name: "customer.first_name", description: "Customer first name" },
    ],
    defaultSubject: "{% if invoice.overdue %}Overdue payment{% else %}Payment reminder{% endif %} for order {{ name }}",
    defaultBody: emailShell(
      "Payment reminder for order {{ name }}",
      `<h1 style="font-size:18px;margin:0 0 8px;">A friendly payment reminder</h1>
<p style="margin:0 0 16px;">{% if invoice.overdue %}The payment for order <strong>{{ name }}</strong> was due on {{ invoice.due_date }} and has not reached us yet.{% else %}The payment for order <strong>{{ name }}</strong> is due on {{ invoice.due_date }}.{% endif %}</p>
<p style="margin:0 0 16px;">Amount due: <strong>{{ outstanding_amount | money_with_currency }}</strong></p>
{% if invoice.url != blank %}<p style="margin:24px 0 0;"><a href="{{ invoice.url }}" style="${LINK}">Pay now</a></p>{% endif %}
<p style="margin:24px 0 0;font-size:14px;color:#4a4a4a;">Already paid? Thank you, and please ignore this reminder.</p>`,
    ),
  },

  payment_error: {
    handle: "payment_error",
    title: "Payment error",
    description: "Sent to the customer when a card or other payment is declined during checkout and the checkout stays open.",
    category: "customer",
    group: "Checkout",
    canDisable: true,
    defaultEnabled: true,
    topic: "checkouts/payment_failed",
    variables: [
      ...SHOP_VARS,
      { name: "customer.email", description: "The email address given at checkout" },
      { name: "checkout.url", description: "Link back to the checkout, when the storefront has one" },
    ],
    defaultSubject: "We couldn't complete your payment",
    defaultBody: emailShell(
      "We couldn't complete your payment",
      `<h1 style="font-size:18px;margin:0 0 8px;">Your payment didn't go through</h1>
<p style="margin:0 0 16px;">The payment you tried at {{ shop.name }} could not be completed.</p>
<p style="margin:0 0 16px;">You can return to checkout to try again or choose a different payment method.</p>
{% if checkout.url != blank %}<p style="margin:24px 0 0;"><a href="{{ checkout.url }}" style="${LINK}">Return to checkout</a></p>{% endif %}
<p style="margin:24px 0 0;font-size:14px;color:#4a4a4a;">If you already finished your purchase, you can ignore this email.</p>`,
    ),
  },

  local_pickup_picked_up: {
    handle: "local_pickup_picked_up",
    title: "Picked up",
    description: "Sent to the customer when their pickup order is marked as collected.",
    category: "customer",
    group: "Local pickup",
    canDisable: true,
    defaultEnabled: true,
    topic: "fulfillments/update",
    variables: LOCAL_VARS,
    defaultSubject: "Order {{ name }} was picked up",
    defaultBody: emailShell(
      "Order {{ name }} was picked up",
      `<h1 style="font-size:18px;margin:0 0 8px;">Thanks for picking up your order</h1>
<p style="margin:0 0 16px;">Order <strong>{{ name }}</strong> has been collected{% if location.name != "" %} from {{ location.name }}{% endif %}. Enjoy!</p>
${ITEMS_TABLE("Collected items")}
{% if order_status_url != "" %}<p style="margin:24px 0 0;"><a href="{{ order_status_url }}" style="${LINK}">View your order</a></p>{% endif %}`,
    ),
  },

  local_delivery_out_for_delivery: {
    handle: "local_delivery_out_for_delivery",
    title: "Local delivery: out for delivery",
    description: "Sent to the customer when the shop's own driver sets out with their local delivery order.",
    category: "customer",
    group: "Local delivery",
    canDisable: true,
    defaultEnabled: true,
    topic: "fulfillments/update",
    variables: LOCAL_VARS,
    defaultSubject: "Order {{ name }} is on its way to you",
    defaultBody: emailShell(
      "Order {{ name }} is on its way to you",
      `<h1 style="font-size:18px;margin:0 0 8px;">Your local delivery is on its way</h1>
<p style="margin:0 0 16px;">We are bringing order <strong>{{ name }}</strong> to you today. Please keep an eye out for our driver.</p>
${ITEMS_TABLE("In this delivery")}
{% if location.instructions != blank %}<p style="margin:16px 0 0;color:#4a4a4a;">{{ location.instructions }}</p>{% endif %}
{% if order_status_url != "" %}<p style="margin:24px 0 0;"><a href="{{ order_status_url }}" style="${LINK}">Check your order status</a></p>{% endif %}`,
    ),
  },

  local_delivery_delivered: {
    handle: "local_delivery_delivered",
    title: "Local delivery: delivered",
    description: "Sent to the customer when their local delivery order has been dropped off.",
    category: "customer",
    group: "Local delivery",
    canDisable: true,
    defaultEnabled: true,
    topic: "fulfillments/update",
    variables: LOCAL_VARS,
    defaultSubject: "Order {{ name }} was delivered",
    defaultBody: emailShell(
      "Order {{ name }} was delivered",
      `<h1 style="font-size:18px;margin:0 0 8px;">Your local delivery has arrived</h1>
<p style="margin:0 0 16px;">Our driver dropped off order <strong>{{ name }}</strong>. We hope you love it.</p>
${ITEMS_TABLE("Delivered items")}
{% if order_status_url != "" %}<p style="margin:24px 0 0;"><a href="{{ order_status_url }}" style="${LINK}">View your order</a></p>{% endif %}`,
    ),
  },

  local_delivery_missed: {
    handle: "local_delivery_missed",
    title: "Local delivery: missed",
    description: "Sent to the customer when the shop's driver could not complete their local delivery.",
    category: "customer",
    group: "Local delivery",
    canDisable: true,
    defaultEnabled: true,
    topic: "fulfillments/update",
    variables: LOCAL_VARS,
    defaultSubject: "We missed you with order {{ name }}",
    defaultBody: emailShell(
      "We missed you with order {{ name }}",
      `<h1 style="font-size:18px;margin:0 0 8px;">Sorry we missed you</h1>
<p style="margin:0 0 16px;">We tried to deliver order <strong>{{ name }}</strong> but could not hand it over.</p>
<p style="margin:0 0 16px;">Reply to this email{% if shop.email != blank %} or write to {{ shop.email }}{% endif %} and we will arrange a new time.</p>
{% if order_status_url != "" %}<p style="margin:24px 0 0;"><a href="{{ order_status_url }}" style="${LINK}">View your order</a></p>{% endif %}`,
    ),
  },

  gift_card_receipt: {
    handle: "gift_card_receipt",
    title: "Gift card receipt",
    description: "Sent to the buyer of a gift card for someone else, to confirm it is on its way. The code itself goes only to the recipient.",
    category: "customer",
    group: "Gift cards",
    canDisable: true,
    defaultEnabled: true,
    topic: "gift_cards/receipt",
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "gift_card.initial_value", description: "Gift card value (use | money_with_currency)" },
      { name: "gift_card.last_characters", description: "Last four characters of the code, to tell cards apart" },
      { name: "gift_card.recipient.name", description: "Recipient's name" },
      { name: "gift_card.recipient.email", description: "Recipient's email address" },
      { name: "gift_card.send_on", description: "Date the gift card is sent to the recipient" },
    ],
    defaultSubject: "{% if gift_card.recipient.name != blank %}Your gift card for {{ gift_card.recipient.name }} is on its way{% else %}Your gift card purchase from {{ shop.name }}{% endif %}",
    defaultBody: emailShell(
      "Your gift card purchase",
      `<h1 style="font-size:18px;margin:0 0 8px;">Your gift is on its way</h1>
<p style="margin:0 0 16px;">Thanks for buying a {{ gift_card.initial_value | money_with_currency }} gift card{% if gift_card.recipient.name != blank %} for {{ gift_card.recipient.name }}{% endif %}.</p>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
{% if gift_card.recipient.email != blank %}<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:400;">Sent to</th><td style="${CSS.cell}${CSS.right}font-weight:400;">{{ gift_card.recipient.email }}</td></tr>
{% endif %}{% if gift_card.send_on != blank %}<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:400;">Delivery date</th><td style="${CSS.cell}${CSS.right}font-weight:400;">{{ gift_card.send_on }}</td></tr>
{% endif %}{% if gift_card.last_characters != blank %}<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:400;">Card ending in</th><td style="${CSS.cell}${CSS.right}font-weight:400;">{{ gift_card.last_characters }}</td></tr>
{% endif %}</table>
<p style="margin:16px 0 0;color:#4a4a4a;">For safety, the gift card code is sent only to the recipient.</p>`,
    ),
  },

  store_credit_issued: {
    handle: "store_credit_issued",
    title: "Store credit issued",
    description: "Sent to the customer when store credit is added to their account.",
    category: "customer",
    group: "Store credit",
    canDisable: true,
    defaultEnabled: true,
    topic: "store_credit/credit",
    variables: [
      ...SHOP_VARS,
      { name: "customer.first_name", description: "Customer first name" },
      { name: "issued_store_credit.amount", description: "Credit added (use | money_with_currency)" },
      { name: "issued_store_credit.balance", description: "Store credit balance after this credit (use | money_with_currency)" },
      { name: "issued_store_credit.expires_at", description: "Date the credit expires, when it does" },
      { name: "customer.account_url", description: "Link to the customer account page" },
    ],
    defaultSubject: "You have new store credit at {{ shop.name }}",
    defaultBody: emailShell(
      "You have new store credit",
      `<h1 style="font-size:18px;margin:0 0 8px;">Store credit added</h1>
<p style="margin:0 0 16px;">We added <strong>{{ issued_store_credit.amount | money_with_currency }}</strong> of store credit to your account. It is applied at checkout when you sign in.</p>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:700;">Your balance</th><td style="${CSS.cell}${CSS.right}font-weight:700;">{{ issued_store_credit.balance | money_with_currency }}</td></tr>
{% if issued_store_credit.expires_at != blank %}<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:400;">Use it by</th><td style="${CSS.cell}${CSS.right}font-weight:400;">{{ issued_store_credit.expires_at | calendar_day }}</td></tr>
{% endif %}</table>
{% if customer.account_url != blank %}<p style="margin:24px 0 0;"><a href="{{ customer.account_url }}" style="${LINK}">View store credit</a></p>{% endif %}`,
    ),
  },

  back_in_stock: {
    handle: "back_in_stock",
    title: "Back in stock",
    description: "Sent to a shopper on a product's waitlist when the product they asked about is available again.",
    category: "customer",
    group: "Customer",
    canDisable: true,
    defaultEnabled: true,
    topic: "back_in_stock/notify",
    variables: [
      ...SHOP_VARS,
      { name: "product.title", description: "Product title" },
      { name: "variant.title", description: "Variant title (empty for a product with one variant)" },
      { name: "product.url", description: "Link to the product on the storefront" },
    ],
    defaultSubject: "{{ product.title }} is back in stock at {{ shop.name }}",
    defaultBody: emailShell(
      "Back in stock",
      `<h1 style="font-size:18px;margin:0 0 8px;">Back in stock</h1>
<p style="margin:0 0 16px;"><strong>{{ product.title }}</strong>{% if variant.title != blank %} ({{ variant.title }}){% endif %} is available again. You asked us to tell you, so here it is.</p>
{% if product.url != blank %}<p style="margin:24px 0 0;"><a href="{{ product.url }}" style="${LINK}">Shop now</a></p>{% endif %}
<p style="margin:24px 0 0;font-size:14px;color:#4a4a4a;">Popular items can sell out again quickly. We will not email you about this item again unless you ask to be told next time.</p>`,
    ),
  },

  customer_email_change_confirmation: {
    handle: "customer_email_change_confirmation",
    title: "Customer email change confirmation",
    description: "Sent to a customer's new address to confirm they want their account to use it.",
    category: "customer",
    group: "Customer",
    canDisable: false,
    defaultEnabled: true,
    topic: "customers/email_changed",
    variables: [
      ...SHOP_VARS,
      { name: "customer.first_name", description: "Customer first name" },
      { name: "email_change.new_email", description: "The address the account will move to" },
      { name: "email_change.confirmation_url", description: "Link that confirms the change" },
    ],
    defaultSubject: "Confirm your new email address for {{ shop.name }}",
    defaultBody: emailShell(
      "Confirm your new email address",
      `<h1 style="font-size:18px;margin:0 0 8px;">Confirm your new email address</h1>
<p style="margin:0 0 16px;">Hi {{ customer.first_name }}, someone asked to change the email address on your {{ shop.name }} account.</p>
<p style="margin:0 0 16px;">New address: <strong>{{ email_change.new_email }}</strong></p>
{% if email_change.confirmation_url != blank %}<p style="margin:24px 0 0;"><a href="{{ email_change.confirmation_url }}" style="${LINK}">Confirm address</a></p>{% endif %}
<p style="margin:24px 0 0;font-size:14px;color:#4a4a4a;">If this was not you, ignore this email and your account keeps its current address.</p>`,
    ),
  },

  customer_marketing_confirmation: {
    handle: "customer_marketing_confirmation",
    title: "Customer marketing confirmation",
    description: "Sent to confirm a customer's marketing email subscription when double opt-in is on.",
    category: "customer",
    group: "Customer",
    canDisable: true,
    defaultEnabled: true,
    topic: "customers/marketing_confirmed",
    variables: [
      ...SHOP_VARS,
      { name: "customer.first_name", description: "Customer first name" },
      { name: "customer.email", description: "The address being subscribed" },
      { name: "marketing_confirmation.url", description: "Link that confirms the subscription" },
    ],
    defaultSubject: "Please confirm your subscription to {{ shop.name }}",
    defaultBody: emailShell(
      "Please confirm your subscription",
      `<h1 style="font-size:18px;margin:0 0 8px;">Confirm your email signup</h1>
<p style="margin:0 0 16px;">Thanks for signing up for news from {{ shop.name }}. Confirm below and we will start sending you updates.</p>
{% if marketing_confirmation.url != blank %}<p style="margin:24px 0 0;"><a href="{{ marketing_confirmation.url }}" style="${LINK}">Confirm signup</a></p>{% endif %}
<p style="margin:24px 0 0;font-size:14px;color:#4a4a4a;">Did not sign up? Ignore this email and you will not be subscribed.</p>`,
    ),
  },

  contact_customer: {
    handle: "contact_customer",
    title: "Contact customer",
    description: "The frame around a message your staff write to a customer from their profile or an order.",
    category: "customer",
    group: "Customer",
    canDisable: false,
    defaultEnabled: true,
    topic: "customers/contacted",
    variables: [
      ...SHOP_VARS,
      { name: "customer.first_name", description: "Customer first name" },
      { name: "message.subject", description: "The subject your staff typed" },
      { name: "message.body", description: "The message your staff typed, as plain text" },
      { name: "message.sender_name", description: "Name of the staff member who wrote it" },
    ],
    defaultSubject: "{% if message.subject != blank %}{{ message.subject }}{% else %}A message from {{ shop.name }}{% endif %}",
    defaultBody: emailShell(
      "A message from {{ shop.name }}",
      `<h1 style="font-size:18px;margin:0 0 8px;">A message from {{ shop.name }}</h1>
<p style="margin:0 0 16px;">Hi {{ customer.first_name }}, we have a note for you.</p>
<p style="margin:0 0 16px;">{{ message.body }}</p>
{% if message.sender_name != blank %}<p style="margin:0;color:#4a4a4a;">{{ message.sender_name }}, {{ shop.name }}</p>{% endif %}`,
    ),
  },

  customer_payment_method_add_request: {
    handle: "customer_payment_method_add_request",
    title: "Add a payment method",
    description: "Sent to ask a customer to save a payment method, for example to start a subscription.",
    category: "customer",
    group: "Saved payment methods",
    canDisable: false,
    defaultEnabled: true,
    topic: null,
    variables: PAYMENT_METHOD_VARS,
    defaultSubject: "Add a payment method for {{ shop.name }}",
    defaultBody: emailShell(
      "Add a payment method",
      `<h1 style="font-size:18px;margin:0 0 8px;">Add a card</h1>
<p style="margin:0 0 16px;">Hi {{ customer.first_name }}, {{ shop.name }} asked you to save a payment method so future orders can be paid without checking out again.</p>
{% if payment_method.url != blank %}<p style="margin:24px 0 0;"><a href="{{ payment_method.url }}" style="${LINK}">Add a card</a></p>{% endif %}
<p style="margin:24px 0 0;font-size:14px;color:#4a4a4a;">Your details are entered on a secure payment page and never sent by email.</p>`,
    ),
  },

  customer_payment_method_update_request: {
    handle: "customer_payment_method_update_request",
    title: "Update a payment method",
    description: "Sent to ask a customer to update a saved payment method that has expired or keeps failing.",
    category: "customer",
    group: "Saved payment methods",
    canDisable: false,
    defaultEnabled: true,
    topic: "customer_payment_methods/update_requested",
    variables: PAYMENT_METHOD_VARS,
    defaultSubject: "Please update your payment method for {{ shop.name }}",
    defaultBody: emailShell(
      "Please update your payment method",
      `<h1 style="font-size:18px;margin:0 0 8px;">Update your card</h1>
<p style="margin:0 0 16px;">Hi {{ customer.first_name }}, the payment method saved for your {{ shop.name }} purchases needs updating.</p>
{% if payment_method.brand != blank %}<p style="margin:0 0 16px;">{{ payment_method.brand }}{% if payment_method.last_digits != blank %} ending in {{ payment_method.last_digits }}{% endif %}{% if payment_method.expiry != blank %}, expires {{ payment_method.expiry }}{% endif %}</p>{% endif %}
{% if payment_method.url != blank %}<p style="margin:24px 0 0;"><a href="{{ payment_method.url }}" style="${LINK}">Update your card</a></p>{% endif %}`,
    ),
  },

  customer_payment_method_restore_request: {
    handle: "customer_payment_method_restore_request",
    title: "Restore a payment method",
    description: "Sent to ask a customer to save their payment method again after it was removed or could no longer be used.",
    category: "customer",
    group: "Saved payment methods",
    canDisable: false,
    defaultEnabled: true,
    topic: null,
    variables: PAYMENT_METHOD_VARS,
    defaultSubject: "Restore your saved payment method for {{ shop.name }}",
    defaultBody: emailShell(
      "Restore your saved payment method",
      `<h1 style="font-size:18px;margin:0 0 8px;">Please restore your payment method</h1>
<p style="margin:0 0 16px;">Hi {{ customer.first_name }}, a payment method you saved with {{ shop.name }} is no longer available, so upcoming orders cannot be charged.</p>
{% if payment_method.url != blank %}<p style="margin:24px 0 0;"><a href="{{ payment_method.url }}" style="${LINK}">Restore payment method</a></p>{% endif %}`,
    ),
  },

  return_label_created: {
    handle: "return_label_created",
    title: "Return label",
    description: "Sent with shipping instructions, tracking or a label for an approved return.",
    category: "customer",
    group: "Returns",
    canDisable: true,
    defaultEnabled: true,
    topic: "shipping_labels/return_purchased",
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "return.name", description: "Return identifier" },
      { name: "return.return_line_items", description: "Items being returned (title, quantity)" },
      { name: "return_label.url", description: "Link to print the return label" },
      { name: "return_label.tracking_company", description: "Carrier for the return" },
      { name: "return_label.tracking_number", description: "Tracking number of the return" },
      { name: "return_label.tracking_url", description: "Link to track the return" },
    ],
    defaultSubject: "{% if return_label.url != blank %}Return label{% else %}Return instructions{% endif %} for order {{ name }}",
    defaultBody: emailShell(
      "Return instructions for order {{ name }}",
      `{% if return_label.url != blank %}<h1 style="font-size:18px;margin:0 0 8px;">Your return label is ready</h1>
<p style="margin:0 0 16px;">Print the label for return <strong>{{ return.name }}</strong>, attach it to your parcel and drop it off with the carrier.</p>
{% else %}<h1 style="font-size:18px;margin:0 0 8px;">Your return shipment</h1>
<p style="margin:0 0 16px;">Pack the items below together for return <strong>{{ return.name }}</strong>.</p>{% endif %}
<ul>{% for item in return.return_line_items %}<li>{{ item.title }} (Quantity: {{ item.quantity }})</li>{% endfor %}</ul>
{% if return_label.tracking_number != blank %}<p style="margin:0 0 16px;">{% if return_label.tracking_company != blank %}{{ return_label.tracking_company }} &middot; {% endif %}Tracking: <strong>{{ return_label.tracking_number }}</strong></p>{% endif %}
{% if return_label.tracking_url != blank %}<p><a href="{{ return_label.tracking_url }}" style="${LINK}">Track your return</a></p>{% endif %}
{% if return_label.url != blank %}<p style="margin:24px 0 0;"><a href="{{ return_label.url }}" style="${LINK}">Print your return label</a></p>{% endif %}`,
    ),
  },

  staff_new_draft_order: {
    handle: "staff_new_draft_order",
    title: "New draft order",
    description: "Sent to staff notification addresses when a draft order is created, for example from a customer's quote request.",
    category: "staff",
    group: "Staff notifications",
    canDisable: true,
    defaultEnabled: true,
    topic: "draft_orders/create",
    variables: [
      { name: "admin_url", description: "Link to this record in Admin" },
      ...SHOP_VARS,
      { name: "name", description: "Draft order name (for example #D101)" },
      { name: "draft_order.total_price", description: "Draft order total (use | money_with_currency)" },
      { name: "draft_order.line_items", description: "Items on the draft (title, variant_title, quantity)" },
      { name: "customer.email", description: "Customer email address, when there is one" },
    ],
    defaultSubject: "New draft order {{ name }}",
    defaultBody: emailShell(
      "New draft order {{ name }}",
      `<h1 style="font-size:18px;font-weight:600;margin:0 0 8px;">A draft is ready to review</h1>
<p style="margin:0 0 16px;">Draft {{ name }} worth {{ draft_order.total_price | money_with_currency }} is waiting in your admin.</p>
{% if customer.email != blank %}<p style="margin:0 0 8px;">Customer: {{ customer.email }}</p>{% endif %}
<ul>{% for line in draft_order.line_items %}<li>{{ line.title }}{% if line.variant_title != "" and line.variant_title != "Default Title" %} ({{ line.variant_title }}){% endif %} &times; {{ line.quantity }}</li>{% endfor %}</ul>
${staffButton("admin_url", "Open draft")}`,
      true,
    ),
  },

  staff_order_dispute_update: {
    handle: "staff_order_dispute_update",
    title: "Payment dispute",
    description: "Sent to the shop's contact address when a customer's bank opens a chargeback or inquiry on an order.",
    category: "staff",
    group: "Staff notifications",
    canDisable: true,
    defaultEnabled: true,
    topic: "disputes/create",
    variables: [
      { name: "admin_url", description: "Link to this record in Admin" },
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "dispute.id", description: "The payment provider's dispute reference" },
      { name: "dispute.kind", description: "chargeback or inquiry" },
      { name: "dispute.amount", description: "Disputed amount, as the provider reported it" },
      { name: "dispute.currency", description: "Currency of the disputed amount" },
      { name: "dispute.reason", description: "Reason the bank gave" },
      { name: "dispute.evidence_due_by", description: "Date evidence is due (YYYY-MM-DD), blank when not stated" },
    ],
    defaultSubject: "Payment dispute on order {{ name }} ({{ dispute.amount }} {{ dispute.currency }})",
    defaultBody: emailShell(
      "Payment dispute on order {{ name }}",
      `<h1 style="font-size:18px;font-weight:600;margin:0 0 8px;">Your payment needs a response</h1>
<p style="margin:0 0 16px;">A {% if dispute.kind == "inquiry" %}payment inquiry{% else %}chargeback{% endif %} was opened on order <strong>{{ name }}</strong>.</p>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:400;">Amount</th><td style="${CSS.cell}${CSS.right}font-weight:400;">${DISPUTE_AMOUNT}</td></tr>
<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:400;">Reason</th><td style="${CSS.cell}${CSS.right}font-weight:400;">${DISPUTE_REASON}</td></tr>
<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:700;">Respond by</th><td style="${CSS.cell}${CSS.right}font-weight:700;">{% if dispute.evidence_due_by != blank %}{{ dispute.evidence_due_by | calendar_day }}{% else %}not stated{% endif %}</td></tr>
<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:400;">Reference</th><td style="${CSS.cell}${CSS.right}font-weight:400;">{{ dispute.id }}</td></tr>
</table>
<p style="margin:16px 0 0;">{% if admin_url != blank %}Review evidence in Admin to see where to respond.{% else %}Check your payment provider’s dashboard for response options.{% endif %} Respond before the deadline. A dispute that gets no response is usually decided for the cardholder.</p>
${staffButton("admin_url", "Review evidence")}`,
      true,
    ),
  },

  fulfillment_request_notification: {
    handle: "fulfillment_request_notification",
    title: "Fulfillment request",
    description: "Sent to a fulfillment service that works by email, asking it to pack and ship items from an order.",
    category: "staff",
    group: "Fulfillment requests",
    canDisable: true,
    defaultEnabled: true,
    topic: null,
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "fulfillment_request.service_name", description: "Name of the fulfillment service" },
      { name: "fulfillment_request.message", description: "Note from the shop to the service" },
      { name: "fulfillment_request.line_items", description: "Items to fulfil (title, variant_title, sku, quantity)" },
      { name: "shipping_address", description: "Where to ship (lines)" },
      { name: "shipping_method.title", description: "Shipping method the customer chose" },
    ],
    defaultSubject: "Fulfillment request for order {{ name }} from {{ shop.name }}",
    defaultBody: emailShell(
      "Fulfillment request for order {{ name }}",
      `<h1 style="font-size:18px;margin:0 0 8px;">Please fulfil order {{ name }}</h1>
<p style="margin:0 0 16px;">{{ shop.name }} asks {% if fulfillment_request.service_name != blank %}{{ fulfillment_request.service_name }}{% else %}you{% endif %} to pack and ship the items below.</p>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
<thead><tr><th scope="col" style="${CSS.cell}text-align:left;font-weight:700;">Item</th><th scope="col" style="${CSS.cell}text-align:left;font-weight:700;">SKU</th><th scope="col" style="${CSS.cell}${CSS.right}font-weight:700;">Quantity</th></tr></thead>
<tbody>
{% for line in fulfillment_request.line_items %}<tr><td style="${CSS.cell}">{{ line.title }}{% if line.variant_title != "" and line.variant_title != "Default Title" %}<br><span style="color:#4a4a4a;">{{ line.variant_title }}</span>{% endif %}</td><td style="${CSS.cell}">{{ line.sku }}</td><td style="${CSS.cell}${CSS.right}">{{ line.quantity }}</td></tr>
{% endfor %}</tbody>
</table>
{% if shipping_address.lines.size > 0 %}<h2 style="font-size:18px;margin:24px 0 8px;">Ship to</h2>
<p style="margin:0;">{% for addr_line in shipping_address.lines %}{{ addr_line }}{% unless forloop.last %}<br>{% endunless %}{% endfor %}</p>{% endif %}
{% if shipping_method.title != blank %}<p style="margin:16px 0 0;">Shipping method: {{ shipping_method.title }}</p>{% endif %}
{% if fulfillment_request.message != blank %}<h2 style="font-size:18px;margin:24px 0 8px;">Note from the shop</h2>
<p style="margin:0;">{{ fulfillment_request.message }}</p>{% endif %}`,
    ),
  },

};

const HEADING = /(<h1 style="font-size:(?:18|24)px;(?:font-weight:600;)?margin:0 0 8px;">)([\s\S]*?)(<\/h1>)/;
const INTRO = /(<\/h1>\n<p style="margin:0 0 16px;">)([\s\S]*?)(<\/p>)/;
const CTA = /(style="\{\{ brand\.link_style \}\}">)([^<{}]+)(<\/a>)/;
// A piece may be swapped only when its default wording shows nothing plain text cannot say: no tag, and no value but the three introText may name.
// An amount ({{ total_price | money_with_currency }}) or a return's name stays in the default wording, so custom text cannot drop it or hard-code a
// wrong one.
const replaceable = (source: string) =>
  !/\{%|%\}/.test(source) && [...source.matchAll(/\{\{([\s\S]*?)\}\}/g)].every((m) => ["name", "customer.first_name", "shop.name"].includes(m[1].trim()));

/**
 * Each default body with its copy slots: the first heading, the line under it and the first link's label become "the shop's text, else the default".
 * With no copy every slot renders its default, so the mail is unchanged byte for byte (brand-email.test.ts).
 */
function withCopySlots(spec: BaseSpec): NotificationSpec {
  let body = spec.defaultBody;
  const defaultCopy: Partial<Record<CopyField, string>> = {};
  const copyFields: CopyField[] = [];
  const lockedCopyFields: CopyField[] = [];
  for (const [field, pattern, slot] of [["heading", HEADING, "heading"], ["introText", INTRO, "intro_text"], ["ctaLabel", CTA, "cta_label"]] as const) {
    const m = pattern.exec(body);
    if (!m) continue;
    if (!replaceable(m[2])) {
      lockedCopyFields.push(field);
      continue;
    }
    body = body.replace(pattern, `$1{% if copy.${slot} != blank %}{{ copy.${slot} }}{% else %}${m[2].replaceAll("$", "$$$$")}{% endif %}$3`);
    defaultCopy[field] = m[2];
    copyFields.push(field);
  }
  // Style the first named action only after finding its editable label. Keep secondary links inline.
  body = body.replace('style="{{ brand.link_style }}">', 'style="{% if brand.themed %}{{ brand.link_style }}{% else %}display:inline-block;padding:7px 12px;border-radius:6px;background:#1a1a1a;color:#ffffff;font-size:13px;font-weight:500;text-decoration:none;{% endif %}">');
  copyFields.push("footerText");
  return { ...spec, defaultBody: body, copyFields, defaultCopy, lockedCopyFields };
}

export const NOTIFICATION_CATALOGUE: Record<NotificationHandle, NotificationSpec> = Object.fromEntries(
  NOTIFICATION_HANDLES.map((h) => [h, withCopySlots(BASE_CATALOGUE[h])]),
) as Record<NotificationHandle, NotificationSpec>;

export const NOTIFICATION_LIST: readonly NotificationSpec[] = NOTIFICATION_HANDLES.map((h) => NOTIFICATION_CATALOGUE[h]);
