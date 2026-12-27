import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { ordersCutoff } from "../apps/guard.ts";
import { satisfies } from "../apps/scopes.ts";
import { fulfillments, orderEdits, orderPaymentSchedules, orders, type ManualPaymentTerms } from "../db/schema.ts";
import { money } from "../format.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { shownBody } from "../governance/run.ts";
import type { OrderRow } from "../orders/common.ts";
import { manualAmount } from "../orders/manual-payment.ts";
import { manualSchedule, termsTemplates } from "../orders/payment-terms.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import { paginate, type PageArgs } from "./paging.ts";
import { findOrderByGid, orderNode } from "./queries.ts";
import { currentTotal } from "../orders/edit.ts";

type Template = typeof termsTemplates[number];

function templateNode(t: Template) {
  return {
    __typename: "PaymentTermsTemplate", id: adminGid("PaymentTermsTemplate", t.id),
    name: t.name, translatedName: t.name, paymentTermsType: t.type, dueInDays: t.days,
    description: t.days ? `Within ${t.days} days` : t.name,
  };
}

function templateFor(id: string) {
  const key = parseTypedGid(id, "PaymentTermsTemplate");
  return key?.kind === "legacy" ? termsTemplates.find(t => BigInt(t.id) === key.legacyId) : undefined;
}

export const paymentTermsQueryResolvers = {
  paymentTermsTemplates: (_: unknown, { paymentTermsType }: { paymentTermsType?: string | null }) =>
    termsTemplates.filter(t => !paymentTermsType || t.type === paymentTermsType).map(templateNode),
};

async function manualDueAt(ctx: AdminGraphqlCtx, order: OrderRow, terms: ManualPaymentTerms, template: Template) {
  if (template.type !== "FULFILLMENT" || order.fulfillmentStatus !== "fulfilled") return terms.dueAt;
  const [last] = await ctx.db.select({ createdAt: fulfillments.createdAt }).from(fulfillments)
    .where(and(eq(fulfillments.orgId, ctx.orgId), eq(fulfillments.orderId, order.id), eq(fulfillments.status, "success")))
    .orderBy(desc(fulfillments.createdAt)).limit(1);
  return last?.createdAt.toISOString() ?? null;
}

async function scheduleFor(ctx: AdminGraphqlCtx, order: OrderRow) {
  const terms = order.manualPaymentTerms;
  if (terms) {
    const template = termsTemplates.find(t => t.id === terms.templateId)!;
    const dueAt = await manualDueAt(ctx, order, terms, template);
    const closed = !!terms.completedAt || order.status === "cancelled";
    const amount = closed ? 0n : currentTotal(order, await once(ctx, `order-edits:${order.id}`, () =>
      ctx.db.select({ priceDifferenceMinor: orderEdits.priceDifferenceMinor, taxDifferenceMinor: orderEdits.taxDifferenceMinor }).from(orderEdits).where(and(eq(orderEdits.orgId, ctx.orgId), eq(orderEdits.orderId, order.id)))));
    return { ...terms, template, dueAt, amount, currency: order.currency };
  }

  // Deferred pre-orders have one collection for the remaining balance. Do
  // not expose Stripe references or permit edits through manual terms.
  const [row] = await ctx.db.select().from(orderPaymentSchedules)
    .where(and(eq(orderPaymentSchedules.orgId, ctx.orgId), eq(orderPaymentSchedules.orderId, order.id)))
    .orderBy(desc(orderPaymentSchedules.createdAt)).limit(1);
  if (!row) return null;
  const template = termsTemplates.find(t => t.type === row.paymentTermsType)!;
  const closed = row.status === "cancelled" || row.status === "paid" || order.status === "cancelled";
  return {
    id: row.id, template, createdAt: row.createdAt.toISOString(), issuedAt: null,
    dueAt: row.dueAt?.toISOString() ?? null, completedAt: row.paidAt?.toISOString() ?? null,
    amount: closed ? 0n : row.amountMinor, currency: row.currency,
  };
}

export function orderPaymentTerms(ctx: AdminGraphqlCtx, order: OrderRow) {
  return once(ctx, `order-terms:${order.id}:${order.version}`, async () => {
    const row = await scheduleFor(ctx, order);
    if (!row) return null;
    const t = row.template;
    const now = Date.now();
    const due = row.amount > 0n && row.dueAt !== null && Date.parse(row.dueAt) <= now;
    const balance = money(row.amount, row.currency);
    const terms = {
      __typename: "PaymentTerms", id: adminGid("PaymentTerms", row.id), paymentTermsName: t.name,
      paymentTermsType: t.type, translatedName: t.name, dueInDays: t.days,
      due, overdue: due && Date.parse(row.dueAt!) < now,
      order: () => orderNode(ctx, order), draftOrder: null,
      paymentSchedules: (args: PageArgs) => paginate("PaymentSchedule", [schedule], entry => entry.id, args),
    };
    const schedule = {
      __typename: "PaymentSchedule", id: adminGid("PaymentSchedule", row.id), due, createdAt: row.createdAt,
      issuedAt: row.issuedAt, dueAt: row.dueAt, completedAt: row.completedAt, totalBalance: balance, balanceDue: balance,
      paymentTerms: () => terms,
    };
    return { terms, schedule };
  });
}

function canReadOrder(ctx: AdminGraphqlCtx) {
  return !ctx.credential.app || satisfies(ctx.credential.app.scopes, ["read_orders"]);
}

