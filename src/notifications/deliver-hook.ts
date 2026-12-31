// Thin delivery bridge between src/email/deliver.ts and the merchant-editable notification template engine.
// Keeps edits to src/email/deliver.ts minimal (merge note with lane/dun) and builds Shopify-shaped Liquid contexts from real DB rows.
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { customers, orders, shops } from "../db/schema.ts";
import { addressLines, oneLine } from "../email/templates.ts";
import type { MailingAddress } from "../orders/address.ts";
import type { OrderMail, RefundMail, Rendered, ShippingMail } from "../email/templates.ts";
import type { AbandonedMail } from "../abandoned/template.ts";
import { displayOrderName } from "../orders/name.ts";
import { maxMinor, minorAsNumber, multiplyMinor, negateMinor } from "../money/money.ts";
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
export type Delivery = { canReply?: boolean; outboxId?: string; shopUrl?: string; publicUrl?: string; customer?: CustomerVars };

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
  // Documented top-level aliases (catalogue.ts SHOP_VARS, ORDER_CORE_VARS): every mail gets shop_name, and a mail about an order gets order_name.
  const order = context.order as Record<string, unknown> | undefined;
  const orderName = typeof context.name === "string" ? context.name : typeof order?.name === "string" ? order.name : undefined;
  const shopName = (context.shop as Record<string, unknown> | undefined)?.name;
  const aliases = { shop_name: typeof shopName === "string" ? shopName : "", ...(orderName !== undefined ? { order_name: orderName } : {}) };
  const res = await renderForShop(db, orgId, handle, { ...aliases, ...context, shop, ...(at.customer ? { customer: at.customer } : {}) }, { outboxId: at.outboxId, urls: { publicUrl: at.publicUrl, storefrontUrl: at.shopUrl } });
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
  m: { shopName: string; number: number; displayName?: string | null; customerEmail: string | null; totalMinor: bigint; currency: string; riskLevel?: string | null },
  at: Delivery = {},
): Promise<DeliveredRender> {
  const name = displayOrderName(m);
  const shop = await shopContext(db, orgId, m.shopName, m.currency);
  const email = m.customerEmail ?? "none";
  // An order not yet assessed has no risk level, so it has no high risk.
  const highRisk = m.riskLevel === "HIGH";
  const order = { name, order_number: m.number, email, total_price: Number(m.totalMinor), currency: m.currency, "has_high_risks?": highRisk };
  return deliver(db, orgId, "staff_new_order", {
    can_reply: Boolean(at.canReply), admin_url: adminLink(`/orders/${m.number}`),
    shop,
    order,
    currency: m.currency,
    name,
    order_number: m.number,
    email,
    total_price: order.total_price,
    "has_high_risks?": highRisk,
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

/** One item an order edit added or took off, as the `orders/edited` row carries it. */
export type EditedItem = { title: string; quantity: number };

export async function renderOrderEditedNotification(
  db: Db,
  orgId: string,
  m: {
    shopName: string; number: number; displayName?: string | null; currency: string;
    lines: { title: string; variantTitle: string; quantity: number; unitMinor: bigint }[];
    added: EditedItem[]; removed: EditedItem[]; differenceMinor: bigint; totalMinor: bigint; statusUrl?: string;
  },
  at: Delivery = {},
): Promise<DeliveredRender> {
  const name = displayOrderName(m);
  const shop = await shopContext(db, orgId, m.shopName, m.currency);
  const line_items = m.lines.map((l) => ({
    title: l.title,
    variant_title: l.variantTitle,
    quantity: l.quantity,
    price: minorAsNumber(l.unitMinor),
    original_line_price: minorAsNumber(multiplyMinor(l.unitMinor, BigInt(l.quantity))),
    variant: { title: l.variantTitle },
  }));
  const order_edit = {
    additions: m.added,
    removals: m.removed,
    price_difference: minorAsNumber(m.differenceMinor),
    price_difference_abs: minorAsNumber(maxMinor(m.differenceMinor, negateMinor(m.differenceMinor))),
  };
  const orderStatusUrl = httpLink(m.statusUrl);
  const order = { name, order_number: m.number, currency: m.currency, total_price: minorAsNumber(m.totalMinor), order_status_url: orderStatusUrl, line_items };
  return deliver(db, orgId, "order_edited", {
    shop,
    order,
    currency: m.currency,
    name,
    order_number: m.number,
    total_price: order.total_price,
    order_status_url: orderStatusUrl,
    line_items,
    order_edit,
  }, at);
}

export async function renderCustomerAccountInviteNotification(
  db: Db,
  orgId: string,
  m: { shopName: string; customMessage: string | null; subject: string | null; accountUrl?: string },
  at: Delivery = {},
): Promise<DeliveredRender> {
  const shop = await shopContext(db, orgId, m.shopName);
  const activation = httpLink(m.accountUrl);
  const customer = { ...(at.customer ?? customerVars("", "", "")), account_activation_url: activation, account_url: activation };
  const res = await deliver(db, orgId, "customer_account_invite", {
    shop,
    invite: { custom_message: m.customMessage ?? "", subject: m.subject ?? "" },
  }, { ...at, customer });
  // A subject typed for this one invitation (src/customer/invite.ts) is what the person sending it chose: it wins over the template's.
  const subject = m.subject ? oneLine(m.subject) : "";
  return res.disabled || !subject ? res : { ...res, subject };
}

export async function renderStaffOrderDisputeNotification(
  db: Db,
  orgId: string,
  m: { shopName: string; number: number; displayName?: string | null; disputeId: string; kind: string; amount: string; currency: string; reason: string; dueBy: string | null },
  at: Delivery = {},
): Promise<DeliveredRender> {
  const name = displayOrderName(m);
  const shop = await shopContext(db, orgId, m.shopName);
  const dispute = {
    id: m.disputeId,
    kind: m.kind === "inquiry" ? "inquiry" : "chargeback",
    amount: m.amount,
    currency: m.currency,
    reason: m.reason,
    evidence_due_by: m.dueBy ? m.dueBy.slice(0, 10) : "",
  };
  return deliver(db, orgId, "staff_order_dispute_update", {
    can_reply: Boolean(at.canReply), admin_url: m.disputeId ? adminLink(`/finance/disputes/${encodeURIComponent(m.disputeId)}`) : "",
    shop,
    order: { name, order_number: m.number },
    name,
    order_number: m.number,
    dispute,
  }, at);
}

export async function renderPaymentErrorNotification(
  db: Db,
  orgId: string,
  m: { shopName: string; email: string; checkoutUrl?: string },
  at: Delivery = {},
): Promise<DeliveredRender> {
  const shop = await shopContext(db, orgId, m.shopName);
  const url = httpLink(m.checkoutUrl);
  return deliver(db, orgId, "payment_error", {
    shop,
    checkout: { email: m.email, url },
  }, { ...at, customer: at.customer ?? customerVars("", "", m.email) });
}

/** The local pickup and local delivery notices sent from `fulfillments/update` (src/email/deliver.ts composeShipping). */
export type LocalFulfillmentHandle = "local_pickup_picked_up" | "local_delivery_out_for_delivery" | "local_delivery_delivered" | "local_delivery_missed";

export async function renderLocalFulfillmentNotification(
  db: Db,
  orgId: string,
  handle: LocalFulfillmentHandle,
  m: ShippingMail & { locationName?: string | null; locationInstructions?: string | null },
  at: Delivery = {},
): Promise<DeliveredRender> {
  const name = displayOrderName(m);
  const shop = await shopContext(db, orgId, m.shopName);
  const orderStatusUrl = httpLink(m.statusUrl ?? m.thanksUrl);
  const line_items = m.items.map((i) => ({ title: i.title, variant_title: i.variantTitle, quantity: i.quantity, variant: { title: i.variantTitle }, properties: properties(i.attributes) }));
  const fulfillment = { line_items, fulfillment_line_items: line_items.map((line_item) => ({ quantity: line_item.quantity, line_item })) };
  const location = { name: m.locationName ?? "", instructions: m.locationInstructions ?? "" };
  return deliver(db, orgId, handle, {
    shop,
    order: { name, order_number: m.number, order_status_url: orderStatusUrl, line_items },
    name,
    order_number: m.number,
    order_status_url: orderStatusUrl,
    fulfillment,
    fulfillments: [fulfillment],
    line_items,
    location,
  }, at);
}

type AccountMail = { shopName?: string; accountUrl?: string } & (
  | { handle: "customer_account_welcome" }
  | { handle: "store_credit_issued"; credit: { currency: string; amountMinor: bigint; balanceMinor: bigint; expiresAt?: string | null } }
);

export async function renderAccountNotification(db: Db, orgId: string, m: AccountMail, at: Delivery = {}): Promise<DeliveredRender> {
  const credit = m.handle === "store_credit_issued" ? m.credit : undefined;
  const shop = await shopContext(db, orgId, m.shopName ?? "", credit?.currency);
  const customer = { ...(at.customer ?? customerVars("", "", "")), account_url: httpLink(m.accountUrl) };
  return deliver(db, orgId, m.handle, {
    shop,
    currency: shop.currency,
    issued_store_credit: credit && {
      amount: minorAsNumber(credit.amountMinor),
      balance: minorAsNumber(credit.balanceMinor),
      expires_at: credit.expiresAt ?? "",
    },
  }, { ...at, customer });
}

function adminLink(path: string): string {
  const origin = process.env.ARCHWAY_ADMIN_ORIGIN;
  const parsed = origin && URL.parse(origin);
  return parsed && parsed.protocol === "https:" && parsed.origin === origin ? new URL(path, parsed).href : "";
}

type ReturnEventMail = {
  returnId?: string;
  handle: "return_request_confirmation" | "staff_new_return_request" | "return_approved" | "return_declined" | "exchange_created" | "return_label_created";
  shopName?: string; number: number; displayName?: string | null; returnName: string;
  lines: { title: string; quantity: number; reason?: string | null; customerNote?: string | null }[];
  addItems?: { title: string; quantity: number }[];
  declineReason?: string | null; declineNote?: string | null;
  labelUrl?: string | null; trackingNumber?: string | null; trackingCompany?: string | null; trackingUrl?: string | null;
};

export async function renderReturnEventNotification(db: Db, orgId: string, m: ReturnEventMail, at: Delivery = {}): Promise<DeliveredRender> {
  const shop = await shopContext(db, orgId, m.shopName ?? "");
  const name = displayOrderName(m);
  const staff = m.handle === "staff_new_return_request";
  const return_line_items = m.lines.map(({ title, quantity, reason, customerNote }) => ({
    title, quantity, reason: reason ?? "",
    ...(staff ? { customer_note: customerNote ?? "" } : {}),
  }));
  const items = { name: m.returnName, return_line_items };
  return deliver(db, orgId, m.handle, {
    shop,
    name,
    order: { name, order_number: m.number },
    ...(staff ? { can_reply: Boolean(at.canReply) } : {}),
    return: {
      ...items,
      ...(staff ? { review_url: m.returnId ? adminLink(`/returns/${encodeURIComponent(m.returnId)}`) : "" } : {}),
      decline_reason: m.declineReason ?? "", decline_note: m.declineNote ?? "",
    },
    exchange: { ...items, add_items: m.addItems?.map(({ title, quantity }) => ({ title, quantity })) ?? [] },
    return_label: { url: httpLink(m.labelUrl), tracking_url: httpLink(m.trackingUrl), tracking_number: m.trackingNumber ?? "", tracking_company: m.trackingCompany ?? "" },
  }, at);
}

type OrderPaymentMail = {
  shopName?: string; number: number; displayName?: string | null; currency: string; totalMinor: bigint; statusUrl?: string;
} & (
  | { handle: "order_invoice"; outstandingMinor: bigint; invoiceUrl: string }
  | { handle: "order_payment_receipt"; amountMinor: bigint; outstandingMinor?: bigint; gateway?: string; createdAt?: string }
  | { handle: "pending_payment_success" | "pending_payment_error" }
);

export async function renderOrderPaymentNotification(db: Db, orgId: string, m: OrderPaymentMail, at: Delivery = {}): Promise<DeliveredRender> {
  const shop = await shopContext(db, orgId, m.shopName ?? "", m.currency);
  const order = {
    name: displayOrderName(m), order_number: m.number, currency: m.currency,
    total_price: minorAsNumber(m.totalMinor), order_status_url: httpLink(m.statusUrl),
  };
  const context = { shop, order, ...order };
  if (m.handle === "order_invoice") {
    return deliver(db, orgId, m.handle, {
      ...context,
      outstanding_amount: minorAsNumber(m.outstandingMinor),
      invoice: { url: httpLink(m.invoiceUrl), due_date: "" },
    }, at);
  }
  if (m.handle === "order_payment_receipt") {
    return deliver(db, orgId, m.handle, {
      ...context,
      outstanding_amount: minorAsNumber(m.outstandingMinor ?? 0n),
      transaction: { amount: minorAsNumber(m.amountMinor), gateway_display_name: m.gateway ?? "", created_at: m.createdAt ?? "" },
    }, at);
  }
  return deliver(db, orgId, m.handle, context, at);
}

export async function renderBackInStockNotification(
  db: Db,
  orgId: string,
  m: { shopName?: string; productTitle: string; variantTitle: string | null; productUrl?: string },
  at: Delivery = {},
): Promise<DeliveredRender> {
  const shop = await shopContext(db, orgId, m.shopName ?? "");
  return deliver(db, orgId, "back_in_stock", {
    shop,
    product: { title: m.productTitle, url: httpLink(m.productUrl) },
    variant: { title: m.variantTitle && m.variantTitle !== "Default Title" ? m.variantTitle : "" },
  }, at);
}

export async function renderStaffLowStockNotification(
  db: Db,
  orgId: string,
  m: {
    shopName?: string; productTitle: string; variantTitle: string | null; sku: string | null;
    available: number; threshold: number; locationName: string;
  },
  at: Delivery = {},
): Promise<DeliveredRender> {
  const shop = await shopContext(db, orgId, m.shopName ?? "");
  return deliver(db, orgId, "staff_low_stock", {
    shop,
    inventory_level: {
      product_title: m.productTitle, variant_title: m.variantTitle ?? "", sku: m.sku ?? "",
      available: m.available, threshold: m.threshold, location_name: m.locationName,
    },
  }, at);
}

export async function renderStaffNewDraftOrderNotification(
  db: Db,
  orgId: string,
  m: {
    draftId?: string; shopName?: string; name: string; totalMinor: bigint; currency: string;
    lines: { title: string; variantTitle?: string | null; quantity: number }[];
  },
  at: Delivery = {},
): Promise<DeliveredRender> {
  const shop = await shopContext(db, orgId, m.shopName ?? "", m.currency);
  const line_items = m.lines.map((line) => ({ title: line.title, variant_title: line.variantTitle ?? "", quantity: line.quantity }));
  return deliver(db, orgId, "staff_new_draft_order", {
    can_reply: Boolean(at.canReply), admin_url: m.draftId ? adminLink(`/drafts/${encodeURIComponent(m.draftId)}`) : "",
    shop,
    name: m.name,
    currency: m.currency,
    draft_order: { name: m.name, total_price: minorAsNumber(m.totalMinor), line_items },
  }, at);
}

/** The handles whose mail a person or a customer action asks for one message at a time (src/email/topics.ts TRIGGERED_TOPICS). */
export type TriggeredHandle =
  | "order_link" | "payment_reminder" | "gift_card_receipt" | "contact_customer" | "customer_email_change_confirmation"
  | "customer_marketing_confirmation" | "customer_payment_method_update_request";

/**
 * One triggered notification through the shop's template: `values` are the template's own variables (src/notifications/catalogue.ts),
 * given here as plain JSON; links are checked to be http(s) so a stored value cannot become a script URL.
 */
export async function renderTriggeredNotification(
  db: Db,
  orgId: string,
  handle: TriggeredHandle,
  values: Record<string, unknown>,
  at: Delivery = {},
  opts: { shopName?: string; currency?: string } = {},
): Promise<DeliveredRender> {
  const shop = await shopContext(db, orgId, opts.shopName ?? "", opts.currency);
  return deliver(db, orgId, handle, { shop, currency: shop.currency, ...values }, at);
}

export { httpLink };
