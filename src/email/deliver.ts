// Sends the shop's emails from cm__outbox. Checkout writes an `orders/create` row when an order is created and the refund
// code writes a `refunds/create` row when a refund is recorded, each in the same transaction as the change itself. This
// file turns those rows into messages, so a slow or failing mail provider never holds up an order or a Stripe webhook.
//
// It is its own small deliverer, not a branch inside deliverOutbox (src/webhooks/outbox.ts). That one needs the storefront's
// URL and secret and throws without them; email has different settings, different failures and a different cadence, and
// neither should stop the other. It copies the claim pattern: one SELECT ... FOR UPDATE SKIP LOCKED picks a batch, the UPDATE of the same statement
// pushes next_attempt_at out by a lease, so two deliverers never hold the same row, and a deliverer that dies mid-send
// leaves a row that comes due again. The row's own `delivered_at` is the sent-marker.
//
// A third topic, `checkouts/abandoned`, is the reminder queued by src/abandoned/queue.ts for a cart left unpaid; its message is built in
// src/abandoned/compose.ts and goes through the same recipient allowlist as the rest.
//
// A confirmation waits for payment: while the order's financial_status is `pending` (an async payment method) its row is not
// claimed at all, so no attempt is counted and nothing is marked. It waits the same way while the order is held (hold_reason is
// set: the payment did not match what Archway asked for) until a person resolves the hold (src/orders/holds.ts); a cancelled order never waits, so the
// row of one that was refunded is claimed once and skipped. The webhook that settles the payment sends it through the
// inline path; a failed payment cancels the order and the row is then claimed and skipped.
//
// Decline notices get one claim, even if the worker crashes or the provider loses the acknowledgement.
// Missing this optional notice is preferable to risking a duplicate. Other mail retains its retries.
// For retryable mail, a send that reached the provider but whose acknowledgement was lost
// is retried after the lease. Resend dedupes that retry on the Idempotency-Key header (the row id, kept 24 hours). SMTP
// has no such header, so the retry carries the same Message-ID and may arrive twice. The window is the lease (60 s)
// plus a crash between the send and the one UPDATE that records it.
import { linePrice, shopperPrices } from "../orders/imported-refunds.ts";
import { waitUntil } from "@vercel/functions";
import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { Hono } from "hono";
import { withReadOnlyOrgTx } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { boundTo, orgInScope } from "../db/org-scope.ts";
import { dbNow } from "../db/clock.ts";
import { backInStockSubscriptions, customerPaymentMethods, orderEdits, products, variants, returns, reverseDeliveries, shippingLabels, carts, checkouts, redactedEmails, customerInvites, customers, draftOrders, fulfillmentLines, fulfillments, giftCards, locations, orderDiscounts, orderGiftCards, orderLines, orders, outbox, shops } from "../db/schema.ts";
import { hasBearer } from "../http/bearer.ts";
import { logger } from "../ops/log.ts";
import { isUuid } from "../admin-graphql/gids.ts";
import type { ReverseDeliveryPayload } from "../events/reverse-delivery.ts";
import { emailHash } from "../customer/privacy.ts";
import { currentTotal } from "../orders/edit.ts";
import { balanceAtTotal } from "../orders/edit-balance.ts";
import { toMinor } from "../money/money.ts";
import { lineInspections } from "../orders/state.ts";
import { outstandingPackages } from "../returns/packages.ts";
import { returnName, type returnPayload } from "../returns/store.ts";
import { orderStatusLink, sha256 } from "../customer/crypto.ts";
import { composeAbandoned } from "../abandoned/compose.ts";
import { backoffMs } from "../webhooks/outbox.ts";
import { drainCoalesced } from "../webhooks/coalesce.ts";
import { pickDue } from "../webhooks/claim.ts";
import { EmailNotConfigured, isPlainAddress, recipientAllowed, requireReady, shopContactAddress } from "./config.ts";
import type { EmailDeps } from "./config.ts";
import { openGiftCode } from "../giftcards/mail.ts";
import { maskAddress } from "./transport.ts";
import { renderNotice } from "./templates.ts";
import type { Rendered } from "./templates.ts";
import {
  renderAccountNotification,
  renderOrderPaymentNotification,
  renderReturnEventNotification,
  renderStaffLowStockNotification,
  renderBackInStockNotification,
  renderStaffNewDraftOrderNotification,
  renderCustomerAccountInviteNotification,
  renderDraftInvoiceNotification,
  renderGiftCardNotification,
  renderLocalFulfillmentNotification,
  renderOrderCancelledNotification,
  renderOrderConfirmationNotification,
  renderOrderEditedNotification,
  renderPaymentErrorNotification,
  renderPickupReadyNotification,
  renderRefundNotification,
  renderReturnReceivedNotification,
  renderShippingNotification,
  renderStaffNewOrderNotification,
  renderStaffOrderDisputeNotification,
} from "../notifications/deliver-hook.ts";
import { customerVars, httpLink, orderCustomer, renderTriggeredNotification } from "../notifications/deliver-hook.ts";
import { displayOrderName } from "../orders/name.ts";
import { minorAsNumber } from "../money/money.ts";
import { paymentLinkOf, reminderBalance } from "./notice-queue.ts";
import type { DeliveredRender, Delivery, LocalFulfillmentHandle } from "../notifications/deliver-hook.ts";
import { deliveryMethodOf } from "../fulfillment/orders.ts";
import { RETURN_LABEL_STATUSES } from "../fulfillment/labels.ts";
import { deliveryInstructions } from "../fulfillment/local-delivery.ts";

import { DISPATCHED_TOPICS, EMAIL_TOPICS, TRIGGERED_TOPICS } from "./topics.ts";
import { SUPPRESSION_EXEMPT_TOPICS, suppressionOf } from "./suppressions.ts";
import { backInStockDeliveryMode } from "../shop/settings.ts";
export { DISPATCHED_TOPICS, EMAIL_TOPICS, TRIGGERED_TOPICS } from "./topics.ts";
type Topic = (typeof DISPATCHED_TOPICS)[number];

const LEASE_MS = 60_000;
/** A row that failed this many times is left for a person (see last_error). About half a day of backoff. db/0867's claim indexes spell it too. */
export const MAX_ATTEMPTS = 12;
/** Most rows one claim takes. */
const BATCH = 25;
/**
 * What makes a row claimable at all, as literal SQL: the predicate of db/0930's cm__outbox_email_claim_ix and cm__outbox_email_org_claim_ix.
 * A bound parameter here (attempts < $1) would keep a generic plan from proving it, and the claim would fall back to scanning every pending row.
 */
export const CLAIM_PREDICATE = sql.raw(`delivered_at is null and attempts < ${MAX_ATTEMPTS} and topic in (${EMAIL_TOPICS.map((t) => `'${t}'`).join(", ")})`
  + ` and coalesce(payload ->> 'imported', '') <> 'true'`
  + ` and (topic <> 'orders/paid' or payload ->> 'separate_payment' = 'true' or payload ->> 'async_payment' = 'true')`);
/**
 * Older rows are not sent: a first deploy must not mail a backlog of old orders, nor a month-old confirmation arrive after an
 * outage. A confirmation that waited for payment counts from the order's last update (the moment it was paid), not from creation.
 */
export const MAX_AGE_MS = 7 * 24 * 3_600_000;

export type EmailDeliverOptions = { now?: Date; limit?: number; inline?: boolean };
export type EmailDeliverResult = { claimed: number; sent: number; skipped: number; failed: number };

type Claimed = { org_id: string; id: string; topic: Topic; email_recipient: string | null; email_envelope: string | null; payload: Record<string, unknown>; attempts: number };

/** A row that should never be sent, with the reason. Marked done so it is not retried. */
class Skip extends Error {}

