// Thin delivery bridge between src/email/deliver.ts and the merchant-editable notification template engine.
// Keeps edits to src/email/deliver.ts minimal (merge note with lane/dun) and builds Shopify-shaped Liquid contexts from real DB rows.
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { customers, orders, shops } from "../db/schema.ts";
import { addressLines } from "../email/templates.ts";
import type { MailingAddress } from "../orders/address.ts";
import type { OrderMail, RefundMail, Rendered, ShippingMail } from "../email/templates.ts";
import type { AbandonedMail } from "../abandoned/template.ts";
import { displayOrderName } from "../orders/name.ts";
import { visibleLineAttributes } from "../line-attributes.ts";
import type { LineAttribute } from "../line-attributes.ts";
import type { NotificationHandle } from "./catalogue.ts";
import { renderForShop } from "./service.ts";

export type DeliveredRender = { disabled: true } | ({ disabled: false } & Rendered);

/** Shopify's `customer` object, as far as the templates advertise it. */
export type CustomerVars = { first_name: string; last_name: string; name: string; email: string };

/**
 * The facts about one message that its own row does not carry: the outbox row (named in a fallback ops notice), the shop's storefront link
 * (from the shop's own email settings, which the preview uses too) and the customer.
 */
export type Delivery = { outboxId?: string; shopUrl?: string; publicUrl?: string; customer?: CustomerVars };

export const customerVars = (first: string | null | undefined, last: string | null | undefined, email: string | null | undefined): CustomerVars => {
  const first_name = (first ?? "").trim();
  const last_name = (last ?? "").trim();
  return { first_name, last_name, name: [first_name, last_name].filter(Boolean).join(" "), email: email ?? "" };
};

const nameOn = (details: unknown): string => {
  const name = details && typeof details === "object" ? (details as Record<string, unknown>).name : undefined;
  return typeof name === "string" ? name.trim() : "";
};

/** An order's customer: the customer record's name, else the billing or shipping name, which is all a guest checkout gives. */
export async function orderCustomer(
  db: Db,
  orgId: string,
  order: Pick<typeof orders.$inferSelect, "customerId" | "email" | "billingAddress" | "shippingAddress">,
): Promise<CustomerVars> {
  const [record] = order.customerId
    ? await db.select({ first: customers.firstName, last: customers.lastName }).from(customers)
      .where(and(eq(customers.orgId, orgId), eq(customers.id, order.customerId)))
    : [];
  if (record?.first || record?.last) return customerVars(record.first, record.last, order.email);
  const [first = "", ...rest] = (nameOn(order.billingAddress) || nameOn(order.shippingAddress)).split(/\s+/);
  return customerVars(first, rest.join(" "), order.email);
}

const httpLink = (value: string | null | undefined): string => {
  if (!value) return "";
  try {
    const u = new URL(value);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : "";
  } catch {
    return "";
  }
};

async function shopContext(db: Db, orgId: string, fallbackName: string, currency?: string) {
  const [shop] = await db
    .select({ name: shops.name, email: shops.email, contactEmail: shops.contactEmail, currency: shops.currency, moneyFormat: shops.moneyFormat })
    .from(shops)
    .where(eq(shops.orgId, orgId));
  return {
    name: fallbackName || shop?.name || "",
    email: shop?.contactEmail ?? shop?.email ?? "",
    currency: (currency ?? shop?.currency ?? "USD").toUpperCase(),
    money_format: shop?.moneyFormat ?? "${{amount}}",
  };
}

function addressContext(address: MailingAddress | null) {
  return {
    name: address?.name ?? "",
    address1: address?.address1 ?? "",
    address2: address?.address2 ?? "",
    city: address?.city ?? "",
    province_code: address?.provinceCode ?? address?.province ?? "",
    zip: address?.zip ?? "",
    country: address?.countryCode ?? address?.country ?? "",
    lines: addressLines(address),
  };
}

/** Shopify's `line_item.properties`, as [name, value] pairs (`{{ p.first }}: {{ p.last }}`), holding only what the shopper may see. */
const properties = (attributes: LineAttribute[] | undefined) => visibleLineAttributes(attributes).map((a) => [a.key, a.value]);

/** Renders with what every template may use besides its own object: the shop's storefront link and the customer the mail is for. */
async function deliver(
  db: Db,
  orgId: string,
  handle: NotificationHandle,
  context: Record<string, unknown>,
  at: Delivery,
): Promise<DeliveredRender> {
  const shop = { ...(context.shop as Record<string, unknown>), url: at.shopUrl ?? "" };
  const res = await renderForShop(db, orgId, handle, { ...context, shop, ...(at.customer ? { customer: at.customer } : {}) }, { outboxId: at.outboxId, urls: { publicUrl: at.publicUrl, storefrontUrl: at.shopUrl } });
  if (res.disabled) return { disabled: true };
  return { disabled: false, ...res.rendered };
}

