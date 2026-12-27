// The notifications a person or a customer action asks for one message at a time (src/email/topics.ts TRIGGERED_TOPICS).
//
// Each trigger writes one cm__outbox row in the caller's transaction; deliverEmails (src/email/deliver.ts) composes it from the stored order,
// customer or gift card when it is claimed, so the message always shows the current facts and goes through the shop's template. A row holds ids and
// the staff's own words, never an address: the recipient is read from the order or customer when the row is sent.
//
// Staff-asked: send an order's status link, send a payment reminder, contact a customer, ask a customer to update a saved payment method
// (governed actions, below). Customer-caused: an email change (src/importer/writes.ts), a marketing opt-in (src/customer/consent.ts) and a gift card
// receipt to its buyer (src/giftcards/store.ts) call `queueNotice` (src/email/notice-queue.ts) themselves.
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { UserError, assertKnownKeys } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { ordersCutoff } from "../apps/guard.ts";
import { installationGrant } from "../apps/installation-grant.ts";
import { expand, satisfies } from "../apps/scopes.ts";
import type { Write } from "../content/executors.ts";
import type { Executor, Executors } from "../governance/run.ts";
import type { Params } from "../governance/port.ts";
import type { Tx } from "../db/client.ts";
import { customerPaymentMethods, customers, orders, outbox } from "../db/schema.ts";
import type { EmailDeps } from "./config.ts";
import { deliverEmailsInBackground, MAX_AGE_MS, MAX_ATTEMPTS } from "./deliver.ts";
import { queueNotice, reminderBalance } from "./notice-queue.ts";

const MAX_SUBJECT = 200;
const MAX_MESSAGE = 5000;

/** The staff's message: a subject up to 200 characters and a body up to 5,000, as plain text. */
export function contactInput(body: Record<string, unknown>): { subject: string; message: string } {
  assertKnownKeys(body, ["subject", "message"]);
  const subject = typeof body.subject === "string" ? body.subject.trim() : "";
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!subject || subject.length > MAX_SUBJECT) throw new UserError(400, `subject is required, up to ${MAX_SUBJECT} characters`, { field: "subject" });
  if (!message || message.length > MAX_MESSAGE) throw new UserError(400, `message is required, up to ${MAX_MESSAGE} characters`, { field: "message" });
  if (/[\r\n]/.test(subject)) throw new UserError(400, "subject must be one line", { field: "subject" });
  return { subject, message };
}

const noBody = (body: Record<string, unknown>) => assertKnownKeys(body, []);

async function orderOf(tx: Tx, orgId: string, id: string) {
  const [order] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, id)));
  if (!order) throw new UserError(404, "Order not found");
  return order;
}

async function customerOf(tx: Tx, orgId: string, id: string) {
  const [customer] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, id)));
  if (!customer || customer.redactedAt) throw new UserError(404, "Customer not found");
  return customer;
}

