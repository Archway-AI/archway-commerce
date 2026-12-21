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
  | "Local pickup"
  | "Gift cards"
  | "Customer"
  | "Returns"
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
   * can still edit, preview and test it, and the admin labels it "Not sent automatically". A test holds every non-null topic to EMAIL_TOPICS.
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
  // Customer — Checkout
  "abandoned_checkout",
  // Customer — Shipping
  "shipping_confirmation",
  "shipping_update",
  "out_for_delivery",
  "delivered",
  // Customer — Local pickup
  "local_pickup_ready",
  // Customer — Gift cards
  "gift_card_created",
  // Customer — Customer accounts
  "customer_account_invite",
  "customer_account_welcome",
  "customer_password_reset",
  // Customer — Returns & exchanges
  "return_request_confirmation",
  "return_approved",
  "return_declined",
  "return_received",
  "exchange_created",
  // Staff
  "staff_new_order",
  "staff_new_return_request",
  "staff_low_stock",
] as const;

export type NotificationHandle = (typeof NOTIFICATION_HANDLES)[number];

export const isNotificationHandle = (value: unknown): value is NotificationHandle =>
  typeof value === "string" && (NOTIFICATION_HANDLES as readonly string[]).includes(value);

/**
 * Every default body's frame. Its styles, logo and notes come from `brand` (src/checkout/theme.ts emailBrand), which Archway builds from the shop's
 * parsed checkout theme: style strings from validated tokens, the logo only while it is on one of the shop's hosts, and the notes as plain text. With
 * no theme every `brand` string is the one this frame held before themes, and the notes are empty, so the mail is unchanged byte for byte.
 */
const emailShell = (titleExpr: string, inner: string): string => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${titleExpr}</title></head>
<body style="{{ brand.body_style }}">
<div style="{{ brand.card_style }}">
{% if brand.themed %}<div style="{{ brand.header_style }}">{% if brand.logo_url != blank %}<img src="{{ brand.logo_url }}" alt="{{ shop.name }}" height="{{ brand.logo_height }}" style="display:block;border:0;height:{{ brand.logo_height }}px;width:auto;max-width:100%;">{% else %}{{ shop.name }}{% endif %}</div>{% else %}<p style="margin:0 0 16px;font-size:14px;letter-spacing:.04em;text-transform:uppercase;color:#4a4a4a;">{{ shop.name }}</p>{% endif %}{% if brand.header_note != blank %}
<p style="margin:0 0 16px;font-size:14px;color:#4a4a4a;">{{ brand.header_note }}</p>{% endif %}
${inner}{% if copy.footer_text != blank %}
<p style="margin:24px 0 0;">{{ copy.footer_text }}</p>{% endif %}{% if brand.footer_note != blank %}
<p style="margin:24px 0 0;font-size:14px;color:#4a4a4a;">{{ brand.footer_note }}</p>{% endif %}
</div>
</body>
</html>`;

/** A link's style: the theme's accent (brand.link_style). */
const LINK = "{{ brand.link_style }}";

const SHOP_VARS: readonly VariableDoc[] = [
  { name: "shop.name", description: "Store name" },
  { name: "shop.email", description: "Store contact email" },
  { name: "shop.url", description: "Storefront URL" },
];

const ORDER_CORE_VARS: readonly VariableDoc[] = [
  ...SHOP_VARS,
  { name: "name", description: "Order name (for example #1001)" },
  { name: "order.name", description: "Order name (nested)" },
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
      `<h1 style="font-size:24px;margin:0 0 8px;">Thank you for your order</h1>