function finish(to: string, rendered: DeliveredRender): { to: string } & Rendered {
  if (rendered.disabled) throw new Skip("notification disabled");
  return { to, subject: rendered.subject, html: rendered.html, text: rendered.text };
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const big = (value: unknown): bigint => {
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  throw new Error("outbox payload has a bad amount or ID");
};

/**
 * A shipping mail: `fulfillments/create` is the confirmation, `fulfillments/update` the news that tracking changed. Both are sent only when the
 * person who wrote the fulfilment asked the customer to be told, and only for a fulfilment that is still shipping.
 *
 * Pickup and local delivery orders (the order's delivery method, src/fulfillment/orders.ts deliveryMethodOf) get their own notices from the same
 * status changes: a pickup order that becomes `delivered` was picked up; a local delivery that becomes `out_for_delivery` or `delivered` gets the
 * local delivery wording, and one that becomes `attempted_delivery` or `failure` was missed.
 */
async function composeShipping(db: Db, deps: EmailDeps, row: Claimed): Promise<{ to: string } & Rendered> {
  const id = text(row.payload.fulfillmentId);
  const [f] = await db.select().from(fulfillments).where(and(eq(fulfillments.orgId, row.org_id), eq(fulfillments.id, id)));
  if (!f) throw new Error("fulfillment for this outbox row does not exist");
  if (!row.payload.notify_customer) throw new Skip("the customer was not to be told");
  const [order] = await db.select().from(orders).where(and(eq(orders.orgId, row.org_id), eq(orders.id, f.orderId)));
  const method = deliveryMethodOf(order);
  const ready = row.payload.pickupReady === true;
  // A shipment that is out for delivery, or delivered (src/fulfillment/events.ts): one mail, when the status changed to it. A person's own status change says so
  // by `statusChanged` and the shipment status; a carrier's event by `shipmentEmail`. Either way the mail is the notification template of that status.
  const arrival = row.payload.shipmentEmail === "out_for_delivery" || row.payload.shipmentEmail === "delivered" ? row.payload.shipmentEmail : null;
  if (arrival && f.shipmentStatus !== arrival) throw new Skip(`the shipment is no longer ${arrival.replaceAll("_", " ")}`);
  const deliveryStatus = arrival ?? (row.topic === "fulfillments/update" && row.payload.statusChanged === true
    && (row.payload.shipment_status === "out_for_delivery" || row.payload.shipment_status === "delivered")
    ? (row.payload.shipment_status as "out_for_delivery" | "delivered")
    : null);
  // A missed local delivery: the status a carrier's event moved to (`shipmentStatusChanged`) or a person set (`statusChanged`), for a local delivery only.
  const changedTo = row.topic !== "fulfillments/update" ? null
    : typeof row.payload.shipmentStatusChanged === "string" ? row.payload.shipmentStatusChanged
    : row.payload.statusChanged === true ? row.payload.shipment_status : null;
  const missed = method === "LOCAL" && !deliveryStatus && (changedTo === "attempted_delivery" || changedTo === "failure") ? changedTo : null;
  if (missed && f.shipmentStatus !== missed) throw new Skip(`the delivery is no longer ${missed.replaceAll("_", " ")}`);
  if (row.topic === "fulfillments/update" && !ready && !row.payload.trackingChanged && !deliveryStatus && !missed) throw new Skip("the tracking did not change");
  if (f.status === "cancelled" || f.status === "failure") throw new Skip(`the fulfillment is ${f.status}`);
  // Tracking taken off (a voided label's, which clears number and URL: src/fulfillment/labels.ts) is no news to mail; the replacement's will be.
  // A tracking update that gives only a URL is news, and is mailed.
  if (row.topic === "fulfillments/update" && !ready && !deliveryStatus && !missed && !f.trackingNumber && !f.trackingUrl) throw new Skip("the fulfillment has no tracking to tell");
  const [shop] = await db.select({ name: shops.name }).from(shops).where(eq(shops.orgId, row.org_id));
  const at: Delivery = { outboxId: row.id, shopUrl: deps.storefrontUrl, publicUrl: deps.publicUrl, customer: await orderCustomer(db, row.org_id, order) };
  const locationName = async () => {
    const [location] = f.locationId ? await db.select({ name: locations.name }).from(locations)
      .where(and(eq(locations.orgId, row.org_id), eq(locations.id, f.locationId))) : [];
    return location?.name;
  };
  if (ready) {
    if (f.shipmentStatus !== "ready_for_pickup") throw new Skip("the fulfillment is no longer ready for pickup");
    if (!order.email) throw new Skip("the order has no email address");
    return finish(order.email, await renderPickupReadyNotification(db, row.org_id, {
      shopName: shop?.name ?? "", number: order.number, displayName: order.displayName, locationName: await locationName(), statusUrl: orderLinks(deps, order).statusUrl,
    }, at));
  }
  const items = await db.select({ title: orderLines.productTitle, variantTitle: orderLines.variantTitle, quantity: fulfillmentLines.quantity, attributes: orderLines.attributes }).from(fulfillmentLines)
    .innerJoin(orderLines, and(eq(orderLines.orgId, fulfillmentLines.orgId), eq(orderLines.id, fulfillmentLines.orderLineId)))
    .where(and(eq(fulfillmentLines.orgId, row.org_id), eq(fulfillmentLines.fulfillmentId, f.id))).orderBy(orderLines.productTitle, orderLines.id);
  const mail = {
    shopName: shop?.name ?? "", number: order.number, displayName: order.displayName, items, trackingCompany: f.trackingCompany, trackingNumber: f.trackingNumber, trackingUrl: f.trackingUrl,
    ...orderLinks(deps, order),
  };
  if (!order.email) throw new Skip("the order has no email address");
  const local: LocalFulfillmentHandle | null = missed ? "local_delivery_missed"
    : method === "PICK_UP" && deliveryStatus === "delivered" ? "local_pickup_picked_up"
    : method === "LOCAL" && deliveryStatus === "delivered" ? "local_delivery_delivered"
    : method === "LOCAL" && deliveryStatus === "out_for_delivery" ? "local_delivery_out_for_delivery"
    : null;
  if (local) {
    return finish(order.email, await renderLocalFulfillmentNotification(db, row.org_id, local, {
      ...mail, locationName: await locationName(), locationInstructions: method === "LOCAL" && f.locationId ? await deliveryInstructions(db, row.org_id, f.locationId) : null,
    }, at));
  }
  const handle = row.topic === "fulfillments/create" ? "shipping_confirmation" : (deliveryStatus ?? "shipping_update");
  return finish(order.email, await renderShippingNotification(db, row.org_id, handle, mail, at));
}

function orderLinks(deps: EmailDeps, order: typeof orders.$inferSelect) {
  const thanksUrl = order.checkoutId && order.stripeCheckoutSessionId ? `${deps.publicUrl}/orders/thanks?session_id=${encodeURIComponent(order.stripeCheckoutSessionId)}` : undefined;
  const statusUrl = deps.statusLinkSecret ? orderStatusLink(deps.publicUrl, deps.statusLinkSecret, order) : undefined;
  return { thanksUrl, statusUrl };
}

async function loadOrder(db: Db, orgId: string, legacyId: bigint) {
  const [row] = await db.select({ order: orders, shopName: shops.name }).from(orders)
    .leftJoin(shops, eq(shops.orgId, orders.orgId))
    .where(and(eq(orders.orgId, orgId), eq(orders.legacyId, legacyId)));
  if (!row) throw new Error("order for this outbox row does not exist");
  return { order: row.order, shopName: row.shopName ?? "" };
}

/**
 * The order-edit notice: what the edit added and took off (from the row), the price change, the order's lines and its total as the edit left it,
 * through the shop's `order_edited` template. One row, one mail (the row's delivered_at).
 */
async function composeEdited(db: Db, deps: EmailDeps, row: Claimed): Promise<{ to: string } & Rendered> {
  const edit = (row.payload.order_edit ?? {}) as { notify_customer?: unknown; order_id?: unknown; price_difference_minor?: unknown; total_minor?: unknown; line_items?: { additions?: unknown; removals?: unknown } };
  if (edit.notify_customer !== true) throw new Skip("the customer was not to be told");
  const { order, shopName } = await loadOrder(db, row.org_id, big(String(edit.order_id)));
  if (order.status === "cancelled") throw new Skip("order was cancelled");
  if (!order.email) throw new Skip("the order has no email address");
  const pieces = (value: unknown, sign: 1 | -1) => (Array.isArray(value) ? value : []).map((l: { title?: unknown; delta?: unknown }) => ({ title: text(l.title), quantity: sign * Number(l.delta) }));
  const lines = await db.select().from(orderLines).where(and(eq(orderLines.orgId, row.org_id), eq(orderLines.orderId, order.id)))
    .orderBy(orderLines.productTitle, orderLines.variantTitle, orderLines.id);
  const { statusUrl } = orderLinks(deps, order);
  return finish(order.email, await renderOrderEditedNotification(db, row.org_id, {
    shopName, number: order.number, displayName: order.displayName, currency: order.currency,
    lines: lines.filter((l) => l.quantity > 0).map((l) => ({ title: l.productTitle, variantTitle: l.variantTitle, quantity: l.quantity, unitMinor: linePrice(order, l).unitMinor })),
    added: pieces(edit.line_items?.additions, 1), removed: pieces(edit.line_items?.removals, -1),
    differenceMinor: big(edit.price_difference_minor), totalMinor: big(edit.total_minor),
    statusUrl: statusUrl ?? (order.stripeCheckoutSessionId ? `${deps.publicUrl}/orders/thanks?session_id=${encodeURIComponent(order.stripeCheckoutSessionId)}` : undefined),
  }, { outboxId: row.id, shopUrl: deps.storefrontUrl, publicUrl: deps.publicUrl, customer: await orderCustomer(db, row.org_id, order) }));
}

type Message = { to: string; staff?: boolean } & Rendered;

async function composeStaff(db: Db, orgId: string, rendered: DeliveredRender): Promise<Message[]> {
  if (rendered.disabled) return [];
  const [shop] = await db.select({ addresses: shops.staffNotificationAddresses }).from(shops).where(eq(shops.orgId, orgId));
  const addresses = new Set(shop?.addresses.map(address => address.trim().toLowerCase()));
  return [...addresses].map(to => ({ ...finish(to, rendered), staff: true }));
}

// Approval and label events are immutable. A delayed notice can only ask the
// customer to send goods the shop is still expecting.
async function expectedItems(db: Db, orgId: string, orderId: string, returnId: string) {
  const lines = await lineInspections(db, orgId, orderId);
  const expected = new Map<string, number>();
  for (const line of lines) {
    if (line.returnId !== returnId) continue;
    const quantity = line.expected - Math.max(line.received, line.quantity);
    if (quantity > 0) expected.set(line.id, quantity);
  }
  if (!expected.size) throw new Skip("No outstanding return items");
  return expected;
}

async function composeReturn(db: Db, row: Claimed, at: Delivery): Promise<Message[]> {
  const orgId = row.org_id;
  const event = row.payload as ReturnType<typeof returnPayload>;
  const { order, shopName } = await loadOrder(db, orgId, big(event.order_id));
  const [current] = await db.select({ id: returns.id, status: returns.status }).from(returns).where(and(
    eq(returns.orgId, orgId), eq(returns.orderId, order.id), eq(returns.legacyId, big(event.id)),
  ));
  if (!current || current.status === "canceled") throw new Skip("Return unavailable");
  const shipping = row.topic === "returns/approve" && !event.exchange_line_items?.length;
  if (shipping && current.status !== "open") throw new Skip("Return no longer open");
  const expected = shipping ? await expectedItems(db, orgId, order.id, current.id) : null;
  const titles = await db.select({ id: orderLines.id, title: orderLines.productTitle }).from(orderLines)
    .where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id)));
  const byId = new Map(titles.map(item => [item.id, item.title]));
  const addItems = event.exchange_line_items ?? [];
  const facts = {
    shopName, number: order.number, displayName: order.displayName, returnName: event.name,
    lines: (event.return_line_items ?? []).flatMap(item => {
      const quantity = expected ? Math.min(item.quantity, expected.get(item.id) ?? 0) : item.quantity;
      return quantity ? [{ title: byId.get(item.line_item_id) ?? "", quantity, reason: item.return_reason, customerNote: item.customer_note }] : [];
    }),
    addItems, declineReason: event.decline?.reason, declineNote: event.decline?.note,
  };
  const context = { ...at, customer: await orderCustomer(db, orgId, order) };
  const messages = row.topic === "returns/request"
    ? await composeStaff(db, orgId, await renderReturnEventNotification(db, orgId, { ...facts, returnId: current.id, handle: "staff_new_return_request" }, context))
    : [];
  if (order.email) {
    const handle = row.topic === "returns/request" ? "return_request_confirmation"
      : row.topic === "returns/decline" ? "return_declined" : addItems.length ? "exchange_created" : "return_approved";
    const rendered = await renderReturnEventNotification(db, orgId, { ...facts, handle }, context);
    if (!rendered.disabled) messages.unshift(finish(order.email, rendered));
  }
  return messages;
}

