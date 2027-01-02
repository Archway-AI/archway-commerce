// GET /admin/v1/orgs/:orgId/orders and /orders/:idOrNumber. Mounted by adminRoutes after its authentication, so whoever it lets in may read.
// Read-only, except the two governed actions: ending a hold (cm.order.release_hold) and a refund (cm.payment.refund). Those ask the governance
// port first (see src/governance/port.ts) and answer 202 when a person has to approve.
import { and, eq } from "drizzle-orm";
import { govRequests, orders } from "../db/schema.ts";
import { Hono } from "hono";
import { withReadOnlyOrgTx } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { uuid, WriteError } from "../admin/input.ts";
import { credentialOf } from "../governance/auth.ts";
import { mayReadPersonalData } from "../governance/pii.ts";
import { priorByKey } from "../governance/ledger.ts";
import { actorFor, governedRoute, idempotencyKeyOf, respond } from "../governance/http.ts";
import { respondError } from "../http/errors.ts";
import { MAX_ADMIN_BODY_BYTES, readBounded } from "../http/query-budget.ts";
import { paramsDigest } from "../governance/canonical.ts";
import type { GovRuntime } from "../governance/run.ts";
import { HoldError, orderRefMatch, parseHoldBody } from "./holds.ts";
import { orderRefKey, orderRefKeys } from "./order-ref.ts";
import { countOpenUnfulfilledOrders, getOrder, listOrders, orderListFilters, OrderQueryError, parseLimit, parseWhen, summarizeOrders } from "./queries.ts";
import { buildRefundParams, checkRefund, parseRefundBody, parseStoredRefundParams, parseSuggestBody, parseSuggestQuery, RefundError, refundPlansForOrder, refuseReplacementCard, suggestRefund } from "./refund.ts";