<p style="margin:0 0 16px;">Order <strong>{{ name }}</strong> is confirmed. We will email you again if anything changes.</p>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
<caption style="text-align:left;font-size:18px;font-weight:700;padding-bottom:8px;">Items</caption>
<thead><tr><th scope="col" style="${CSS.cell}text-align:left;font-weight:700;">Item</th><th scope="col" style="${CSS.cell}${CSS.right}font-weight:700;">Price</th></tr></thead>
<tbody>
{% for line in line_items %}<tr><td style="${CSS.cell}">{{ line.title }}{% if line.variant_title != "" and line.variant_title != "Default Title" %}<br><span style="color:#4a4a4a;">{{ line.variant_title }}</span>{% endif %}{% for p in line.properties %}<br><span style="color:#4a4a4a;">{{ p.first }}: {{ p.last }}</span>{% endfor %}<br><span style="color:#4a4a4a;">Quantity: {{ line.quantity }}</span></td><td style="${CSS.cell}${CSS.right}">{{ line.original_line_price | money_with_currency }}</td></tr>
{% endfor %}</tbody>
</table>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-top:16px;">
<caption style="text-align:left;font-size:18px;font-weight:700;padding-bottom:8px;">Order summary</caption>
<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:400;">Subtotal</th><td style="${CSS.cell}${CSS.right}font-weight:400;">{{ subtotal_price | money_with_currency }}</td></tr>
{% if discounts_amount > 0 %}<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:400;">Discount{% if discounts.size > 0 %} ({% for d in discounts %}{{ d.code }}{% unless forloop.last %}, {% endunless %}{% endfor %}){% endif %}</th><td style="${CSS.cell}${CSS.right}font-weight:400;">&minus;{{ discounts_amount | money_with_currency }}</td></tr>
{% endif %}<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:400;">Shipping</th><td style="${CSS.cell}${CSS.right}font-weight:400;">{{ shipping_price | money_with_currency }}</td></tr>
<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:400;">{% if taxes_included %}Included tax{% else %}Tax{% endif %}</th><td style="${CSS.cell}${CSS.right}font-weight:400;">{{ tax_price | money_with_currency }}</td></tr>
<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:700;">Total</th><td style="${CSS.cell}${CSS.right}font-weight:700;">{{ total_price | money_with_currency }}</td></tr>
</table>
{% if shipping_address.lines.size > 0 %}<h2 style="font-size:18px;margin:24px 0 8px;">Shipping address</h2>
<p style="margin:0;">{% for addr_line in shipping_address.lines %}{{ addr_line }}{% unless forloop.last %}<br>{% endunless %}{% endfor %}</p>{% endif %}
{% if gift_cards.size > 0 %}<h2 style="font-size:18px;margin:24px 0 8px;">Your gift cards</h2>
{% for gc in gift_cards %}<p style="margin:0 0 4px;"><code>{{ gc.code }}</code> &middot; {{ gc.initial_value | money_with_currency }}</p>
{% endfor %}{% endif %}
{% if confirmation_url != "" %}<p style="margin:24px 0 0;"><a href="{{ confirmation_url }}" style="${LINK}">View your order confirmation page</a></p>{% endif %}
{% if order_status_url != "" %}<p style="margin:8px 0 0;"><a href="{{ order_status_url }}" style="${LINK}">Check your order status</a></p>{% endif %}`,
    ),
    defaultText: `{{ shop.name }}

{% if brand.header_note != blank %}{{ brand.header_note }}

{% endif %}{% if copy.heading != blank %}{{ copy.heading }}