export async function renderOrderConfirmationNotification(db: Db, orgId: string, m: OrderMail, at: Delivery = {}): Promise<DeliveredRender> {
  const name = displayOrderName(m);
  const shop = await shopContext(db, orgId, m.shopName, m.currency);
  // Shopify's line_item: final_line_price is after the line's own discounts; the default template prints original_line_price beside its Discount row.
  const line_items = m.lines.map((l) => {
    const originalMinor = l.unitMinor * BigInt(l.quantity);
    const discountMinor = l.discountMinor ?? 0n;
    return {
      title: l.title,
      variant_title: l.variantTitle,
      quantity: l.quantity,
      price: Number(l.unitMinor),
      original_line_price: Number(originalMinor),
      line_level_total_discount: Number(discountMinor),
      final_line_price: Number(originalMinor - discountMinor),
      variant: { title: l.variantTitle },
      properties: properties(l.attributes),
    };
  });
  const discounts = m.discounts.map((d) => ({ code: d.code, amount: Number(d.amountMinor) }));
  const shipping_address = addressContext(m.shippingAddress);
  const gift_cards = (m.giftCards ?? []).map((g) => ({ code: g.code, initial_value: Number(g.amountMinor) }));
  const order = {
    name,
    order_number: m.number,
    currency: m.currency,
    subtotal_price: Number(m.subtotalMinor),
    discounts_amount: Number(m.discountMinor),
    shipping_price: Number(m.shippingMinor),
    taxes_included: m.taxesIncluded ?? false,
    tax_price: Number(m.taxMinor),
    total_price: Number(m.totalMinor),
    confirmation_url: httpLink(m.thanksUrl),
    order_status_url: httpLink(m.statusUrl),
    line_items,
    discounts,
    shipping_address,
    gift_cards,
  };
  return deliver(db, orgId, "order_confirmation", {
    shop,
    order,
    currency: m.currency,
    name,
    order_number: m.number,
    subtotal_price: order.subtotal_price,
    discounts_amount: order.discounts_amount,
    shipping_price: order.shipping_price,
    taxes_included: order.taxes_included,
    tax_price: order.tax_price,
    total_price: order.total_price,
    confirmation_url: order.confirmation_url,
    order_status_url: order.order_status_url,
    line_items,
    discounts,
    shipping_address,
    gift_cards,
  }, at);
}

export async function renderRefundNotification(db: Db, orgId: string, m: RefundMail, at: Delivery = {}): Promise<DeliveredRender> {
  const name = displayOrderName(m);
  const shop = await shopContext(db, orgId, m.shopName, m.currency);
  const refund = {
    amount: Number(m.refundMinor),
    refunded_total: Number(m.refundedTotalMinor),
    order_total: Number(m.orderTotalMinor),
    is_full: m.refundedTotalMinor >= m.orderTotalMinor,
  };
  const order = { name, order_number: m.number, currency: m.currency, total_price: Number(m.orderTotalMinor), order_status_url: httpLink(m.thanksUrl) };
  return deliver(db, orgId, "order_refund", {
    shop,
    order,
    currency: m.currency,
    name,
    order_number: m.number,
    order_status_url: order.order_status_url,
    refund,
    refunds: [refund],
  }, at);
}

export async function renderShippingNotification(
  db: Db,
  orgId: string,
  handle: "shipping_confirmation" | "shipping_update" | "out_for_delivery" | "delivered",
  m: ShippingMail,
  at: Delivery = {},
): Promise<DeliveredRender> {
  const name = displayOrderName(m);
  const shop = await shopContext(db, orgId, m.shopName);
  const trackingUrl = httpLink(m.trackingUrl);
  const orderStatusUrl = httpLink(m.statusUrl ?? m.thanksUrl);
  const line_items = m.items.map((i) => ({ title: i.title, variant_title: i.variantTitle, quantity: i.quantity, variant: { title: i.variantTitle }, properties: properties(i.attributes) }));
  const fulfillment = {
    tracking_company: m.trackingCompany ?? "",
    tracking_number: m.trackingNumber ?? "",
    tracking_url: trackingUrl,
    line_items,
    fulfillment_line_items: line_items.map((line_item) => ({ quantity: line_item.quantity, line_item })),
  };
  const order = { name, order_number: m.number, order_status_url: orderStatusUrl, line_items };
  return deliver(db, orgId, handle, {
    shop,
    order,
    name,
    order_number: m.number,
    order_status_url: orderStatusUrl,
    fulfillment,
    fulfillments: [fulfillment],
    line_items,
  }, at);
}

export async function renderPickupReadyNotification(
  db: Db,
  orgId: string,
  m: { shopName: string; number: number; displayName?: string | null; locationName?: string | null; locationAddress?: string | null; statusUrl?: string },
  at: Delivery = {},
): Promise<DeliveredRender> {
  const name = displayOrderName(m);
  const shop = await shopContext(db, orgId, m.shopName);
  const location = { name: m.locationName ?? "", address: m.locationAddress ?? "" };
  const order = { name, order_number: m.number, order_status_url: httpLink(m.statusUrl) };
  return deliver(db, orgId, "local_pickup_ready", {
    shop,
    order,
    name,
    order_number: m.number,
    order_status_url: order.order_status_url,
    location,
  }, at);
}