async function composeMessages(db: Db, deps: EmailDeps, row: Claimed, now: Date): Promise<Message[]> {
  if ((TRIGGERED_TOPICS as readonly string[]).includes(row.topic)) return [await composeTriggered(db, deps, row, now)];
  const { org_id: orgId, payload } = row;
  const at: Delivery = { outboxId: row.id, shopUrl: deps.storefrontUrl, publicUrl: deps.publicUrl, canReply: Boolean(shopContactAddress(deps)) };
  switch (row.topic) {
    case "returns/request":
    case "returns/approve":
    case "returns/decline":
      return composeReturn(db, row, at);
    case "reverse_deliveries/attach_deliverable": {
      const event = payload as ReverseDeliveryPayload;
      if (!event.notify_customer) throw new Skip("delivery instructions disabled");
      // Don't send a superseded label after a later correction, even on retry.
      const [record] = await db.select({ order: orders, number: returns.number }).from(reverseDeliveries)
        .innerJoin(returns, and(eq(returns.orgId, reverseDeliveries.orgId), eq(returns.id, reverseDeliveries.returnId)))
        .innerJoin(orders, and(eq(orders.orgId, returns.orgId), eq(orders.id, returns.orderId)))
        .where(and(eq(reverseDeliveries.orgId, orgId), eq(reverseDeliveries.id, event.delivery_id),
          eq(reverseDeliveries.version, event.delivery_version), eq(returns.id, event.return_id), eq(returns.status, "open"),
          eq(orders.id, event.order_id)));
      if (!record?.order.email || record.order.cancelledAt) throw new Skip("delivery or recipient unavailable");
      const contents = await outstandingPackages(db, orgId, record.order.id, event.delivery_id);
      const lines = contents.filter(item => item.shippable > 0).map(item => ({ title: item.title, quantity: item.shippable }));
      if (!lines.length) throw new Skip("shipment already received or inspected");
      const { label, tracking } = event.shipping_deliverable;
      return [finish(record.order.email, await renderReturnEventNotification(db, orgId, {
        handle: "return_label_created", number: record.order.number, displayName: record.order.displayName,
        returnName: returnName(record.order, record), lines, labelUrl: label?.public_file_url,
        trackingNumber: tracking?.tracking_number, trackingCompany: tracking?.carrier_name, trackingUrl: tracking?.tracking_url,
      }, { ...at, customer: await orderCustomer(db, orgId, record.order) }))];
    }
    case "shipping_labels/return_purchased": {
      const [record] = await db.select({ label: shippingLabels, order: orders, number: returns.number }).from(shippingLabels)
        .innerJoin(orders, and(eq(orders.orgId, shippingLabels.orgId), eq(orders.id, shippingLabels.orderId)))
        .innerJoin(returns, and(eq(returns.orgId, shippingLabels.orgId), eq(returns.id, shippingLabels.returnId), eq(returns.orderId, orders.id)))
        .where(and(eq(shippingLabels.orgId, orgId), eq(shippingLabels.id, text(payload.id)),
          eq(shippingLabels.direction, "return"), eq(shippingLabels.status, "purchased"), inArray(returns.status, RETURN_LABEL_STATUSES)));
      if (!record?.order.email || !record.label.labelUrl || !record.label.returnId || record.order.cancelledAt) throw new Skip("return label or recipient unavailable");
      await expectedItems(db, orgId, record.order.id, record.label.returnId);
      const { label, order } = record;
      return [finish(record.order.email, await renderReturnEventNotification(db, orgId, {
        handle: "return_label_created", number: order.number, displayName: order.displayName,
        returnName: returnName(order, record), lines: [], labelUrl: label.labelUrl,
        trackingNumber: label.trackingNumber, trackingCompany: label.trackingCompany,
      }, { ...at, customer: await orderCustomer(db, orgId, order) }))];
    }
    case "customers/enable":
    case "store_credit/credit": {
      const welcome = row.topic === "customers/enable";
      const [customer] = await db.select().from(customers)
        .where(and(eq(customers.orgId, orgId), eq(customers.legacyId, big(welcome ? payload.id : payload.customer_id))));
      if (!customer?.email || customer.redactedAt) throw new Skip("customer unavailable");
      const accountUrl = deps.storefrontUrl ? `${deps.storefrontUrl}/account` : undefined;
      const currency = text(payload.currency);
      return [finish(customer.email, await renderAccountNotification(db, orgId, welcome
        ? { handle: "customer_account_welcome", accountUrl }
        : { handle: "store_credit_issued", accountUrl, credit: {
          currency, amountMinor: toMinor(text(payload.amount), currency), balanceMinor: toMinor(text(payload.balance), currency),
          expiresAt: text(payload.expires_at),
        } }, { ...at, customer: customerVars(customer.firstName, customer.lastName, customer.email) }))];
    }
    case "draft_orders/create": {
      const [draft] = await db.select().from(draftOrders).where(and(eq(draftOrders.orgId, orgId), eq(draftOrders.legacyId, big(payload.id))));
      if (!draft) throw new Skip("draft unavailable");
      return composeStaff(db, orgId, await renderStaffNewDraftOrderNotification(db, orgId, {
        draftId: draft.id, name: `#D${draft.number}`, currency: draft.currency, totalMinor: draft.totalMinor, lines: draft.lines,
      }, { ...at, customer: customerVars("", "", draft.email) }));
    }
    case "back_in_stock/notify": {
      if (await backInStockDeliveryMode(db, orgId) === "external") throw new Skip("delegated to external provider");
      const [sub] = await db.select({ email: backInStockSubscriptions.email, normalized: backInStockSubscriptions.emailNormalized, productTitle: products.title, variantTitle: variants.title, handle: products.handle })
        .from(backInStockSubscriptions)
        .innerJoin(variants, and(eq(variants.orgId, backInStockSubscriptions.orgId), eq(variants.id, backInStockSubscriptions.variantId)))
        .innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
        .where(and(eq(backInStockSubscriptions.orgId, orgId), eq(backInStockSubscriptions.id, text(payload.subscription_id))));
      if (!sub) throw new Skip("subscription unavailable");
      const [erased] = await db.select({ at: redactedEmails.redactedAt }).from(redactedEmails).where(and(eq(redactedEmails.orgId, orgId), eq(redactedEmails.emailSha256, emailHash(sub.normalized))));
      if (erased) throw new Skip("address erased");
      const productUrl = deps.storefrontUrl ? `${deps.storefrontUrl.replace(/\/+$/, "")}/products/${encodeURIComponent(sub.handle)}` : undefined;
      return [finish(sub.email, await renderBackInStockNotification(db, orgId, { productTitle: sub.productTitle, variantTitle: sub.variantTitle, productUrl }, { ...at, customer: customerVars("", "", sub.email) }))];
    }
    case "inventory_levels/low_stock": {
      const [item] = await db.select({ productTitle: products.title, variantTitle: variants.title, sku: variants.sku, locationName: locations.name })
        .from(variants).innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
        .innerJoin(locations, and(eq(locations.orgId, variants.orgId), eq(locations.id, text(payload.location_id))))
        .where(and(eq(variants.orgId, orgId), eq(variants.id, text(payload.inventory_item_id))));
      if (!item) throw new Skip("inventory item unavailable");
      return composeStaff(db, orgId, await renderStaffLowStockNotification(db, orgId, {
        ...item, available: Number(payload.available), threshold: Number(payload.threshold),
      }, at));
    }
    default:
      return [await compose(db, deps, row)];
  }
}