{% else %}Thank you for your order. {% endif %}{% if copy.intro_text != blank %}{{ copy.intro_text }}{% else %}Order {{ name }} is confirmed.{% endif %}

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
{% endfor %}{% endif %}{% if confirmation_url != "" %}
{% if copy.cta_label != blank %}{{ copy.cta_label }}{% else %}View your order confirmation page{% endif %}: {{ confirmation_url }}
{% endif %}{% if order_status_url != "" %}Check your order status: {{ order_status_url }}
{% endif %}{% if copy.footer_text != blank %}
{{ copy.footer_text }}
{% endif %}{% if brand.footer_note != blank %}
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
    topic: null,
    variables: ORDER_CORE_VARS,
    defaultSubject: "Order {{ name }} updated",
    defaultBody: emailShell(
      "Order {{ name }} updated",
      `<h1 style="font-size:24px;margin:0 0 8px;">Your order was updated</h1>
<p style="margin:0 0 16px;">Order <strong>{{ name }}</strong> has been edited. Here is your updated summary.</p>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
<tbody>
{% for line in line_items %}<tr><td style="${CSS.cell}">{{ line.title }}{% if line.variant_title != "" and line.variant_title != "Default Title" %}<br><span style="color:#4a4a4a;">{{ line.variant_title }}</span>{% endif %}<br><span style="color:#4a4a4a;">Quantity: {{ line.quantity }}</span></td><td style="${CSS.cell}${CSS.right}">{{ line.original_line_price | money_with_currency }}</td></tr>
{% endfor %}</tbody>
</table>
<p style="margin:16px 0 0;"><strong>Updated total: {{ total_price | money_with_currency }}</strong></p>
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
    defaultSubject: "Invoice for order {{ name }}",
    defaultBody: emailShell(
      "Invoice for order {{ name }}",
      `<h1 style="font-size:24px;margin:0 0 8px;">Invoice for order {{ name }}</h1>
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
    defaultSubject: "Order {{ name }} cancelled",
    defaultBody: emailShell(
      "Order {{ name }} cancelled",
      `<h1 style="font-size:24px;margin:0 0 8px;">Order {{ name }} cancelled</h1>
<p style="margin:0 0 16px;">Your order {{ name }} has been cancelled.</p>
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
      `<h1 style="font-size:24px;margin:0 0 8px;">Your refund is on its way</h1>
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
      `<h1 style="font-size:24px;margin:0 0 8px;">Still thinking it over?</h1>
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
      `<h1 style="font-size:24px;margin:0 0 8px;">Your order is on its way</h1>
<p style="margin:0 0 16px;">Order {{ name }} has shipped. Here is what is in this shipment and how to follow it.</p>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
<caption style="text-align:left;font-size:18px;font-weight:700;padding-bottom:8px;">In this shipment</caption>
<tbody>
{% for item in fulfillment.fulfillment_line_items %}<tr><td style="${CSS.cell}">{{ item.line_item.title }}{% if item.line_item.variant_title != "" and item.line_item.variant_title != "Default Title" %}<br><span style="color:#4a4a4a;">{{ item.line_item.variant_title }}</span>{% endif %}{% for p in item.line_item.properties %}<br><span style="color:#4a4a4a;">{{ p.first }}: {{ p.last }}</span>{% endfor %}</td><td style="${CSS.cell}${CSS.right}">Quantity: {{ item.quantity }}</td></tr>
{% endfor %}</tbody>
</table>
{% if fulfillment.tracking_number != "" or fulfillment.tracking_url != "" %}<h2 style="font-size:18px;margin:24px 0 8px;">Tracking</h2>
<p style="margin:0;">{% if fulfillment.tracking_company != "" %}{{ fulfillment.tracking_company }}<br>{% endif %}{% if fulfillment.tracking_number != "" %}Tracking number: <strong>{{ fulfillment.tracking_number }}</strong>{% endif %}{% if fulfillment.tracking_url != "" %}<br><a href="{{ fulfillment.tracking_url }}" style="${LINK}">Track your package</a>{% endif %}</p>{% endif %}
{% if order_status_url != "" %}<p style="margin:24px 0 0;"><a href="{{ order_status_url }}" style="${LINK}">Check your order status</a></p>{% endif %}`,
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
      `<h1 style="font-size:24px;margin:0 0 8px;">Your tracking information changed</h1>
<p style="margin:0 0 16px;">The tracking information for your shipment of order {{ name }} changed. This is the current information.</p>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
<caption style="text-align:left;font-size:18px;font-weight:700;padding-bottom:8px;">In this shipment</caption>
<tbody>
{% for item in fulfillment.fulfillment_line_items %}<tr><td style="${CSS.cell}">{{ item.line_item.title }}{% if item.line_item.variant_title != "" and item.line_item.variant_title != "Default Title" %}<br><span style="color:#4a4a4a;">{{ item.line_item.variant_title }}</span>{% endif %}{% for p in item.line_item.properties %}<br><span style="color:#4a4a4a;">{{ p.first }}: {{ p.last }}</span>{% endfor %}</td><td style="${CSS.cell}${CSS.right}">Quantity: {{ item.quantity }}</td></tr>
{% endfor %}</tbody>
</table>
{% if fulfillment.tracking_number != "" or fulfillment.tracking_url != "" %}<h2 style="font-size:18px;margin:24px 0 8px;">Tracking</h2>
<p style="margin:0;">{% if fulfillment.tracking_company != "" %}{{ fulfillment.tracking_company }}<br>{% endif %}{% if fulfillment.tracking_number != "" %}Tracking number: <strong>{{ fulfillment.tracking_number }}</strong>{% endif %}{% if fulfillment.tracking_url != "" %}<br><a href="{{ fulfillment.tracking_url }}" style="${LINK}">Track your package</a>{% endif %}</p>{% endif %}
{% if order_status_url != "" %}<p style="margin:24px 0 0;"><a href="{{ order_status_url }}" style="${LINK}">Check your order status</a></p>{% endif %}`,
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
      `<h1 style="font-size:24px;margin:0 0 8px;">Your order is out for delivery</h1>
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
      `<h1 style="font-size:24px;margin:0 0 8px;">Your order has been delivered</h1>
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
      `<h1 style="font-size:24px;margin:0 0 8px;">Order {{ name }} is ready for pickup</h1>
{% if location.name != "" %}<p style="margin:0 0 16px;">Collect your order at {{ location.name }}.</p>{% else %}<p style="margin:0 0 16px;">You can collect your order now.</p>{% endif %}
{% if location.address != "" %}<p style="margin:0 0 16px;color:#4a4a4a;">{{ location.address }}</p>{% endif %}`,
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
      `<h1 style="font-size:24px;margin:0 0 8px;">Your gift card</h1>
<p style="margin:0 0 16px;">Your {{ gift_card.initial_value | money_with_currency }} gift card is ready to use.</p>
<p style="margin:0 0 16px;">Gift card code: <code>{{ gift_card.code }}</code></p>
{% if gift_card.expires_on != "" %}<p style="margin:0;color:#4a4a4a;">Expires on: {{ gift_card.expires_on }}</p>{% endif %}`,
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
    topic: null,
    variables: [
      ...SHOP_VARS,
      { name: "customer.first_name", description: "Customer first name" },
      { name: "customer.email", description: "Customer email address" },
      { name: "customer.account_activation_url", description: "Link to activate the customer account" },
    ],
    defaultSubject: "Customer account activation for {{ shop.name }}",
    defaultBody: emailShell(
      "Customer account activation",
      `<h1 style="font-size:24px;margin:0 0 8px;">Activate your account</h1>
<p style="margin:0 0 16px;">Hi {{ customer.first_name }}, you have been invited to activate your customer account at {{ shop.name }}.</p>
{% if customer.account_activation_url != "" %}<p style="margin:24px 0 0;"><a href="{{ customer.account_activation_url }}" style="${LINK}">Activate your account</a></p>{% endif %}`,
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
    topic: null,
    variables: [
      ...SHOP_VARS,
      { name: "customer.first_name", description: "Customer first name" },
      { name: "customer.email", description: "Customer email address" },
      { name: "customer.account_url", description: "Link to the customer account page" },
    ],
    defaultSubject: "Welcome to {{ shop.name }}",
    defaultBody: emailShell(
      "Welcome to {{ shop.name }}",
      `<h1 style="font-size:24px;margin:0 0 8px;">Welcome to {{ shop.name }}</h1>
<p style="margin:0 0 16px;">Hi {{ customer.first_name }}, your customer account is active. You can view your order history and manage your details any time.</p>
{% if customer.account_url != "" %}<p style="margin:24px 0 0;"><a href="{{ customer.account_url }}" style="${LINK}">Visit your account</a></p>{% endif %}`,
    ),
  },

  customer_password_reset: {
    handle: "customer_password_reset",
    title: "Customer account password reset",
    description: "Sent automatically to the customer when they ask to reset their password.",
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
      `<h1 style="font-size:24px;margin:0 0 8px;">Reset your password</h1>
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
    topic: null,
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "return.name", description: "Return identifier" },
      { name: "return.return_line_items", description: "Items requested for return (title, quantity, reason)" },
    ],
    defaultSubject: "Return request received for order {{ name }}",
    defaultBody: emailShell(
      "Return request received for order {{ name }}",
      `<h1 style="font-size:24px;margin:0 0 8px;">We received your return request</h1>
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
    topic: null,
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "return.name", description: "Return identifier" },
      { name: "return.return_line_items", description: "Approved return items" },
    ],
    defaultSubject: "Return approved for order {{ name }}",
    defaultBody: emailShell(
      "Return approved for order {{ name }}",
      `<h1 style="font-size:24px;margin:0 0 8px;">Your return was approved</h1>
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
    topic: null,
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
      `<h1 style="font-size:24px;margin:0 0 8px;">Your return request was declined</h1>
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
      `<h1 style="font-size:24px;margin:0 0 8px;">Return received for order {{ name }}</h1>
<p style="margin:0 0 16px;">We received your returned items.</p>`,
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
    topic: null,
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
      `<h1 style="font-size:24px;margin:0 0 8px;">Your exchange is confirmed</h1>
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
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "email", description: "Customer email address" },
      { name: "total_price", description: "Order total (use | money_with_currency)" },
      { name: "line_items", description: "Items in the order" },
    ],
    defaultSubject: "New order {{ name }}",
    defaultBody: emailShell(
      "New order {{ name }}",
      `<h1 style="font-size:24px;margin:0 0 8px;">New order {{ name }}</h1>
<p style="margin:0 0 8px;">Customer: {{ email }}</p>
<p style="margin:0 0 16px;">Order total: {{ total_price | money_with_currency }}.</p>`,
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
    topic: null,
    variables: [
      ...SHOP_VARS,
      { name: "name", description: "Order name (for example #1001)" },
      { name: "return.name", description: "Return identifier" },
      { name: "customer.email", description: "Customer email address" },
      { name: "return.return_line_items", description: "Items requested for return" },
    ],
    defaultSubject: "New return request {{ return.name }} for order {{ name }}",
    defaultBody: emailShell(
      "New return request {{ return.name }}",
      `<h1 style="font-size:24px;margin:0 0 8px;">New return request</h1>
<p style="margin:0 0 16px;">Return <strong>{{ return.name }}</strong> was requested for order <strong>{{ name }}</strong> by {{ customer.email }}.</p>
<ul>{% for item in return.return_line_items %}<li>{{ item.title }} (Quantity: {{ item.quantity }})</li>{% endfor %}</ul>`,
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
    topic: null,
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
      `<h1 style="font-size:24px;margin:0 0 8px;">Low stock alert</h1>
<p style="margin:0 0 16px;"><strong>{{ inventory_level.product_title }}</strong>{% if inventory_level.variant_title != "" and inventory_level.variant_title != "Default Title" %} ({{ inventory_level.variant_title }}){% endif %} is low on stock at {{ inventory_level.location_name }}.</p>
<p style="margin:0;">SKU: {{ inventory_level.sku }}<br>Available: <strong>{{ inventory_level.available }}</strong> (threshold: {{ inventory_level.threshold }})</p>`,
    ),
  },
};

const HEADING = /(<h1 style="font-size:24px;margin:0 0 8px;">)([\s\S]*?)(<\/h1>)/;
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
  copyFields.push("footerText");
  return { ...spec, defaultBody: body, copyFields, defaultCopy, lockedCopyFields };
}

export const NOTIFICATION_CATALOGUE: Record<NotificationHandle, NotificationSpec> = Object.fromEntries(
  NOTIFICATION_HANDLES.map((h) => [h, withCopySlots(BASE_CATALOGUE[h])]),
) as Record<NotificationHandle, NotificationSpec>;

export const NOTIFICATION_LIST: readonly NotificationSpec[] = NOTIFICATION_HANDLES.map((h) => NOTIFICATION_CATALOGUE[h]);