async function manualOrder(ctx: AdminGraphqlCtx, id: string) {
  const [order] = await ctx.db.select().from(orders).where(and(
    eq(orders.orgId, ctx.orgId), isNotNull(orders.manualPaymentTerms), sql`${orders.manualPaymentTerms}->>'id' = ${id}`,
  )).limit(1);
  const since = ordersCutoff(ctx.credential);
  return order && (!since || order.createdAt >= since) ? order : null;
}

export async function paymentTermsNode(ctx: AdminGraphqlCtx, type: string, rawId: string) {
  if (type === "PaymentTermsTemplate") {
    const t = templateFor(rawId);
    return t ? templateNode(t) : null;
  }
  const key = parseTypedGid(rawId, type);
  if (key?.kind !== "uuid" || !canReadOrder(ctx)) return null;
  let order = await manualOrder(ctx, key.id);
  if (!order) {
    const [row] = await ctx.db.select({ orderId: orderPaymentSchedules.orderId }).from(orderPaymentSchedules)
      .where(and(eq(orderPaymentSchedules.orgId, ctx.orgId), eq(orderPaymentSchedules.id, key.id)));
    if (row) order = await findOrderByGid(ctx, adminGid("Order", row.orderId));
  }
  if (!order) return null;
  const nodes = await orderPaymentTerms(ctx, order);
  if (nodes?.terms.id !== adminGid("PaymentTerms", key.id)) return null;
  return type === "PaymentTerms" ? nodes.terms : nodes.schedule;
}

const failureCodes = {
  create: "PAYMENT_TERMS_CREATION_UNSUCCESSFUL",
  update: "PAYMENT_TERMS_UPDATE_UNSUCCESSFUL",
  delete: "PAYMENT_TERMS_DELETE_UNSUCCESSFUL",
};

type Attributes = {
  paymentTermsTemplateId?: string | null;
  paymentSchedules?: { issuedAt?: string | null; dueAt?: string | null }[] | null;
};
type Args = {
  referenceId?: string;
  paymentTermsAttributes?: Attributes;
  input?: { paymentTermsId: string; paymentTermsAttributes?: Attributes };
};

function change(operation: keyof typeof failureCodes) {
  const action = "cm.order.payment_terms";
  const fallbackCode = failureCodes[operation];
  const allowedCodes = new Set([fallbackCode, "GOVERNANCE_DENIED", "PENDING_APPROVAL"]);
  return async (_: unknown, args: Args, ctx: AdminGraphqlCtx) => {
    const field = operation === "create" ? ["referenceId"] : ["input", "paymentTermsId"];
    const fail = (message: string, at = field) => ({ userErrors: [{ field: at, code: fallbackCode, message }] });
    if (!canReadOrder(ctx)) return fail("Order access is required.");
    const graphqlDigest = paramsDigest({ action, operation, args });
    let params = await findPriorGovRequest(ctx, action);
    if (params && params.graphqlDigest !== graphqlDigest) return fail("This key already identifies a different request.");
    const key = parseTypedGid(args.input?.paymentTermsId, "PaymentTerms");
    const order = operation === "create" ? await findOrderByGid(ctx, args.referenceId!)
      : params ? await findOrderByGid(ctx, adminGid("Order", String(params.id)))
      : key?.kind === "uuid" ? await manualOrder(ctx, key.id) : null;
    if (!order || (params && params.id !== order.id)) return fail("Order or payment terms not found.");
    if (!params) {
      const prior = order.manualPaymentTerms;
      if (operation === "create" && prior) return fail("This order already has payment terms.");
      const attrs = args.paymentTermsAttributes ?? args.input?.paymentTermsAttributes;
      const schedules = attrs?.paymentSchedules;
      if (schedules && schedules.length !== 1) return fail("A manual balance takes one schedule.", ["paymentSchedules"]);
      const templateId = attrs?.paymentTermsTemplateId == null ? prior?.templateId : templateFor(attrs.paymentTermsTemplateId)?.id;
      if (operation !== "delete" && !templateId) return fail("Unknown payment terms template.", ["paymentTermsTemplateId"]);
      params = {
        operation, graphqlDigest, id: order.id, expectedVersion: order.version, termsId: prior?.id ?? null,
        templateId: templateId ?? null, issuedAt: schedules?.[0].issuedAt ?? null, dueAt: schedules?.[0].dueAt ?? null,
      };
      try {
        await manualAmount(ctx.db, order);
        if (operation !== "delete") manualSchedule(params, prior, new Date());
      } catch (error) {
        const userErrors = mapWriteError(error, field, allowedCodes, fallbackCode);
        if (!userErrors) throw error;
        return { userErrors };
      }
    }
    const result = await runGoverned(ctx, action, params, { field, allowedCodes, fallbackCode });
    if (!result.ok) return { userErrors: result.userErrors };
    const receipt = shownBody(result.result) as { id: string; terms: ManualPaymentTerms | null };
    ctx.memo.clear();
    if (operation === "delete") return { deletedId: adminGid("PaymentTerms", receipt.id), userErrors: [] };
    const fresh = await findOrderByGid(ctx, adminGid("Order", order.id));
    if (!fresh || fresh.manualPaymentTerms?.id !== receipt.id) return { paymentTerms: null, userErrors: [] };
    const nodes = await orderPaymentTerms(ctx, fresh);
    return { paymentTerms: nodes?.terms, userErrors: [] };
  };
}

export const paymentTermsMutationResolvers = {
  paymentTermsCreate: change("create"), paymentTermsUpdate: change("update"), paymentTermsDelete: change("delete"),
};
