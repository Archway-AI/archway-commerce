// Admin routes of returns, exchanges and return policy, under /admin/v1/orgs/:orgId.
// Writes are governed actions (src/governance/actions.ts). Inputs follow Shopify's ReturnRequestInput / ReturnInput / ExchangeLineItemInput
// and return Shopify's userErrors shape ({field, message, code}) on 4xx refusals.
// Money moves only through governed money actions: `cm.payment.refund` for refunds and `cm.return.settle_exchange` for positive exchange balances.
//
//   POST returns/:returnId/shipping-label   cm.shipping_label.buy (direction return)  {rateId, shipmentId?} | {carrierCode, serviceCode}, format?, packageId?, parcel?
//                                           a prepaid return label from the shop's label provider (src/fulfillment/labels.ts); the customer's return page offers it
import type { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import type { AdminKit } from "../admin/kit.ts";
import { UserError, uuid } from "../admin/input.ts";
import { pageArgs, pageOf } from "../admin/paging.ts";
import { govRequests, orders } from "../db/schema.ts";
import type { ReturnStatus } from "../db/schema.ts";
import { credentialOf } from "../governance/auth.ts";
import { orderRefMatch } from "../orders/holds.ts";
import { mayReadPersonalData } from "../governance/pii.ts";
import { checkRefund, RefundError, refuseReplacementCard } from "../orders/refund.ts";
import { outstandingExchangeChargeMinor, waitingExchangeChargeMinor, parseSettleMode } from "./exchange.ts";
import { loadReturnPolicy, parseReturnPolicyInput, presentReturnPolicy, serializePolicyPatch } from "./policy.ts";
import { buyInput } from "../fulfillment/labels.ts";
import { listReturns, loadReturn, noteOf, parseDeclineBody, parseItems, parseRequestBody, presentReturn, refundableOf, returnDetail, returnName } from "./store.ts";
import type { ReturnDetail, ReturnTransition } from "./store.ts";

const STATUSES: readonly ReturnStatus[] = ["requested", "open", "declined", "closed", "canceled"];

export function registerReturnRoutes(app: Hono, kit: AdminKit): void {
  const { db, org, write, writeFor, read, id, version } = kit;

  const orderOf = async (orgId: string, ref: string) => {
    const match = orderRefMatch(ref);
    const [order] = match ? await db.select().from(orders).where(and(eq(orders.orgId, orgId), match)).limit(1) : [];
    if (!order) throw new UserError(404, "Order not found");
    return order;
  };
  /** The return, refused early (before a request is stored) when its state does not allow the move. */
  const returnIn = async (orgId: string, returnId: string, states: ReturnStatus[], verb: string) => {
    const ret = await loadReturn(db, orgId, returnId);
    if (!states.includes(ret.status)) throw new UserError(409, `this return is ${ret.status}; only a ${states.join(" or ")} return can be ${verb}`);
    return ret;
  };

  // Per-shop return policy (stored in cm__return_policies, never env).
  app.get(`${org}/return-policy`, read(async (_db, orgId) => ({ returnPolicy: presentReturnPolicy(await loadReturnPolicy(db, orgId)) })));
  app.put(`${org}/return-policy`, write("cm.return_policy.set", async (_orgId, body) => {
    const patch = parseReturnPolicyInput(body);
    const expectedVersion = body.expectedVersion !== undefined ? Number(body.expectedVersion) : undefined;
    if (expectedVersion !== undefined && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0)) {
      throw new UserError(400, "expectedVersion must be a non-negative integer", { field: "expectedVersion" });
    }
    return { patch: serializePolicyPatch(patch), ...(expectedVersion !== undefined ? { expectedVersion } : {}) };
  }));

  app.post(`${org}/orders/:idOrNumber/returns`, write("cm.return.request", async (orgId, body, c) => {
    const order = await orderOf(orgId, c.req.param("idOrNumber") ?? "");
    const plan = parseRequestBody(order.id, body, { allowIgnorePolicy: true, source: "admin" });
    return { plan };
  }));

  // Shopify `returnCreate`: creates a return (with optional exchangeLineItems) directly in OPEN state.
  app.post(`${org}/orders/:idOrNumber/returns/create`, write("cm.return.create", async (orgId, body, c) => {
    const order = await orderOf(orgId, c.req.param("idOrNumber") ?? "");
    const plan = parseRequestBody(order.id, body, { allowIgnorePolicy: true, source: "admin" });
    return { plan };
  }));

  app.post(`${org}/returns/:returnId/approve`, write("cm.return.approve", async (orgId, _body, c) => {
    const returnId = id(c, "returnId");
    await returnIn(orgId, returnId, ["requested"], "approved");
    return { id: returnId };
  }, { action: "cm.return.approve", matches: (stored, _body, c) => stored.id === c.req.param("returnId") }));
  app.post(`${org}/returns/:returnId/decline`, write("cm.return.decline", async (orgId, body, c) => {
    const returnId = id(c, "returnId");
    await returnIn(orgId, returnId, ["requested"], "declined");
    const decline = parseDeclineBody(body);
    return { id: returnId, declineReason: decline.reason, declineNote: decline.note };
  }));
  app.post(`${org}/returns/:returnId/receive`, write("cm.return.receive", async (orgId, body, c) => {
    const returnId = id(c, "returnId");
    await returnIn(orgId, returnId, ["open"], "received");
    return { id: returnId, expectedVersion: version(c, body), returnLineItems: parseItems(body.returnLineItems) };
  }));
  app.post(`${org}/returns/:returnId/restock`, write("cm.return.restock", async (orgId, body, c) => {
    const returnId = id(c, "returnId");
    await returnIn(orgId, returnId, ["open"], "restocked");
    const locationId = body.locationId === undefined || body.locationId === null ? null : uuid(body.locationId, "locationId");
    return { id: returnId, expectedVersion: version(c, body), returnLineItems: parseItems(body.returnLineItems), locationId };
  }));
  // Older staff integrations omit the version. New confirmations bind to the version the operator saw.
  const transition = (action: ReturnTransition, from: ReturnStatus, verb: string) => write(action, async (orgId, body, c) => {
    const returnId = id(c, "returnId");
    const ret = await returnIn(orgId, returnId, [from], verb);
    const supplied = body.expectedVersion !== undefined || c.req.query("expectedVersion") !== undefined;
    const expectedVersion = supplied ? version(c, body) : ret.version;
    if (expectedVersion !== ret.version) throw new UserError(409, "Version conflict. This return changed. Read it again.", { field: "expectedVersion" });
    return { id: returnId, expectedVersion };
  }, {
    action,
    matches: (stored, body, c) => stored.id === c.req.param("returnId") &&
      ((body.expectedVersion === undefined && c.req.query("expectedVersion") === undefined) || stored.expectedVersion === version(c, body)),
  });
  app.post(`${org}/returns/:returnId/close`, transition("cm.return.close", "open", "closed"));
  app.post(`${org}/returns/:returnId/cancel`, transition("cm.return.cancel", "open", "canceled"));
  app.post(`${org}/returns/:returnId/reopen`, transition("cm.return.reopen", "closed", "reopened"));
  app.post(`${org}/returns/:returnId/shipping-label`, write("cm.shipping_label.buy", async (orgId, body, c) => {
    const returnId = id(c, "returnId");
    // The return's status is checked by the purchase (src/fulfillment/labels.ts): a requested or open return gets new postage (else 409
    // RETURN_NOT_OPEN), and a label already pending or unreadable is settled even after the return closed, so it can be voided.
    const ret = await loadReturn(db, orgId, returnId);
    return buyInput({ ...body, orderId: ret.orderId, direction: "return", returnId });
  }));

  // Settle an exchange's positive price difference via Stripe (saved payment method or payment link),
  // or negative difference via governed `cm.payment.refund`.
  app.post(`${org}/returns/:returnId/settle`, writeFor(["cm.return.settle_exchange", "cm.payment.refund"], async (orgId, body, c) => {
    const d: ReturnDetail = await returnDetail(db, orgId, id(c, "returnId"));
    if (d.ret.status !== "open" && d.ret.status !== "closed") {
      throw new UserError(409, `this return is ${d.ret.status}: only an approved return can be settled`);
    }
    const mode = parseSettleMode(body.mode);
    if (d.ret.netDifferenceMinor > 0n) {
      // Idempotency replay for settle_exchange: return the original params so governance replays the stored result.
      const key = c.req.header("idempotency-key");
      if (key) {
        const [prior] = await db.select({ params: govRequests.params }).from(govRequests).where(and(
          eq(govRequests.orgId, orgId), eq(govRequests.action, "cm.return.settle_exchange"),
          eq(govRequests.requesterId, credentialOf(c).actor.id), eq(govRequests.idempotencyKey, key),
        ));
        const old = prior?.params as { returnId?: string; amountMinor?: number } | undefined;
        if (old && old.returnId === d.ret.id) return { action: "cm.return.settle_exchange", params: old as never };
      }
      // Charges and payment links already open count (the settlement rows), and so do requests still waiting to start.
      const open = outstandingExchangeChargeMinor(d);
      const waiting = await waitingExchangeChargeMinor(db, orgId, d.ret.id);
      const owed = open > waiting ? open - waiting : 0n;
      if (owed <= 0n) throw new UserError(409, "Exchange balance has already been charged, or a charge, a payment link or a request that waits for approval already covers it");
      let amount = owed;
      if (body.amountMinor !== undefined) {
        if (typeof body.amountMinor !== "number" || !Number.isSafeInteger(body.amountMinor) || body.amountMinor < 1) {
          throw new UserError(400, "amountMinor must be a whole number of at least 1", { field: "amountMinor" });
        }
        if (BigInt(body.amountMinor) > owed) {
          throw new UserError(409, `at most ${owed} (minor units) is owed on this exchange, not ${body.amountMinor}`, { field: "amountMinor" });
        }
        amount = BigInt(body.amountMinor);
      }
      return { action: "cm.return.settle_exchange", params: { returnId: d.ret.id, amountMinor: Number(amount), mode } };
    }

    if (d.ret.netDifferenceMinor < 0n) {
      const key = c.req.header("idempotency-key");
      if (key) {
        const [prior] = await db.select({ params: govRequests.params }).from(govRequests).where(and(
          eq(govRequests.orgId, orgId), eq(govRequests.action, "cm.payment.refund"),
          eq(govRequests.requesterId, credentialOf(c).actor.id), eq(govRequests.idempotencyKey, key),
        ));
        const old = prior?.params as { returnId?: string; amountMinor?: number } | undefined;
        if (old && old.returnId === d.ret.id) {
          if (body.amountMinor !== undefined && body.amountMinor !== old.amountMinor) {
            throw new UserError(409, `this Idempotency-Key was used for a refund of ${old.amountMinor} (minor units), not ${String(body.amountMinor)}`, { field: "amountMinor" });
          }
          return { action: "cm.payment.refund", params: old as never };
        }
      }
      const { refundableMinor, receivedValueMinor } = await refundableOf(db, orgId, d);
      if (refundableMinor <= 0n) {
        throw new UserError(409, receivedValueMinor === 0n ? "nothing has been received on this return yet: receive items before refunding the difference" : "the exchange refund difference has already been refunded or asked for");
      }
      let amount = refundableMinor;
      if (body.amountMinor !== undefined) {
        if (typeof body.amountMinor !== "number" || !Number.isSafeInteger(body.amountMinor) || body.amountMinor < 1) {
          throw new UserError(400, "amountMinor must be a whole number of at least 1", { field: "amountMinor" });
        }
        if (BigInt(body.amountMinor) > refundableMinor) {
          throw new UserError(409, `at most ${refundableMinor} (minor units) can be refunded on this exchange`, { field: "amountMinor" });
        }
        amount = BigInt(body.amountMinor);
      }
      const reason = noteOf(body.reason, "reason") ?? `Exchange refund · Return ${returnName(d.order, d.ret)}`;
      const asked = { idOrNumber: d.order.id, amountMinor: Number(amount), reason, returnId: d.ret.id };
      try {
        await refuseReplacementCard(db, orgId, asked, mayReadPersonalData(credentialOf(c)));
        await checkRefund(db, orgId, asked);
      } catch (error) {
        if (error instanceof RefundError) throw new UserError(error.status === 502 ? 409 : error.status, error.message, error.status === 403 ? { code: "ACCESS_DENIED" } : {});
        throw error;
      }
      return { action: "cm.payment.refund", params: asked };
    }

    throw new UserError(409, "This exchange is an even swap with no price difference to settle");
  }));

  // The refund: what arrived is worth (less fees and exchange items), less the refund requests already made for this return. `amountMinor` may ask for less, never more.
  app.post(`${org}/returns/:returnId/refund`, write("cm.payment.refund", async (orgId, body, c) => {
    const d: ReturnDetail = await returnDetail(db, orgId, id(c, "returnId"));
    const key = c.req.header("idempotency-key");
    if (key) {
      const [prior] = await db.select({ params: govRequests.params }).from(govRequests).where(and(
        eq(govRequests.orgId, orgId), eq(govRequests.action, "cm.payment.refund"), eq(govRequests.requesterId, credentialOf(c).actor.id), eq(govRequests.idempotencyKey, key)));
      const old = prior?.params as { returnId?: string; amountMinor: number } | undefined;
      if (old && old.returnId === d.ret.id) {
        if (body.amountMinor !== undefined && body.amountMinor !== old.amountMinor) throw new UserError(409, `this Idempotency-Key was used for a refund of ${old.amountMinor} (minor units), not ${String(body.amountMinor)}`, { field: "amountMinor" });
        return old;
      }
    }
    if (d.ret.status !== "open" && d.ret.status !== "closed") throw new UserError(409, `this return is ${d.ret.status}: only an approved return can be refunded`);
    const { refundableMinor, receivedValueMinor, exchangeHeldMinor } = await refundableOf(db, orgId, d);
    if (refundableMinor <= 0n) {
      throw new UserError(409, receivedValueMinor === 0n && exchangeHeldMinor > 0n
        ? "nothing is left to refund for the items received on this return: the exchange that added them holds no money for them (its original item has not arrived and no balance was paid, or what it held is already refunded or moved into another exchange)"
        : receivedValueMinor === 0n ? "nothing has been received on this return yet: refund what arrived" : "everything received on this return has already been refunded or asked for");
    }
    let amount = refundableMinor;
    if (body.amountMinor !== undefined) {
      if (typeof body.amountMinor !== "number" || !Number.isSafeInteger(body.amountMinor) || body.amountMinor < 1) throw new UserError(400, "amountMinor must be a whole number of at least 1");
      if (BigInt(body.amountMinor) > refundableMinor) throw new UserError(409, `at most ${refundableMinor} (minor units) can be refunded on this return, not ${body.amountMinor}`);
      amount = BigInt(body.amountMinor);
    }
    const reason = noteOf(body.reason, "reason") ?? `Return ${returnName(d.order, d.ret)}`;
    if (reason.length > 500) throw new UserError(400, "reason may be at most 500 characters");
    const asked = { idOrNumber: d.order.id, amountMinor: Number(amount), reason, returnId: d.ret.id };
    try {
      await refuseReplacementCard(db, orgId, asked, mayReadPersonalData(credentialOf(c)));
      await checkRefund(db, orgId, asked);
    } catch (error) {
      if (error instanceof RefundError) throw new UserError(error.status === 502 ? 409 : error.status, error.message, error.status === 403 ? { code: "ACCESS_DENIED" } : {});
      throw error;
    }
    return { ...asked, currency: d.order.currency };
  }));

  app.get(`${org}/orders/:idOrNumber/returns`, read(async (_db, orgId, c) => ({ returns: await listReturns(db, orgId, { orderId: (await orderOf(orgId, c.req.param("idOrNumber") ?? "")).id, limit: 100 }) })));
  app.get(`${org}/returns`, read(async (_db, orgId, c) => {
    const status = c.req.query("status");
    if (status !== undefined && !STATUSES.includes(status.toLowerCase() as ReturnStatus)) throw new UserError(400, `status must be one of ${STATUSES.join(", ")}`);
    const { limit, after } = pageArgs(c);
    const { items, pageInfo } = pageOf(await listReturns(db, orgId, { status: status?.toLowerCase() as ReturnStatus | undefined, limit: limit + 1, after }), limit);
    return { returns: items, pageInfo };
  }));
  app.get(`${org}/returns/:returnId`, read(async (_db, orgId, c) => {
    const d = await returnDetail(db, orgId, id(c, "returnId"));
    const refund = await refundableOf(db, orgId, d);
    return presentReturn(d, {
      refund: {
        receivedValueMinor: String(refund.receivedValueMinor),
        restockingFeeMinor: String(refund.restockingFeeMinor),
        returnShippingFeeMinor: String(refund.returnShippingFeeMinor),
        exchangeTotalMinor: String(refund.exchangeTotalMinor),
        netReceivedValueMinor: String(refund.netReceivedValueMinor),
        requestedMinor: String(refund.requestedMinor),
        refundableMinor: String(refund.refundableMinor),
        currency: d.order.currency,
        requests: refund.requests.map((r) => ({ requestId: r.requestId, status: r.status, amountMinor: String(r.amountMinor), createdAt: r.createdAt })),
      },
    });
  }));
}