/**
 * The seven notifications a person or a customer action asked for (src/email/triggers.ts). Each reads the order, customer or gift card as it is stored
 * now, so a row that waited shows current facts, and skips what is no longer true (a paid order's reminder, an erased customer, a withdrawn opt-in).
 */
async function composeTriggered(db: Db, deps: EmailDeps, row: Claimed, now: Date): Promise<{ to: string } & Rendered> {
  const { org_id: orgId, payload } = row;
  const at: Delivery = { outboxId: row.id, shopUrl: deps.storefrontUrl, publicUrl: deps.publicUrl };
  const accountUrl = deps.storefrontUrl ? `${deps.storefrontUrl}/account` : "";
  const customerByLegacy = async () => {
    const [customer] = await db.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.legacyId, big(payload.id))));
    if (!customer || customer.redactedAt) throw new Skip("customer unavailable");
    return { customer, vars: customerVars(customer.firstName, customer.lastName, customer.email) };
  };
  const [shop] = await db.select({ name: shops.name }).from(shops).where(eq(shops.orgId, orgId));
  const opts = { shopName: shop?.name ?? "" };
  switch (row.topic) {
    case "orders/link_sent":
    case "orders/payment_reminder": {
      const { order } = await loadOrder(db, orgId, big(payload.id));
      if (!order.email) throw new Skip("the order has no email address");
      const { statusUrl } = orderLinks(deps, order);
      const customer = await orderCustomer(db, orgId, order);
      const name = displayOrderName(order);
      if (row.topic === "orders/link_sent") {
        if (!statusUrl) throw new Skip("no status link is available (the customer secret is unset)");
        return finish(order.email, await renderTriggeredNotification(db, orgId, "order_link", { name, order_status_url: statusUrl }, { ...at, customer }, { ...opts, currency: order.currency }));
      }
      const scheduleId = payload.payment_schedule_id === undefined ? undefined : text(payload.payment_schedule_id);
      const balance = await reminderBalance(db, order, scheduleId, now);
      if (!balance) throw new Skip("the order has no payment outstanding");
      const link = scheduleId && !order.manualPaymentTerms ? balance.paymentUrl : await paymentLinkOf(db, orgId, order.id);
      const url = httpLink(link) || statusUrl || "";
      return finish(order.email, await renderTriggeredNotification(db, orgId, "payment_reminder", {
        name, order: { name, order_number: order.number, currency: order.currency },
        outstanding_amount: minorAsNumber(balance.amount),
        invoice: { url, due_date: balance.dueAt?.slice(0, 10) ?? "", overdue: !!balance.dueAt && Date.parse(balance.dueAt) < now.getTime() },
      }, { ...at, customer }, { ...opts, currency: order.currency }));
    }
    case "gift_cards/receipt": {
      const [card] = await db.select().from(giftCards).where(and(eq(giftCards.orgId, orgId), eq(giftCards.legacyId, big(payload.id))));
      if (!card || card.status !== "active") throw new Skip("the gift card is unavailable");
      const people = await db.select().from(customers).where(and(eq(customers.orgId, orgId), inArray(customers.id, [text(payload.buyer_id), text(payload.recipient_id)])));
      const buyer = people.find((c) => c.id === text(payload.buyer_id)), recipient = people.find((c) => c.id === text(payload.recipient_id));
      if (!buyer || buyer.redactedAt) throw new Skip("the buyer is unavailable");
      return finish(buyer.email, await renderTriggeredNotification(db, orgId, "gift_card_receipt", {
        name: "", gift_card: {
          initial_value: minorAsNumber(card.initialMinor), last_characters: card.lastCharacters ?? "", send_on: "",
          recipient: { name: recipient && !recipient.redactedAt ? [recipient.firstName, recipient.lastName].filter(Boolean).join(" ") : "", email: recipient && !recipient.redactedAt ? recipient.email : "" },
        },
      }, { ...at, customer: customerVars(buyer.firstName, buyer.lastName, buyer.email) }, { ...opts, currency: card.currency }));
    }
    case "customers/contacted": {
      const { customer, vars } = await customerByLegacy();
      return finish(customer.email, await renderTriggeredNotification(db, orgId, "contact_customer", {
        message: { subject: text(payload.subject), body: text(payload.message), sender_name: text(payload.sender_name) },
      }, { ...at, customer: vars }, opts));
    }
    case "customers/email_changed": {
      const { customer, vars } = await customerByLegacy();
      return finish(customer.email, await renderTriggeredNotification(db, orgId, "customer_email_change_confirmation", {
        email_change: { new_email: customer.email, confirmation_url: httpLink(accountUrl) },
      }, { ...at, customer: vars }, opts));
    }
    case "customers/marketing_confirmed": {
      const { customer, vars } = await customerByLegacy();
      if (!customer.acceptsMarketing) throw new Skip("the customer is no longer subscribed");
      return finish(customer.email, await renderTriggeredNotification(db, orgId, "customer_marketing_confirmation", {
        marketing_confirmation: { url: httpLink(accountUrl) },
      }, { ...at, customer: vars }, opts));
    }
    default: {
      const { customer, vars } = await customerByLegacy();
      const [method] = await db.select().from(customerPaymentMethods).where(and(eq(customerPaymentMethods.orgId, orgId),
        eq(customerPaymentMethods.id, text(payload.payment_method_id)), eq(customerPaymentMethods.customerId, customer.id), isNull(customerPaymentMethods.revokedAt)));
      if (!method) throw new Skip("the saved payment method is gone");
      return finish(customer.email, await renderTriggeredNotification(db, orgId, "customer_payment_method_update_request", {
        payment_method: { brand: method.brand, last_digits: method.last4, expiry: `${String(method.expMonth).padStart(2, "0")}/${method.expYear}`, url: httpLink(accountUrl) },
      }, { ...at, customer: vars }, opts));
    }
  }
}