export const emailTriggerExecutors = (write: Write, email?: EmailDeps): Executors => {
  const kicked = (executor: Executor): Executor => async (ctx, p) => {
    const result = await executor(ctx, p);
    if (email) void deliverEmailsInBackground(ctx.db, email);
    return result;
  };
  return {
    "cm.order.send_status_link": kicked(write(200, async (tx, orgId, p: Params) => {
      const order = await orderOf(tx, orgId, String(p.id));
      if (!order.email) throw new UserError(409, "The order has no email address");
      const queued = await queueNotice(tx, orgId, "orders/link_sent", { id: String(order.legacyId), order_id: String(order.legacyId) });
      return { queued: true, notificationId: queued };
    })),
    "cm.order.send_payment_reminder": kicked(write(200, async (tx, orgId, p: Params, _requestId, requester) => {
      let cutoff: Date | null = null;
      if (requester.app) {
        const grant = await installationGrant(tx, orgId, requester.app.appId, true);
        if (!grant || grant.id !== requester.app.installationId) throw new UserError(403, "The requesting app is no longer installed.");
        const scopes = expand(grant.scopes);
        if (!satisfies(scopes, ["write_orders"])) throw new UserError(403, "The app no longer has order write access.");
        cutoff = ordersCutoff({ app: { scopes } });
      }
      const [order] = await tx.select().from(orders)
        .where(and(eq(orders.orgId, orgId), eq(orders.id, String(p.id)))).for("update");
      if (!order || (cutoff && order.createdAt < cutoff)) throw new UserError(404, "Order not found");
      if (!order.email) throw new UserError(409, "The order has no email address");
      const scheduleId = p.scheduleId === undefined ? undefined : String(p.scheduleId);
      const balance = await reminderBalance(tx, order, scheduleId);
      if (!balance) throw new UserError(409, "The order has no payment outstanding");
      if (scheduleId !== undefined && (order.version !== p.expectedVersion || balance.revision !== p.expectedRevision)) {
        throw new UserError(409, "The order or payment schedule changed. Reload the order.");
      }
      // The order lock serializes different request keys and replacement schedules. Pending notices can still reach the buyer.
      const [recent] = await tx.select({ id: outbox.id }).from(outbox).where(and(
        eq(outbox.orgId, orgId), eq(outbox.topic, "orders/payment_reminder"),
        sql`${outbox.payload}->>'order_id' = ${String(order.legacyId)}`,
        sql`${outbox.createdAt} > statement_timestamp() - ${MAX_AGE_MS} * interval '1 millisecond' - interval '24 hours'`,
        sql`((${outbox.deliveredAt} is null
          and ((${outbox.attempts} < ${MAX_ATTEMPTS} and ${outbox.createdAt} > statement_timestamp() - ${MAX_AGE_MS} * interval '1 millisecond')
            or (${outbox.attempts} > 0 and ${outbox.nextAttemptAt} > statement_timestamp())))
          or (${outbox.lastError} is null and ${outbox.deliveredAt} > statement_timestamp() - interval '24 hours'))`,
      )).limit(1);
      if (recent) throw new UserError(409, "Only one payment reminder per order is allowed in 24 hours.");
      const queued = await queueNotice(tx, orgId, "orders/payment_reminder", {
        id: String(order.legacyId), order_id: String(order.legacyId), ...(scheduleId && { payment_schedule_id: scheduleId }),
      });
      return { queued: true, notificationId: queued };
    })),
    "cm.customer.contact": kicked(write(200, async (tx, orgId, p: Params, _requestId, requester) => {
      const { subject, message } = contactInput((p.body ?? {}) as Record<string, unknown>);
      const customer = await customerOf(tx, orgId, String(p.customerId));
      const queued = await queueNotice(tx, orgId, "customers/contacted", { id: String(customer.legacyId), subject, message, sender_name: requester.display });
      return { queued: true, notificationId: queued };
    })),
    "cm.customer.request_payment_method_update": kicked(write(200, async (tx, orgId, p: Params) => {
      const customer = await customerOf(tx, orgId, String(p.customerId));
      const [method] = await tx.select({ id: customerPaymentMethods.id }).from(customerPaymentMethods)
        .where(and(eq(customerPaymentMethods.orgId, orgId), eq(customerPaymentMethods.customerId, customer.id),
          isNull(customerPaymentMethods.revokedAt),
          p.paymentMethodId == null ? undefined : eq(customerPaymentMethods.id, String(p.paymentMethodId))))
        .orderBy(desc(customerPaymentMethods.createdAt), desc(customerPaymentMethods.id)).limit(1).for("share");
      if (!method) throw new UserError(409, "The customer has no saved payment method to update");
      const queued = await queueNotice(tx, orgId, "customer_payment_methods/update_requested", { id: String(customer.legacyId), payment_method_id: method.id });
      return { queued: true, notificationId: queued };
    })),
  };
};

export function registerEmailTriggerRoutes(app: Hono, kit: AdminKit): void {
  const { org, write, id } = kit;
  app.post(`${org}/orders/:orderId/send-status-link`, write("cm.order.send_status_link", async (_orgId, body, c) => {
    noBody(body);
    return { id: id(c, "orderId") };
  }));
  app.post(`${org}/orders/:orderId/send-payment-reminder`, write("cm.order.send_payment_reminder", async (_orgId, body, c) => {
    noBody(body);
    return { id: id(c, "orderId") };
  }));
  app.post(`${org}/customers/:customerId/contact`, write("cm.customer.contact", async (_orgId, body, c) => {
    contactInput(body);
    return { customerId: id(c, "customerId"), body };
  }));
  app.post(`${org}/customers/:customerId/payment-methods/request-update`, write("cm.customer.request_payment_method_update", async (_orgId, body, c) => {
    noBody(body);
    return { customerId: id(c, "customerId") };
  }));
}
