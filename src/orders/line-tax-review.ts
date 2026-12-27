import { and, eq, ne, sql } from "drizzle-orm";
import { claimsReturnedUnits } from "../returns/claims.ts";
import type { Hono } from "hono";
import { UserError, uuid } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Write } from "../content/executors.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { govRequests, orderLines, orders, returnLines, returns } from "../db/schema.ts";
import { credentialOf } from "../governance/auth.ts";
import { GovernanceError } from "../governance/port.ts";
import type { Actor } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { lockOrder, orderPayload, queueEvent, str } from "./common.ts";
import { positiveMinor, subtractMinor, sumMinor } from "../money/money.ts";

/**
 * A line is under tax review when the engine could not read back, from Stripe, the tax its original sale holds (tax/historical-line-tax.ts).
 * Edits that change it and returns of it are refused until then. A person who has found that tax in Stripe says what it is and why; the line is
 * then known, with that tax, as if the engine had read it. All the order's lines together hold no more tax than the order was charged. The
 * person may correct the figure once, while the line has no return. When no line is left in review, the order's renewal reason is cleared. Level 1, a person's only: no app, no agent key. The ledger keeps who asked, who
 * approved, and the reason; the event repeats them.
 */
export const CLEAR_LINE_TAX_REVIEW = "cm.order.clear_line_tax_review";

export function requireLineTaxReviewPerson(actor: Actor) {
  if (actor.kind !== "person" || actor.app) throw new GovernanceError(403, "person_only", "Only a person can clear a line's tax review");
}

function clearInput(body: Record<string, unknown>) {
  const reason = str(body.reason, "reason");
  const { taxMinor } = body;
  if (typeof taxMinor !== "number" || !Number.isSafeInteger(taxMinor) || taxMinor < 0) {
    throw new UserError(400, "taxMinor must be a whole number of at least 0: the tax the original sale holds for this line, in minor units", { field: "taxMinor" });
  }
  return { reason, taxMinor };
}

/** Why a renewal's lines went to review (subscriptions/webhooks.ts). Cleared from the order once no line is left in review. */
export const RENEWAL_TAX_UNMATCHED = "Renewal invoice tax cannot be matched to the order lines; reconciliation required";

/** The executed clears of one line other than `requestId`: the figures set by hand before (db/0730 indexes them by line). */
export function earlierClears(db: Queryable, orgId: string, lineId: string, requestId: string) {
  return db.select({ id: govRequests.id }).from(govRequests).where(and(eq(govRequests.orgId, orgId), eq(govRequests.action, CLEAR_LINE_TAX_REVIEW),
    eq(govRequests.status, "executed"), ne(govRequests.id, requestId), sql`${govRequests.params} ->> 'lineId' = ${lineId}`));
}

async function clearReview(tx: Tx, orgId: string, orderRef: string, lineId: string, input: ReturnType<typeof clearInput>, by: Actor, requestId: string) {
  const order = await lockOrder(tx, orgId, orderRef);
  const lines = await tx.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id))).for("update");
  const line = lines.find(l => l.id === lineId);
  if (!line) throw new UserError(404, "Line not found on this order");
  // As the engine's own recovery: an edited line's tax is the edit's, not the original sale's, and is not set by hand.
  if (line.editedQuantity !== null) throw new UserError(409, `"${line.productTitle}" was edited: its original tax cannot be set by hand`);
  // A person may correct a figure they typed once, while nothing has been returned against it yet.
  const earlier = await earlierClears(tx, orgId, line.id, requestId);
  if (line.taxRecoveryState !== "review") {
    if (line.taxRecoveryState !== "known" || line.editedTaxMinor === null || !earlier.length) throw new UserError(409, `The tax on "${line.productTitle}" is not under review`);
    if (earlier.length > 1) throw new UserError(409, `The tax on "${line.productTitle}" was set by hand and corrected once already`);
    const [returned] = await tx.select({ id: returnLines.id }).from(returnLines).innerJoin(returns, and(eq(returns.orgId, returnLines.orgId), eq(returns.id, returnLines.returnId)))
      .where(and(eq(returnLines.orgId, orgId), eq(returnLines.orderLineId, line.id), claimsReturnedUnits)).limit(1);
    if (returned) throw new UserError(409, `"${line.productTitle}" has a return: the tax set by hand can no longer be corrected`);
  }
  // The figures typed by hand that later return credits take back: together, the lines hold no more tax than the order's items were charged. The
  // shipping's own tax, when the order knows it, is the shipping's cap and never a line's (ruling 3). A line an edit added holds the edit's tax,
  // which order.taxMinor does not include.
  const others = sumMinor(lines.filter(l => l.id !== line.id && !l.addedByEditId).map(l => l.editedTaxMinor ?? l.taxMinor));
  const left = positiveMinor(subtractMinor(order.taxMinor, order.shippingTaxMinor ?? 0n, others));
  if (BigInt(input.taxMinor) > left) {
    throw new UserError(409, `order #${order.number} was charged ${order.taxMinor} tax (minor units) in all, and its other lines hold ${others}: this line can hold at most ${left}, not ${input.taxMinor}`, { field: "taxMinor" });
  }
  await tx.update(orderLines).set({ taxRecoveryState: "known", editedTaxMinor: BigInt(input.taxMinor) }).where(and(eq(orderLines.orgId, orgId), eq(orderLines.id, line.id)));
  if (!lines.some(l => l.id !== line.id && l.taxRecoveryState === "review") && order.attentionReason?.includes(RENEWAL_TAX_UNMATCHED)) {
    // Reasons are joined with "; ", and this one has a "; " of its own: take it out whole.
    const rest = order.attentionReason.split(RENEWAL_TAX_UNMATCHED).map(part => part.replace(/^; |; $/g, "")).filter(Boolean).join("; ");
    const [after] = await tx.update(orders).set({ attentionReason: rest || null, updatedAt: new Date(), version: sql`${orders.version} + 1` })
      .where(and(eq(orders.orgId, orgId), eq(orders.id, order.id))).returning();
    await queueEvent(tx, orgId, "orders/updated", orderPayload(after, { attention_reason: after.attentionReason }));
  }
  const cleared = { order_id: order.id, line_id: line.id, tax_minor: String(input.taxMinor), recorded_tax_minor: String(line.taxMinor), reason: input.reason, cleared_by: by.display,
    ...(line.taxRecoveryState === "review" ? {} : { corrected_from_minor: String(line.editedTaxMinor) }) };
  await queueEvent(tx, orgId, "orders/line_tax_review_cleared", cleared);
  return { orderId: order.id, lineId: line.id, taxMinor: String(input.taxMinor), reason: input.reason, clearedBy: by.display };
}

export function lineTaxReviewExecutors(write: Write): Executors {
  return { [CLEAR_LINE_TAX_REVIEW]: async (ctx, params) => {
    requireLineTaxReviewPerson(ctx.requester);
    const run = write(200, (tx, orgId, p, requestId) => clearReview(tx, orgId, str(p.id, "id"), uuid(p.lineId, "lineId"), clearInput(p), ctx.requester, requestId));
    return run(ctx, params);
  } };
}

export function registerLineTaxReviewRoute(app: Hono, kit: AdminKit) {
  app.post(`${kit.org}/orders/:id/lines/:lineId/clear-tax-review`, kit.write(CLEAR_LINE_TAX_REVIEW, async (_orgId, body, c) => {
    requireLineTaxReviewPerson(credentialOf(c).actor);
    return { id: c.req.param("id"), lineId: kit.id(c, "lineId"), ...clearInput(body) };
  }));
}
