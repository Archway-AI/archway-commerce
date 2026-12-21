import { and, eq, inArray, isNull, not, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { UserError, uuid } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Write } from "../content/executors.ts";
import type { Tx } from "../db/client.ts";
import { paymentTransactions, refundPlans, refunds } from "../db/schema.ts";
import { credentialOf } from "../governance/auth.ts";
import { requireRequest } from "../governance/ledger.ts";
import { GovernanceError, isOwnerPerson } from "../governance/port.ts";
import type { Actor } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { bookedBaseRefundMinor, stripeRefundJournalMatch } from "./base-refund-reservation.ts";
import { array, lockOrder, queueEvent, str } from "./common.ts";

export const RELEASE_REFUND_RESERVATION = "cm.approval.release_refund_reservation";

export function requireRefundReservationOwner(actor: Actor) {
  if (!isOwnerPerson(actor)) throw new GovernanceError(403, "owner_only", "Only an owner can release a Base refund reservation");
}

function releaseInput(body: Record<string, unknown>) {
  const reason = str(body.reason, "reason");
  const stripeRefundIds = array(body.stripeRefundIds, "stripeRefundIds").map((id) => str(id, "stripeRefundIds", 200));
  if (!stripeRefundIds.length || stripeRefundIds.some((id) => !/^re_[a-zA-Z0-9_-]+$/.test(id)) || new Set(stripeRefundIds).size !== stripeRefundIds.length) {
    throw new UserError(400, "Provide one or more distinct Stripe refund IDs beginning with re_", { field: "stripeRefundIds" });
  }
  return { reason, stripeRefundIds: stripeRefundIds.sort() };
}

async function releaseReservation(tx: Tx, orgId: string, requestId: string, { reason, stripeRefundIds }: ReturnType<typeof releaseInput>) {
  const request = await requireRequest(tx, orgId, requestId, true);
  const { amountMinor, idOrNumber } = request.params;
  if (request.action !== "cm.payment.refund" || request.executor !== "base" || !request.baseRequestId || request.status !== "closed"
      || typeof idOrNumber !== "string" || typeof amountMinor !== "number" || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new UserError(409, "Only a closed Base refund with a recorded order and amount can be released");
  }
  const order = await lockOrder(tx, orgId, idOrNumber);
  const eligible = and(eq(refunds.orgId, orgId), eq(refunds.orderId, order.id), eq(refunds.status, "succeeded"),
    isNull(refunds.baseRefundRequestId), inArray(refunds.stripeRefundId, stripeRefundIds),
    not(stripeRefundJournalMatch(order, (tag) => sql`nullif(${tag}, '') is not null`)),
    sql`not exists (select 1 from ${refundPlans}
      where ${refundPlans.orgId} = ${orgId} and ${refundPlans.orderId} = ${order.id}
      and (${refundPlans.requestId} = ${refunds.id} or exists (
        select 1 from jsonb_array_elements(${refundPlans.result} -> 'allocation') as leg(value)
        where leg.value ->> 'refundId' = ${refunds.id}::text)))`,
    sql`exists (select 1 from ${paymentTransactions}
      where ${paymentTransactions.orgId} = ${orgId} and ${paymentTransactions.orderId} = ${order.id}
      and ${paymentTransactions.stripeObjectId} = ${refunds.stripeRefundId}
      and ${paymentTransactions.provider} = 'stripe' and ${paymentTransactions.kind} = 'refund' and ${paymentTransactions.status} = 'succeeded'
      and ${paymentTransactions.amountMinor} = ${refunds.amountMinor} and ${paymentTransactions.providerCurrency} = ${order.currency})`);
  const matches = await tx.select({ id: refunds.id, amount: refunds.amountMinor }).from(refunds).where(eligible);
  if (matches.length !== stripeRefundIds.length) {
    throw new UserError(409, "Every Stripe refund must be settled, unassigned, and booked against this order in its currency", { field: "stripeRefundIds" });
  }
  const released = matches.reduce((total, match) => total + match.amount, 0n);
  const [booked] = await bookedBaseRefundMinor(tx, order, requestId);
  const remaining = BigInt(amountMinor) - BigInt(booked.amount) - released;
  if (remaining < 0n) throw new UserError(409, "The Stripe refunds exceed the remaining reservation", { field: "stripeRefundIds" });
  await tx.update(refunds).set({ baseRefundRequestId: requestId })
    .where(and(eq(refunds.orgId, orgId), inArray(refunds.id, matches.map((match) => match.id))));
  await queueEvent(tx, orgId, "approvals/refund_reservation_release", {
    request_id: requestId, order_id: order.id, refund_ids: stripeRefundIds, released_minor: String(released), reason,
  });
  return { requestId, releasedMinor: String(released), remainingMinor: String(remaining) };
}

export function refundReservationReleaseExecutors(write: Write): Executors {
  const run = write(200, (tx, orgId, params) => releaseReservation(tx, orgId, uuid(params.requestId, "requestId"), releaseInput(params)));
  return { [RELEASE_REFUND_RESERVATION]: async (ctx, params) => {
    requireRefundReservationOwner(ctx.requester);
    return run(ctx, params);
  } };
}

export function registerRefundReservationReleaseRoute(app: Hono, kit: AdminKit) {
  app.post(`${kit.org}/approvals/:requestId/release-refund-reservation`, kit.write(RELEASE_REFUND_RESERVATION, async (_orgId, body, c) => {
    requireRefundReservationOwner(credentialOf(c).actor);
    return { requestId: kit.id(c, "requestId"), ...releaseInput(body) };
  }));
}