export function orderApiRoutes(db: Db, rt: GovRuntime): Hono {
  const app = new Hono();
  const orgOf = (raw: string) => uuid(raw, "orgId");
  /**
   * What a planner stores as the order a request is about: the order's id, whatever the person typed (a number, a number with zeros in front, a legacy id, an
   * upper-case UUID), as the return routes do. Erasure and the refund hold read the stored reference, so one spelling of it is one place to look. A request
   * stored before this, in the form as typed, keeps it when the same Idempotency-Key asks again (the replay must match what was stored). An order that is not
   * found keeps the text as typed: the action refuses it as before.
   */
  const orderRefToStore = async (orgId: string, typed: string, storedBefore?: unknown): Promise<string> => {
    // The same reference as the stored one is the same order: no lookup needed.
    if (typeof storedBefore === "string" && orderRefKey(storedBefore) === orderRefKey(typed)) return storedBefore;
    const match = orderRefMatch(typed);
    if (!match) return typed;
    const [order] = await db.select({ id: orders.id, number: orders.number, legacyId: orders.legacyId }).from(orders).where(and(eq(orders.orgId, orgId), match)).limit(1);
    if (!order) return typed;
    if (typeof storedBefore === "string" && orderRefKeys(order).includes(orderRefKey(storedBefore))) return storedBefore;
    return order.id;
  };

  app.get("/admin/v1/orgs/:orgId/orders", async (c) => {
    try {
      const orgId = orgOf(c.req.param("orgId"));
      const q = (name: string) => c.req.query(name);
      const filters = {
        ...orderListFilters(q, mayReadPersonalData(credentialOf(c))), limit: parseLimit(q("limit")), cursor: q("cursor"),
      };
      const result = await withReadOnlyOrgTx(db, orgId, () => listOrders(db, orgId, filters));
      return c.json({ orders: result.orders, pageInfo: { hasNextPage: result.nextCursor !== null, nextCursor: result.nextCursor } });
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  });

  app.get("/admin/v1/orgs/:orgId/orders/summary", async (c) => {
    try {
      const orgId = orgOf(c.req.param("orgId"));
      const q = (name: string) => c.req.query(name);
      const opts = {
        createdMin: parseWhen(q("created_at_min"), "created_at_min"),
        createdMax: parseWhen(q("created_at_max"), "created_at_max", "max"),
      };
      const fields = q("fields")?.trim();
      if (fields === "open_unfulfilled") {
        return c.json(await withReadOnlyOrgTx(db, orgId, () => countOpenUnfulfilledOrders(db, orgId, opts)));
      }
      if (fields) {
        throw new OrderQueryError(400, "fields must be open_unfulfilled");
      }
      return c.json(await withReadOnlyOrgTx(db, orgId, () => summarizeOrders(db, orgId, opts)));
    } catch (error) {
      if (error instanceof OrderQueryError) return c.json({ error: error.message }, error.status);
      throw error;
    }
  });

  app.get("/admin/v1/orgs/:orgId/orders/:idOrNumber", async (c) => {
    try {
      const orgId = orgOf(c.req.param("orgId"));
      const ref = c.req.param("idOrNumber");
      return c.json(await withReadOnlyOrgTx(db, orgId, async () => {
        const detail = await getOrder(db, orgId, ref, { includeLineImages: true });
        const refundPlans = await refundPlansForOrder(db, orgId, detail.order.id);
        return { ...detail, refundPlans };
      }));
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  });

  // Ends a hold: {"resolution": "released" | "refunded", "by"?: "note", "note": "why"}. See holds.ts for what each does.
  const releaseHold = "cm.order.release_hold";
  app.post("/admin/v1/orgs/:orgId/orders/:idOrNumber/hold", governedRoute(rt, [releaseHold], async (c, run) => {
    try {
      const orgId = orgOf(c.req.param("orgId") ?? "");
      const actor = { ...actorFor(rt, c), orgId };
      const rawText = await readBounded(c.req.raw, MAX_ADMIN_BODY_BYTES);
      if (rawText === null) throw new WriteError(413, `the request body is too large (the limit is ${MAX_ADMIN_BODY_BYTES} bytes)`);
      let body: unknown;
      try { body = JSON.parse(rawText); } catch { throw new HoldError(400, "the body must be JSON"); }
      const parsed = parseHoldBody(body);
      const typed = c.req.param("idOrNumber") ?? "";
      const [prior] = c.req.header("idempotency-key") ? await db.select({ params: govRequests.params }).from(govRequests).where(and(
        eq(govRequests.orgId, orgId), eq(govRequests.requesterId, actor.id), eq(govRequests.action, releaseHold), eq(govRequests.idempotencyKey, idempotencyKeyOf(c)))) : [];
      const params = {
        idOrNumber: await orderRefToStore(orgId, typed, (prior?.params as Record<string, unknown> | undefined)?.idOrNumber),
        resolution: parsed.resolution, note: parsed.note, ...(parsed.by !== undefined ? { by: parsed.by } : {}),
      };
      return respond(c, await run({ action: releaseHold, params, actor, idempotencyKey: idempotencyKeyOf(c) }));
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  }));

  // Read-only suggestedRefund preview (Shopify order.suggestedRefund): GET (query params) and POST (JSON body).
  app.get("/admin/v1/orgs/:orgId/orders/:idOrNumber/refunds/suggest", async (c) => {
    try {
      const orgId = orgOf(c.req.param("orgId") ?? "");
      const input = parseSuggestQuery(new URL(c.req.url).searchParams);
      return c.json(await suggestRefund(db, orgId, c.req.param("idOrNumber") ?? "", input));
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  });

  app.post("/admin/v1/orgs/:orgId/orders/:idOrNumber/refunds/suggest", async (c) => {
    try {
      const orgId = orgOf(c.req.param("orgId") ?? "");
      const rawText = await readBounded(c.req.raw, MAX_ADMIN_BODY_BYTES);
      if (rawText === null) throw new WriteError(413, `the request body is too large (the limit is ${MAX_ADMIN_BODY_BYTES} bytes)`);
      let body: unknown = {};
      if (rawText.trim()) {
        try { body = JSON.parse(rawText); } catch { throw new RefundError(400, "the body must be JSON"); }
      }
      const input = parseSuggestBody(body);
      return c.json(await suggestRefund(db, orgId, c.req.param("idOrNumber") ?? "", input));
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  });

  // Refunds part or all of an order's captured money: amount-only (`{amountMinor, reason}`) or Shopify RefundInput (`refundLineItems`,
  // `shipping`, `transactions`, `note`, `notify`, `currency`). The Idempotency-Key header makes a repeated call one refund.
  const refund = "cm.payment.refund";
  app.post("/admin/v1/orgs/:orgId/orders/:idOrNumber/refunds", governedRoute(rt, [refund], async (c, run) => {
    try {
      const orgId = orgOf(c.req.param("orgId") ?? "");
      const actor = { ...actorFor(rt, c), orgId };
      const rawText = await readBounded(c.req.raw, MAX_ADMIN_BODY_BYTES);
      if (rawText === null) throw new WriteError(413, `the request body is too large (the limit is ${MAX_ADMIN_BODY_BYTES} bytes)`);
      let body: unknown;
      try { body = JSON.parse(rawText); } catch { throw new RefundError(400, "the body must be JSON"); }
      const parsed = parseRefundBody(body);
      const idOrNumber = c.req.param("idOrNumber") ?? "";
      const idempotencyKey = idempotencyKeyOf(c);
      // A key that already made a request is a replay, from anyone of the shop: the refund it made may have used the order up, so the check below
      // would refuse it. Governance checks a replay's parameters against the original request and answers with its stored result.
      const prior = c.req.header("idempotency-key") ? await priorByKey(db, orgId, idempotencyKey) : undefined;
      let params: Record<string, unknown>;
      if (!prior) {
        await refuseReplacementCard(db, orgId, { idOrNumber, ...parsed }, mayReadPersonalData(credentialOf(c)));
        const checked = await checkRefund(db, orgId, { idOrNumber, ...parsed });
        params = buildRefundParams(checked.order.id, parsed, checked.amountMinor, checked.order.currency);
      } else {
        const old = prior.params as Record<string, unknown>;
        const currency = parsed.currency ?? (typeof old.currency === "string" ? old.currency : undefined);
        const amountMinor = parsed.amountMinor ?? (typeof old.amountMinor === "number" ? old.amountMinor : undefined);
        params = buildRefundParams(await orderRefToStore(orgId, idOrNumber, old.idOrNumber), parsed, amountMinor, currency);
        if (Array.isArray(old.lineItems)) {
          const original = parseStoredRefundParams(old);
          const normalized = buildRefundParams(original.idOrNumber, original, original.approvedAmountMinor, original.currency);
          if (paramsDigest(params) === paramsDigest(normalized)) params = old;
        }
      }
      return respond(c, await run({ action: refund, params, actor, idempotencyKey }));
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  }));

  return app;
}