/** The message for one claimed row, from the order as it is stored. */
async function compose(db: Db, deps: EmailDeps, row: Claimed): Promise<{ to: string } & Rendered> {
  if (row.topic === "fulfillments/create" || row.topic === "fulfillments/update") return composeShipping(db, deps, row);
  const at: Delivery = { outboxId: row.id, shopUrl: deps.storefrontUrl, publicUrl: deps.publicUrl, canReply: Boolean(shopContactAddress(deps)) };
  if (row.topic === "checkouts/payment_failed") {
    const checkoutId = text(row.payload.checkoutId).toLowerCase();
    if (!isUuid(checkoutId)) throw new Skip("invalid checkout ID");
    // Keep PostgreSQL microseconds for the election bound. A JS Date truncates to milliseconds.
    const [record] = await db.select({ email: carts.buyerEmail, shop: shops.name, createdAt: sql<string>`${checkouts.createdAt}::text` }).from(checkouts)
      .innerJoin(carts, and(eq(carts.orgId, checkouts.orgId), eq(carts.id, checkouts.cartId)))
      .innerJoin(shops, eq(shops.orgId, checkouts.orgId))
      .where(and(eq(checkouts.orgId, row.org_id), eq(checkouts.id, checkoutId),
        eq(checkouts.status, "open"), eq(carts.status, "checking_out"),
        sql`${checkouts.expiresAt} > ${dbNow()} and ${checkouts.closeRequestedAt} is null and ${carts.emailWrittenAt} <= ${checkouts.createdAt}`));
    if (!record?.email) throw new Skip("no current checkout with a buyer email");
    // Separate events may be claimed together or by different workers. Elect the same first row even
    // while it is leased or backing off. An already sent notice always wins, including before rollout.
    const [notice] = await db.select({ id: outbox.id }).from(outbox)
      .where(and(eq(outbox.orgId, row.org_id), eq(outbox.topic, row.topic),
        sql`${outbox.createdAt} >= ${record.createdAt}::timestamptz`, sql`lower(${outbox.payload} ->> 'checkoutId') = ${checkoutId}`))
      .orderBy(sql`(${outbox.deliveredAt} is not null and ${outbox.lastError} is null) desc`, outbox.createdAt, outbox.id).limit(1);
    if (notice?.id !== row.id) throw new Skip("another decline owns the checkout notice");
    const [erased] = await db.select({ hash: redactedEmails.emailSha256 }).from(redactedEmails)
      .where(and(eq(redactedEmails.orgId, row.org_id), eq(redactedEmails.emailSha256, emailHash(record.email))));
    if (erased) throw new Skip("the buyer's email was erased");
    return finish(record.email, await renderPaymentErrorNotification(db, row.org_id, { shopName: record.shop, email: record.email }, at));
  }
  // An abandoned-checkout reminder is about a cart, not an order (src/abandoned/): it checks again, now, that the shopper has not paid.
  if (row.topic === "checkouts/abandoned") {
    const composed = await composeAbandoned(db, deps, row.org_id, row.payload, row.id);
    if ("skip" in composed) throw new Skip(composed.skip);
    return composed;
  }
  // A dispute is news for the shop's staff, at the shop's own address.
  if (row.topic === "disputes/create") {
    const to = shopContactAddress(deps);
    if (!to) throw new Skip("the shop has no address to be told at (EMAIL_FROM is unset or a no-reply address)");
    const { order, shopName } = await loadOrder(db, row.org_id, big(String(row.payload.order_id)));
    return finish(to, await renderStaffOrderDisputeNotification(db, row.org_id, {
      shopName, number: order.number, displayName: order.displayName, disputeId: String(row.payload.id ?? ""), kind: text(row.payload.type), amount: text(row.payload.amount),
      currency: text(row.payload.currency), reason: text(row.payload.reason), dueBy: text(row.payload.evidence_due_by) || null,
    }, at));
  }
  if (row.topic === "customer_invites/create") {
    const [record] = await db.select({ invite: customerInvites, customer: customers, shopName: shops.name }).from(customerInvites)
      .innerJoin(customers, and(eq(customers.orgId, customerInvites.orgId), eq(customers.id, customerInvites.customerId)))
      .innerJoin(shops, eq(shops.orgId, customerInvites.orgId))
      .where(and(eq(customerInvites.orgId, row.org_id), eq(customerInvites.id, text(row.payload.invite_id))));
    if (!record || record.customer.redactedAt) throw new Skip("the customer or the invitation is gone");
    if (record.customer.emailVerifiedAt) throw new Skip("the customer's account is already enabled");
    return finish(record.customer.email, await renderCustomerAccountInviteNotification(db, row.org_id, {
      shopName: record.shopName, customMessage: record.invite.customMessage, subject: record.invite.subject,
      accountUrl: deps.storefrontUrl ? `${deps.storefrontUrl}/account` : undefined,
    }, { ...at, customer: customerVars(record.customer.firstName, record.customer.lastName, record.customer.email) }));
  }
  if (row.topic === "gift_cards/create") {
    if (!row.email_recipient || !row.email_envelope) throw new Skip("no gift card recipient");
    const [record] = await db.select({to: customers.email, first: customers.firstName, last: customers.lastName, redactedAt: customers.redactedAt, shopName: shops.name, card: giftCards})
      .from(giftCards).innerJoin(shops, eq(shops.orgId, giftCards.orgId))
      .innerJoin(customers, and(eq(customers.orgId, giftCards.orgId), eq(customers.id, row.email_recipient)))
      .where(and(eq(giftCards.orgId, row.org_id), eq(giftCards.legacyId, big(row.payload.id))));
    if (!record || record.redactedAt || record.card.status !== "active") throw new Skip("gift card or recipient is unavailable");
    const code = openGiftCode(row.email_envelope, row.org_id + ":" + record.card.legacyId + ":" + row.email_recipient, deps.statusLinkSecret);
    return finish(record.to, await renderGiftCardNotification(db, row.org_id, {
      shopName: record.shopName, code, initialMinor: record.card.initialMinor, balanceMinor: record.card.balanceMinor,
      currency: record.card.currency, expiresOn: record.card.expiresAt ? record.card.expiresAt.toISOString().slice(0, 10) : null,
    }, { ...at, customer: customerVars(record.first, record.last, record.to) }));
  }
  if (row.topic === "draft_orders/update") {
    const [record] = await db.select({draft: draftOrders, order: orders, shopName: shops.name}).from(draftOrders)
      .innerJoin(orders, and(eq(orders.orgId, draftOrders.orgId), eq(orders.id, draftOrders.completedOrderId)))
      .innerJoin(shops, eq(shops.orgId, draftOrders.orgId))
      .where(and(eq(draftOrders.orgId, row.org_id), eq(draftOrders.legacyId, big(row.payload.id))));
    if (!record?.draft.paymentUrl || record.order.financialStatus !== "pending" || record.order.status === "cancelled") throw new Skip("the invoice is no longer payable");
    if (!record.order.email) throw new Skip("the order has no email address");
    return finish(record.order.email, await renderDraftInvoiceNotification(db, row.org_id, {
      shopName: record.shopName, number: record.order.number, displayName: record.order.displayName,
      totalMinor: record.order.totalMinor, currency: record.order.currency, invoiceUrl: record.draft.paymentUrl,
    }, { ...at, customer: await orderCustomer(db, row.org_id, record.order) }));
  }
  // A committed staged edit tells the shopper what changed, when the person who committed it asked for that. A one-step edit carries no such flag.
  if (row.topic === "orders/edited") {
    const edit = row.payload.order_edit as Record<string, unknown> | undefined;
    if (edit?.payment_link !== true) return composeEdited(db, deps, row);
    const { order, shopName } = await loadOrder(db, row.org_id, big(edit.order_id));
    const edits = await db.select({
      id: orderEdits.id, priceDifferenceMinor: orderEdits.priceDifferenceMinor, paidAt: orderEdits.paidAt,
      paymentUrl: orderEdits.paymentUrl, paymentSessionId: orderEdits.paymentSessionId,
    }).from(orderEdits).where(and(eq(orderEdits.orgId, row.org_id), eq(orderEdits.orderId, order.id)));
    const link = edits.find(item => item.id === edit.id);
    const totalMinor = currentTotal(order, edits);
    const outstandingMinor = big(edit.balance_minor);
    if (!order.email || order.status === "cancelled" || !link?.paymentUrl || !link.paymentSessionId ||
        link.paidAt || sha256(link.paymentSessionId) !== edit.session_digest ||
        await balanceAtTotal(db, order, totalMinor) !== outstandingMinor) throw new Skip("invoice unavailable");
    return finish(order.email, await renderOrderPaymentNotification(db, row.org_id, {
      handle: "order_invoice", shopName, number: order.number, displayName: order.displayName, currency: order.currency,
      totalMinor, outstandingMinor, invoiceUrl: link.paymentUrl,
      statusUrl: orderLinks(deps, order).statusUrl,
    }, { ...at, customer: await orderCustomer(db, row.org_id, order) }));
  }
  if (row.topic === "staff_notifications/webhook_removed") {
    // The shop's people hear that Archway stopped sending a webhook, as Shopify's developer contact does (src/events/webhooks.ts removeSubscription).
    const [shop] = await db.select({ staff: shops.staffNotificationAddresses, contact: shops.contactEmail, name: shops.name }).from(shops).where(eq(shops.orgId, row.org_id));
    const known = [...(shop?.staff ?? []), ...(shop?.contact ? [shop.contact] : [])].map((a) => a.trim().toLowerCase());
    if (!row.email_recipient || !known.includes(row.email_recipient)) throw new Skip("recipient removed");
    return {to: row.email_recipient, ...renderNotice(shop?.name ?? "Your shop", `Webhook ${text(row.payload.topic)} was removed`, [
      `Archway stopped sending the ${text(row.payload.topic)} webhook to ${text(row.payload.address)} and deleted the subscription: ${text(row.payload.reason)}.`,
      "Fix the address, then subscribe again in Settings > Notifications > Webhooks (or with webhookSubscriptionCreate).",
    ])};
  }
  const legacyId = big(row.topic === "returns/receive" ? row.payload.order_id : row.payload.id);
  const { order, shopName } = await loadOrder(db, row.org_id, legacyId);
  const { thanksUrl, statusUrl } = orderLinks(deps, order);
  const forOrder: Delivery = { ...at, customer: await orderCustomer(db, row.org_id, order) };

  if (row.topic === "staff_notifications/new_order") {
    const [shop] = await db.select({staff: shops.staffNotificationAddresses}).from(shops).where(eq(shops.orgId, row.org_id));
    if (!row.email_recipient || !shop?.staff.some(a => a.trim().toLowerCase() === row.email_recipient)) throw new Skip("staff recipient removed");
    return finish(row.email_recipient, await renderStaffNewOrderNotification(db, row.org_id, {
      shopName, number: order.number, displayName: order.displayName, customerEmail: order.email, totalMinor: order.totalMinor, currency: order.currency, riskLevel: order.riskLevel,
    }, forOrder));
  }
  if (!order.email) throw new Skip("the order has no email address");
  if (row.topic === "orders/paid" || (row.topic === "orders/cancelled" && row.payload.async_payment_failed === true)) {
    if (row.topic === "orders/paid" && (order.status === "cancelled" || order.holdReason)) throw new Skip("order cancelled or held");
    const facts = { shopName, number: order.number, displayName: order.displayName, currency: order.currency, totalMinor: order.totalMinor, statusUrl };
    const gateways = row.payload.payment_gateway_names;
    return finish(order.email, await renderOrderPaymentNotification(db, row.org_id,
      row.topic === "orders/cancelled" ? { ...facts, handle: "pending_payment_error" }
      : row.payload.async_payment === true ? { ...facts, handle: "pending_payment_success" }
      : { ...facts, handle: "order_payment_receipt", amountMinor: big(row.payload.payment_minor ?? row.payload.totalMinor),
          gateway: Array.isArray(gateways) ? text(gateways[0]) : order.paymentProvider ?? "", createdAt: text(row.payload.paid_at) || text(row.payload.updated_at) }, forOrder));
  }
  if (row.topic === "orders/cancelled" && row.payload.notify_customer === false) throw new Skip("the customer was not to be told");
  if (row.topic === "orders/cancelled")
    return finish(order.email, await renderOrderCancelledNotification(db, row.org_id, {
      shopName, number: order.number, displayName: order.displayName, totalMinor: order.totalMinor, currency: order.currency, cancelReason: order.cancelReason,
    }, forOrder));
  if (row.topic === "returns/receive" && row.payload.notify_customer === false) throw new Skip("return notification disabled");
  if (row.topic === "returns/receive")
    return finish(order.email, await renderReturnReceivedNotification(db, row.org_id, {
      shopName, number: order.number, displayName: order.displayName, returnName: text(row.payload.name) || null,
    }, forOrder));
  if (row.topic === "refunds/create") {
    if (row.payload.notify === false) throw new Skip("refund notification disabled");
    // The row carries the amounts of this refund; the order supplies the rest.
    return finish(order.email, await renderRefundNotification(db, row.org_id, {
      shopName, number: order.number, displayName: order.displayName, currency: order.currency, refundMinor: big(row.payload.amountMinor),
      refundedTotalMinor: big(row.payload.refundedMinor), orderTotalMinor: order.totalMinor, thanksUrl: thanksUrl ?? statusUrl,
    }, forOrder));
  }
  // A refund of a cancelled order is still news to the shopper; a confirmation of one is not.
  if (order.status === "cancelled") throw new Skip("order was cancelled");
  const [lines, discounts, bought] = await Promise.all([
    db.select().from(orderLines).where(and(eq(orderLines.orgId, row.org_id), eq(orderLines.orderId, order.id))).orderBy(orderLines.productTitle, orderLines.variantTitle, orderLines.id),
    db.select().from(orderDiscounts).where(and(eq(orderDiscounts.orgId, row.org_id), eq(orderDiscounts.orderId, order.id))).orderBy(orderDiscounts.code),
    db.select({ code: orderGiftCards.code, amountMinor: giftCards.initialMinor }).from(orderGiftCards)
      .innerJoin(giftCards, and(eq(giftCards.orgId, orderGiftCards.orgId), eq(giftCards.id, orderGiftCards.giftCardId)))
      .where(and(eq(orderGiftCards.orgId, row.org_id), eq(orderGiftCards.orderId, order.id))).orderBy(orderGiftCards.orderLineId, orderGiftCards.unitIndex),
  ]);
  return finish(order.email, await renderOrderConfirmationNotification(db, row.org_id, {
    shopName, number: order.number, displayName: order.displayName, currency: order.currency,
    lines: lines.map((l) => ({ title: l.productTitle, variantTitle: l.variantTitle, quantity: l.quantity, ...linePrice(order, l), attributes: l.attributes })),
    discounts: discounts.map((d) => ({ code: d.code, amountMinor: d.amountMinor })),
    ...shopperPrices(order), discountMinor: order.discountMinor, taxMinor: order.taxMinor,
    totalMinor: order.totalMinor, shippingAddress: order.shippingAddress, thanksUrl, giftCards: bought,
    statusUrl,
  }, forOrder));
}

