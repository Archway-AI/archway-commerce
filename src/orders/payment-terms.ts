import { randomUUIDv7 } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { userError } from "../admin/input.ts";
import { installationGrant } from "../apps/installation-grant.ts";
import { actionNeedsAll, expand, satisfies } from "../apps/scopes.ts";
import { ordersCutoff } from "../apps/guard.ts";
import type { Tx } from "../db/client.ts";
import { orders, orderPaymentSchedules, type ManualPaymentTerms } from "../db/schema.ts";
import type { Actor, Params } from "../governance/port.ts";
import { lockOrder, orderPayload, queueEvent } from "./common.ts";
import { termsTemplates } from "./payment-details.ts";
import { manualAmount } from "./manual-payment.ts";

function invalid(field: string, message: string): never {
  throw userError(400, [field], message, "INVALID");
}

function date(value: unknown, field: string) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/.test(value)
      || !Number.isFinite(Date.parse(value)) || new Date(value.slice(0, 10)).toISOString().slice(0, 10) !== value.slice(0, 10)) {
    invalid(field, "Provide a valid date and time with a time zone.");
  }
  return new Date(value);
}

// One invoice for the entire unpaid manual balance. Never schedule a card charge here.
export function manualSchedule(p: Params, prior: ManualPaymentTerms | null, now: Date) {
  const template = termsTemplates.find(t => t.id === p.templateId);
  if (!template) invalid("paymentTermsTemplateId", "Unknown payment terms template.");
  if (template.type === "FULFILLMENT") invalid("paymentTermsTemplateId", "This shop requires payment before fulfillment.");
  const same = prior?.templateId === template.id;
  if (template.type === "NET") {
    if (p.dueAt != null) invalid("dueAt", "Net terms calculate the due date from the issue date.");
    const issued = date(p.issuedAt ?? (same ? prior.issuedAt : null), "issuedAt");
    const due = new Date(issued);
    due.setUTCDate(due.getUTCDate() + template.days);
    return { templateId: template.id, issuedAt: issued.toISOString(), dueAt: due.toISOString() };
  }
  if (p.issuedAt != null) invalid("issuedAt", "Only net terms take an issue date.");
  if (template.type === "FIXED") {
    const due = date(p.dueAt ?? (same ? prior.dueAt : null), "dueAt");
    return { templateId: template.id, issuedAt: null, dueAt: due.toISOString() };
  }
  if (p.dueAt != null) invalid("dueAt", "Only fixed terms take a due date.");
  const dueAt = same ? prior.dueAt : now.toISOString();
  return { templateId: template.id, issuedAt: null, dueAt };
}

export async function changePaymentTerms(tx: Tx, orgId: string, p: Params, _requestId: string, requester: Actor) {
  // An approval can outlive the app installation, the grant, or the order access window.
  let cutoff: Date | null = null;
  if (requester.app) {
    const grant = await installationGrant(tx, orgId, requester.app.appId, true);
    if (!grant || grant.id !== requester.app.installationId) invalid("referenceId", "The requesting app is no longer installed.");
    const scopes = expand(grant.scopes);
    cutoff = ordersCutoff({ app: { scopes } });
    const needs = actionNeedsAll("cm.order.payment_terms", p);
    if (!needs?.every(group => satisfies(scopes, group))) invalid("referenceId", "The app no longer has order and payment terms access.");
  }
  const order = await lockOrder(tx, orgId, String(p.id));
  if (cutoff && order.createdAt < cutoff) invalid("referenceId", "The order is outside the app's access window.");
  const prior = order.manualPaymentTerms;
  if (order.version !== p.expectedVersion || (prior?.id ?? null) !== p.termsId) {
    invalid("paymentTermsId", "The order or its payment terms changed. Reload the order.");
  }
  if (p.operation !== "create" && p.operation !== "update" && p.operation !== "delete") invalid("operation", "Invalid operation.");
  if ((p.operation === "create") === Boolean(prior) || prior?.completedAt) invalid("paymentTermsId", "Check the existing payment terms.");
  await manualAmount(tx, order);
  const [automatic] = await tx.select({ id: orderPaymentSchedules.id }).from(orderPaymentSchedules)
    .where(and(eq(orderPaymentSchedules.orgId, orgId), eq(orderPaymentSchedules.orderId, order.id))).limit(1);
  if (automatic) invalid("referenceId", "A deferred collection already manages this balance.");
  const now = new Date();
  const id = prior?.id ?? randomUUIDv7();
  const terms = p.operation === "delete" ? null : {
    ...manualSchedule(p, prior, now), id, createdAt: prior?.createdAt ?? now.toISOString(), updatedAt: now.toISOString(), completedAt: null,
  };
  const [after] = await tx.update(orders).set({
    manualPaymentTerms: terms, updatedAt: now, version: sql`${orders.version} + 1`,
  }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id))).returning();
  await queueEvent(tx, orgId, "orders/updated", orderPayload(after, { payment_terms_id: terms?.id ?? null }));
  return { id, terms };
}