export async function renderGiftCardNotification(
  db: Db,
  orgId: string,
  m: { shopName: string; code: string; initialMinor: bigint; balanceMinor: bigint; currency: string; expiresOn?: string | null },
  at: Delivery = {},
): Promise<DeliveredRender> {
  const shop = await shopContext(db, orgId, m.shopName, m.currency);
  const gift_card = {
    code: m.code,
    initial_value: Number(m.initialMinor),
    balance: Number(m.balanceMinor),
    currency: m.currency,
    expires_on: m.expiresOn ?? "",
  };
  return deliver(db, orgId, "gift_card_created", {
    shop,
    currency: m.currency,
    gift_card,
  }, at);
}

export async function renderDraftInvoiceNotification(
  db: Db,
  orgId: string,
  m: { shopName: string; number: number; displayName?: string | null; totalMinor: bigint; currency: string; invoiceUrl: string },
  at: Delivery = {},
): Promise<DeliveredRender> {
  const name = displayOrderName(m);
  const shop = await shopContext(db, orgId, m.shopName, m.currency);
  const invoiceUrl = httpLink(m.invoiceUrl);
  const draft_order = { name, invoice_url: invoiceUrl, total_price: Number(m.totalMinor) };
  return deliver(db, orgId, "draft_order_invoice", {
    shop,
    currency: m.currency,
    name,
    total_price: Number(m.totalMinor),
    draft_order,
    order: { name, order_number: m.number, total_price: Number(m.totalMinor), currency: m.currency },
  }, at);
}

export async function renderOrderCancelledNotification(
  db: Db,
  orgId: string,
  m: { shopName: string; number: number; displayName?: string | null; totalMinor: bigint; currency: string; cancelReason?: string | null },
  at: Delivery = {},
): Promise<DeliveredRender> {
  const name = displayOrderName(m);
  const shop = await shopContext(db, orgId, m.shopName, m.currency);
  const order = { name, order_number: m.number, total_price: Number(m.totalMinor), currency: m.currency, cancel_reason: m.cancelReason ?? "" };
  return deliver(db, orgId, "order_cancelled", {
    shop,
    order,
    currency: m.currency,
    name,
    order_number: m.number,
    total_price: order.total_price,
    cancel_reason: order.cancel_reason,
  }, at);
}

export async function renderReturnReceivedNotification(
  db: Db,
  orgId: string,
  m: { shopName: string; number: number; displayName?: string | null; returnName?: string | null },
  at: Delivery = {},
): Promise<DeliveredRender> {
  const name = displayOrderName(m);
  const shop = await shopContext(db, orgId, m.shopName);
  const returnObj = { name: m.returnName ?? "" };
  return deliver(db, orgId, "return_received", {
    shop,
    order: { name, order_number: m.number },
    name,
    order_number: m.number,
    return: returnObj,
  }, at);
}

export async function renderStaffNewOrderNotification(
  db: Db,
  orgId: string,
  m: { shopName: string; number: number; displayName?: string | null; customerEmail: string | null; totalMinor: bigint; currency: string },
  at: Delivery = {},
): Promise<DeliveredRender> {
  const name = displayOrderName(m);
  const shop = await shopContext(db, orgId, m.shopName, m.currency);
  const email = m.customerEmail ?? "none";
  const order = { name, order_number: m.number, email, total_price: Number(m.totalMinor), currency: m.currency };
  return deliver(db, orgId, "staff_new_order", {
    shop,
    order,
    currency: m.currency,
    name,
    order_number: m.number,
    email,
    total_price: order.total_price,
  }, at);
}

export async function renderAbandonedCheckoutNotification(
  db: Db,
  orgId: string,
  m: AbandonedMail,
  at: Delivery = {},
): Promise<DeliveredRender> {
  const shop = await shopContext(db, orgId, m.shopName || "our shop", m.currency);
  const line_items = m.lines.map((l) => ({
    title: l.title,
    variant_title: l.variantTitle,
    quantity: l.quantity,
    price: Number(l.unitMinor),
    final_line_price: Number(l.unitMinor * BigInt(l.quantity)),
    variant: { title: l.variantTitle },
  }));
  const checkout = {
    line_items,
    subtotal_price: Number(m.subtotalMinor),
    total_price: Number(m.subtotalMinor),
    abandoned_checkout_url: httpLink(m.resumeUrl),
    url: httpLink(m.resumeUrl),
  };
  return deliver(db, orgId, "abandoned_checkout", {
    shop,
    currency: m.currency,
    checkout,
    line_items,
    subtotal_price: checkout.subtotal_price,
  }, at);
}