/**
 * Runs `run` in a read scope of the row's shop (withReadOnlyOrgTx) when the work is bound to no org or to that shop. Work bound to another org
 * (a run pinned to one shop meeting another shop's row) runs `run` as it is, under that binding, rather than fail on the second org.
 */
export function inRowReadScope<T>(db: Db, orgId: string, run: () => Promise<T>): Promise<T> {
  const bound = orgInScope();
  return bound === undefined || bound === orgId ? withReadOnlyOrgTx(db, orgId, run) : run();
}

/**
 * Sends one row's message. Resolves "sent" or "skipped: why"; throws when it failed and should be retried. The message is composed in a read
 * scope of the row's shop (withReadOnlyOrgTx): its reads (the order, the shop, the customer, the lines, the template, the brand) share read-only
 * transactions instead of each sending its own begin, bind and commit; the scope ends before the transport sends, so no transaction waits on SMTP.
 */
async function sendRow(db: Db, deps: ReturnType<typeof requireReady>, row: Claimed, now: Date): Promise<string> {
  const edit = row.payload.order_edit as Record<string, unknown> | undefined;
  if (row.topic === "orders/edited" && edit?.payment_link === true && Number(edit.expires_at) <= now.getTime() / 1000)
    return "skipped: payment link expired";
  let messages: Message[];
  try {
    messages = await inRowReadScope(db, row.org_id, () => composeMessages(db, deps, row, now));
  } catch (error) {
    if (error instanceof Skip) return `skipped: ${error.message}`;
    throw error;
  }
  const fanout = ["returns/request", "draft_orders/create", "inventory_levels/low_stock"].includes(row.topic);
  // Keep successful deliveries private across partial retries, including transports without provider deduplication.
  const sent = new Set<string>(fanout && row.email_envelope ? JSON.parse(row.email_envelope) : []);
  let outcome = sent.size ? "sent" : "skipped: no recipients or notification disabled";
  const failures: unknown[] = [];
  for (const message of messages) {
    const key = message.staff ? row.id + "." + emailHash(message.to) : row.id;
    if (sent.has(key)) continue;
    try {
      // A shop does not mail an address its provider reported dead or that complained (db/0884). The row is marked done, not retried.
      const held = SUPPRESSION_EXEMPT_TOPICS.has(row.topic) ? null : await inRowReadScope(db, row.org_id, () => suppressionOf(db, row.org_id, message.to));
      if (held) {
        logger.info("email.suppressed", { reason: held, key: row.id, to: maskAddress(message.to) });
        if (outcome !== "sent") outcome = `suppressed:${held}`;
        continue;
      }
      const result = await sendMessage(deps, row, message, key);
      if (outcome !== "sent") outcome = result;
      if (result === "sent") sent.add(key);
    } catch (error) {
      failures.push(error);
    }
    if (fanout) {
      const [held] = await db.update(outbox).set({
        emailEnvelope: JSON.stringify([...sent]),
        nextAttemptAt: sql`greatest(${outbox.nextAttemptAt}, clock_timestamp() + ${LEASE_MS} * interval '1 millisecond')`,
      }).where(and(eq(outbox.orgId, row.org_id), eq(outbox.id, row.id), eq(outbox.attempts, row.attempts)))
        .returning({ id: outbox.id });
      if (!held) throw new Error("email claim expired");
    }
  }
  if (failures.length) throw failures[0];
  return outcome;
}

async function sendMessage(deps: ReturnType<typeof requireReady>, row: Claimed, message: Message, key: string): Promise<string> {
  // Keep the delivery envelope available for a retry if mail settings changed after issue.
  if (row.topic === "gift_cards/create" && (deps.transport.name === "log" || !isPlainAddress(message.to) || !recipientAllowed(deps.allowedRecipients, message.to)))
    throw new Error("Gift card delivery is unavailable");
  if (!isPlainAddress(message.to)) return "skipped: the order has no usable email address";
  if (!recipientAllowed(deps.allowedRecipients, message.to)) {
    logger.info("email.skipped", { reason: "recipient not on EMAIL_ALLOWED_RECIPIENTS", key: row.id, to: maskAddress(message.to) });
    return "skipped: recipient is not on EMAIL_ALLOWED_RECIPIENTS";
  }
  await deps.transport.send({ from: deps.from, to: message.to, subject: message.subject, html: message.html, text: message.text }, key);
  return "sent";
}

/** Bound to `rawDeps.onlyOrgId` when the deployment serves one shop (org-scope.ts boundTo). */
export function deliverEmails(db: Db, rawDeps: EmailDeps, opts: EmailDeliverOptions = {}): Promise<EmailDeliverResult> {
  return boundTo(rawDeps.onlyOrgId, () => deliverEmailsOnce(db, rawDeps, opts));
}

async function deliverEmailsOnce(db: Db, rawDeps: EmailDeps, opts: EmailDeliverOptions): Promise<EmailDeliverResult> {
  const deps = requireReady(rawDeps);
  const now = opts.now ?? new Date();
  // The age limit and retry deadline must use the same instant, including when
  // a worker's clock is behind the database and the last retry falls on the cutoff.
  const dueAt = opts.now ? dbNow(opts.now) : sql`statement_timestamp()`;
  const cutoff = sql`${dueAt} - ${MAX_AGE_MS} * interval '1 millisecond'`;

  // The payload's id as a number, or null when it is not one: a single malformed row must not make Postgres refuse the whole claim.
  // Project the parsed id as a scalar. Under forced RLS, comparing orders.legacy_id directly
  // with the JSON expression can scan every order instead of using the (org_id, legacy_id) key.
  const orderId = sql`(select case when ${outbox}.payload ->> 'id' ~ '^[0-9]{1,18}$' then (${outbox}.payload ->> 'id')::bigint end)`;
  // CLAIM_PREDICATE is spelled as the partial indexes of db/0867 spell theirs, with literals, so the planner proves it under any plan.
  const eligible = sql`${CLAIM_PREDICATE} and next_attempt_at <= ${dueAt}
    and (topic <> 'gift_cards/create' or email_envelope is not null)
    and (topic <> 'draft_orders/update' or (payload->>'invoice_url' is not null and payload->>'status' = 'completed'))
    and not (topic = 'orders/create' and exists (select 1 from ${orders} o where o.org_id = ${outbox}.org_id and o.legacy_id = ${orderId} and o.status <> 'cancelled' and (o.financial_status = 'pending' or o.hold_reason is not null)))
    and (created_at > ${cutoff} or (topic = 'orders/create' and exists (select 1 from ${orders} o where o.org_id = ${outbox}.org_id and o.legacy_id = ${orderId} and o.updated_at > ${cutoff})))`;
  // Failure notices use the existing (org_id, topic, created_at) index. Keep the indexed email claim intact.
  const limit = opts.limit ?? BATCH;
  const sources = rawDeps.onlyOrgId ? sql`select ${rawDeps.onlyOrgId}::uuid as org_id` : sql`select org_id from ${shops}`;
  const claimed = await db.execute<Claimed>(sql`
    with picked as materialized (${pickDue(outbox, eligible, limit, rawDeps.onlyOrgId)}),
    notices as (
      select f.org_id, f.id from (${sources}) s cross join lateral (
        select org_id, id from ${outbox}
        where ${opts.inline ? sql`false` : sql`true`} and org_id = s.org_id and topic = 'checkouts/payment_failed'
          and created_at <= ${dueAt} - interval '10 minutes'
          and created_at > ${cutoff} and next_attempt_at <= ${dueAt}
          and delivered_at is null and attempts = 0
          and coalesce(payload ->> 'imported', '') <> 'true'
        order by created_at limit ${limit} for update skip locked
      ) f
    ), triggered as (
      -- Asked-for notices (TRIGGERED_TOPICS): few, so claimed per shop on the (org_id, topic, created_at) index, outside the indexed claim above. They retry like other mail.
      select f.org_id, f.id from (${sources}) s cross join lateral (
        select org_id, id from ${outbox}
        where org_id = s.org_id and topic in (${sql.raw(TRIGGERED_TOPICS.map((t) => `'${t}'`).join(", "))})
          and created_at > ${cutoff} and next_attempt_at <= ${dueAt}
          and delivered_at is null and attempts < ${MAX_ATTEMPTS}
          and coalesce(payload ->> 'imported', '') <> 'true'
        order by created_at limit ${limit} for update skip locked
      ) f
    ), batch as (select org_id, id from picked union all select org_id, id from notices union all select org_id, id from triggered limit ${limit})
    update ${outbox} o set attempts = o.attempts + 1, next_attempt_at = ${dbNow(opts.now)} + ${LEASE_MS} * interval '1 millisecond'
    from batch where o.org_id = batch.org_id and o.id = batch.id
    returning o.org_id, o.id, o.topic, o.payload, o.attempts, o.email_recipient, o.email_envelope`);

  const result: EmailDeliverResult = { claimed: claimed.rows.length, sent: 0, skipped: 0, failed: 0 };
  await Promise.all(claimed.rows.map(async (row) => {
    const key = and(eq(outbox.orgId, row.org_id), eq(outbox.id, row.id), eq(outbox.attempts, row.attempts));
    try {
      const outcome = await sendRow(db, deps, row, now);
      const sent = outcome === "sent";
      await db.update(outbox).set({ deliveredAt: now, emailEnvelope: null, emailRecipient: null, lastError: sent ? null : outcome }).where(key);
      if (sent) result.sent++; else result.skipped++;
    } catch (error) {
      const reason = row.topic === "gift_cards/create" ? "Gift card email delivery failed" : `${(error as Error).name}: ${(error as Error).message}`.slice(0, 500);
      const next = new Date(now.getTime() + backoffMs(row.attempts));
      // A reminder's retry timestamp also protects a live delivery. After a failure,
      // release it as soon as the reminder runs out of attempts or ages out.
      let nextAttemptAt: Date | SQL | undefined = next;
      if (row.topic === "checkouts/payment_failed") nextAttemptAt = undefined;
      if (row.topic === "orders/payment_reminder") {
        nextAttemptAt = row.attempts >= MAX_ATTEMPTS ? now
          : sql`least(${next}::timestamptz, ${outbox.createdAt} + ${MAX_AGE_MS} * interval '1 millisecond')`;
      }
      await db.update(outbox).set({ nextAttemptAt, lastError: reason }).where(key);
      result.failed++;
    }
  }));
  return result;
}

/**
 * Sends what a webhook just queued without holding up its response. On Vercel `waitUntil` keeps the function alive until
 * the send ends. A failure is logged and leaves its rows for the cron route. Not configured is not an error: the rows wait.
 * Asks that arrive while a send runs join it (src/webhooks/coalesce.ts), which then claims again until the queue is drained.
 * The promise is returned so a test can wait for it; callers in the request path ignore it.
 */
export function deliverEmailsInBackground(db: Db, deps: EmailDeps, onlyOrgId = deps.onlyOrgId): Promise<void> {
  const job = drainCoalesced(db, deps, onlyOrgId, async () => {
    const scoped = deps.onlyOrgId === onlyOrgId ? deps : { ...deps, onlyOrgId };
    return (await deliverEmails(db, scoped, { inline: true })).claimed >= BATCH;
  },
    (error) => { if (!(error instanceof EmailNotConfigured)) logger.error("email.inline_delivery_failed", error); });
  if (!inFlight.has(job)) {
    inFlight.add(job);
    void job.finally(() => inFlight.delete(job));
    if (process.env.VERCEL) waitUntil(job);
  }
  return job;
}

const inFlight = new Set<Promise<void>>();

/** Resolves when every inline delivery started so far has finished, its database writes included. For tests and for shutdown. */
export async function settleBackgroundEmails(): Promise<void> {
  while (inFlight.size) await Promise.all([...inFlight]);
}

/** Vercel cron calls its path with GET and `Authorization: Bearer $CRON_SECRET`; POST serves other schedulers. */
export function emailRoutes(db: Db, deps: EmailDeps, cronSecret: string | undefined): Hono {
  const app = new Hono();
  app.on(["GET", "POST"], "/internal/email/deliver", async (c) => {
    if (!hasBearer(c.req.header("authorization"), cronSecret)) return c.json({ error: "unauthorized" }, 401);
    try {
      return c.json(await deliverEmails(db, deps));
    } catch (error) {
      if (error instanceof EmailNotConfigured) return c.json({ error: error.message }, 503);
      throw error;
    }
  });
  return app;
}
