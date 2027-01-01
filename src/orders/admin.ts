// Admin routes of orders and fulfilment, under /admin/v1/orgs/:orgId. Each write is one governed action (src/governance/actions.ts): the route's
// planner checks the request and names the action, and the executor in executors.ts runs it in one transaction. The reads need no action.
//
//   POST   orders/:order/fulfillments        cm.fulfillment.create   {lines?, locationId?, trackingCompany?, trackingNumber?, trackingUrl?, notifyCustomer?, provider?}
//   GET    orders/:order/invoice              printable invoice (?format=html|json|pdf, ?orders=1002,1003 adds orders)
//   GET    orders/:order/packing-slip         what is left to ship, the address and the note, for printing
//   GET    orders/:order/fulfillments, orders/:order/fulfillment-orders, orders/:order/edits
//   PATCH  fulfillments/:id                  cm.fulfillment.update   {expectedVersion, trackingCompany?, trackingNumber?, trackingUrl?, shipmentStatus?, notifyCustomer?}
//   POST   fulfillments/:id/cancel           cm.fulfillment.cancel   {expectedVersion}
//   PATCH  orders/:order                     cm.order.update         {note?, tags? | addTags?, removeTags?, expectedVersion?}
//   POST   orders/:order/close, /open       cm.order.close, cm.order.open   (Shopify orderClose / orderOpen; no body)
//   POST   orders/:order/edits               cm.order.edit           {by, note?, changes: [{op: add|set_quantity|remove, ...}]}
//   POST   orders/:order/cancel              cm.order.cancel         {reason, restock, by?, note?}
//   GET/POST draft-orders, GET/PATCH/DELETE draft-orders/:id, POST draft-orders/:id/complete (cm.draft_order.create|update|delete|complete)
//   Staged order edits (Shopify's orderEditBegin ... orderEditCommit). The body fields are Shopify's: quantity, allowDuplicates, restock, discount {description,
//   fixedValue {amount,currencyCode} | percentValue}, price {amount,currencyCode}, notifyCustomer, staffNote.
//   POST   orders/:order/edit-sessions                          cm.order_edit.begin          {by?}
//   GET    orders/:order/edit-sessions                          the open edit of the order, if any
//   GET    edit-sessions/:session                               the calculated order
//   POST   edit-sessions/:session/variants                      cm.order_edit.add_variant    {variantId, quantity, allowDuplicates?}
//   POST   edit-sessions/:session/custom-items                  cm.order_edit.add_custom_item {title, price, quantity, requiresShipping?}
//   PUT    edit-sessions/:session/line-items/:line/quantity     cm.order_edit.set_quantity   {quantity, restock?}
//   POST   edit-sessions/:session/line-items/:line/discounts    cm.order_edit.add_discount   {discount}
//   DELETE edit-sessions/:session/discounts/:discount           cm.order_edit.remove_discount
//   POST   edit-sessions/:session/commit                        cm.order_edit.commit         {notifyCustomer?, staffNote?, collectBalance?: payment_link|later, by?}
//   POST   edit-sessions/:session/recalculate-tax               cm.order_edit.recalculate_tax  ask Stripe Tax again (the way out of a pending tax)
//   POST   edit-sessions/:session/discard                       cm.order_edit.discard
//   POST   order-edits/:edit/payment-link, /mark-paid           cm.order_edit.send_payment_link, cm.order_edit.mark_paid {by?}
//   GET    orders/:order/risk                                   the newest risk assessment and the history; POST orders/:order/risk/assess  cm.order.assess_risk
// `:order` is the order's number, its uuid or its legacy id.
import type { Hono } from "hono";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import type { AdminKit } from "../admin/kit.ts";
import { assertKnownKeys, readers, uuid, WriteError } from "../admin/input.ts";
import { withReadOnlyOrgTx } from "../db/client.ts";
import { draftOrders, fulfillmentEvents, fulfillments, orderEditSessions, orderEdits, orderRiskAssessments, orders, shops } from "../db/schema.ts";
import { eventView } from "../fulfillment/events.ts";
import { createInput, updateInput } from "../fulfillment/service.ts";
import { waiveGateInput } from "../landed-cost/gate-actions.ts";
import { cancelInput } from "./cancel.ts";
import { credentialOf } from "../governance/auth.ts";
import { canonicalJson } from "../governance/canonical.ts";
import type { Params } from "../governance/port.ts";
import { findOrder, obj, refuseImported, str } from "./common.ts";
import { pendingPaymentInput, draftInput, getDraft, listDrafts, resolveDraftReferences, shopifyDraftBody } from "./drafts.ts";
import { editInput } from "./edit.ts";
import { listPostPurchaseOffers } from "../checkout/post-purchase.ts";
import { outstanding } from "./edit-balance.ts";
import { paymentSchedulesOf } from "./deferred-balance.ts";
import { addCustomInput, addDiscountInput, addShippingLineInput, addVariantInput, beginInput, commitInput, editCommitTerms, getSession, sessionView, setQuantityInput, updateShippingLineInput } from "./edit-session.ts";
import { assessmentView } from "./risk.ts";
import { getOrderFulfillmentEligibility } from "./fulfillment-eligibility.ts";
import { pageCsp } from "../fulfillment/packing-slip.ts";
import { mayReadPersonalData } from "../governance/pii.ts";
import { textPdf } from "../pdf.ts";
import { invoiceHtml, invoicesOf, invoiceText } from "./invoice.ts";
import { packingSlip } from "./packing-slip.ts";
import { updateOrderInput } from "./update.ts";
import { editsOf, fulfillmentOrdersOf, fulfillmentView, fulfillmentsOf } from "./views.ts";

export function registerOrderAdminRoutes(app: Hono, kit: AdminKit): void {
  const { db, org, write, read, id } = kit;
  const ref = (c: Parameters<typeof kit.id>[0]) => c.req.param("idOrNumber") ?? "";

  // ---- fulfilments ----
  app.post(`${org}/orders/:idOrNumber/fulfillments`, write("cm.fulfillment.create", async (orgId, body, c) => {
    createInput(body);
    const order = await findOrder(db, orgId, ref(c));
    return { idOrNumber: order.id, body };
  }));
  app.get(`${org}/orders/:idOrNumber/fulfillments`, read((_db, orgId, c) => {
    const includeEventsRaw = c.req.query("includeEvents");
    if (includeEventsRaw !== undefined && includeEventsRaw !== "" && includeEventsRaw !== "true" && includeEventsRaw !== "false") {
      throw new WriteError(400, "includeEvents must be true or false");
    }
    const includeEvents = includeEventsRaw === "true";
    return withReadOnlyOrgTx(db, orgId, async () => {
      const order = await findOrder(db, orgId, ref(c));
      const rows = await fulfillmentsOf(db, orgId, order.id);
      if (!includeEvents) return { fulfillments: rows };
      if (!rows.length) return { fulfillments: [] };
      const eventRows = await db.select().from(fulfillmentEvents)
        .where(and(
          eq(fulfillmentEvents.orgId, orgId),
          eq(fulfillmentEvents.orderId, order.id),
          inArray(fulfillmentEvents.fulfillmentId, rows.map((f) => f.id)),
        ))
        .orderBy(asc(fulfillmentEvents.happenedAt), asc(fulfillmentEvents.createdAt), asc(fulfillmentEvents.id));
      const byFulfillment = Map.groupBy(eventRows, (e) => e.fulfillmentId);
      return {
        fulfillments: rows.map((f) => ({
          ...f,
          events: (byFulfillment.get(f.id) ?? []).map(eventView),
        })),
      };
    });
  }));
  // The one-click post-purchase offers a shopper took on the order (src/checkout/post-purchase.ts): read-only, oldest first.
  app.get(`${org}/orders/:idOrNumber/post-purchase-offers`, read((_db, orgId, c) => withReadOnlyOrgTx(db, orgId, async () => ({
    postPurchaseOffers: await listPostPurchaseOffers(db, orgId, (await findOrder(db, orgId, ref(c))).id),
  }))));
  app.get(`${org}/orders/:idOrNumber/fulfillment-orders`, read((_db, orgId, c) => withReadOnlyOrgTx(db, orgId, async () => {
    const order = await findOrder(db, orgId, ref(c));
    return { fulfillmentOrders: await fulfillmentOrdersOf(db, orgId, order) };
  })));
  app.get(`${org}/orders/:idOrNumber/fulfillment-eligibility`, read(async (_db, orgId, c) => {
    const credential = credentialOf(c);
    if (credential.app && !credential.app.scopes.has("read_orders")) {
      throw new WriteError(403, "Reading fulfillment eligibility requires read_orders");
    }
    return getOrderFulfillmentEligibility(db, orgId, ref(c));
  }));
  app.get(`${org}/orders/:idOrNumber/packing-slip`, read((_db, orgId, c) => withReadOnlyOrgTx(db, orgId, async () => packingSlip(db, orgId, (await findOrder(db, orgId, ref(c))).id))));
  app.get(`${org}/orders/:idOrNumber/invoice`, async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Content-Security-Policy", pageCsp(kit.mediaOrigins));
    const format = c.req.query("format") ?? "html";
    const result = await read(async (db, orgId, c) => {
      const credential = credentialOf(c);
      if (credential.app && !credential.app.scopes.has("read_orders")) throw new WriteError(403, "Reading invoices requires read_orders");
      if (!["html", "json", "pdf"].includes(format)) throw new WriteError(400, "Unknown invoice format");
      const pii = mayReadPersonalData(credential);
      if (!pii && format !== "json") throw new WriteError(403, "Printing invoices requires customer_pii");
      const extra = (c.req.query("orders") ?? "").split(",").map((r) => r.trim()).filter(Boolean);
      const invoices = await invoicesOf(db, orgId, [ref(c), ...extra], pii, kit.mediaOrigins);
      return format === "json" && !extra.length ? { invoice: invoices[0] } : { invoices };
    })(c);
    if (format === "json" || result.status !== 200) return result;
    const { invoices } = await result.json() as { invoices: Awaited<ReturnType<typeof invoicesOf>> };
    if (format === "html") return c.html(invoiceHtml(invoices));
    c.header("Content-Type", "application/pdf");
    c.header("Content-Disposition", 'inline; filename="invoice.pdf"');
    return c.body(new Uint8Array(textPdf(invoices.map(invoiceText))));
  });
  app.get(`${org}/orders/:idOrNumber/edits`, read((_db, orgId, c) => withReadOnlyOrgTx(db, orgId, async () => ({ edits: await editsOf(db, orgId, (await findOrder(db, orgId, ref(c))).id) }))));
  app.get(`${org}/fulfillments/:fulfillmentId`, read(async (_db, orgId, c) => {
    const [f] = await db.select().from(fulfillments).where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.id, id(c, "fulfillmentId"))));
    if (!f) throw new WriteError(404, "fulfillment not found");
    return { fulfillment: (await fulfillmentsOf(db, orgId, f.orderId)).find((x) => x.id === f.id) ?? fulfillmentView(f) };
  }));
  app.patch(`${org}/fulfillments/:fulfillmentId`, write("cm.fulfillment.update", async (_orgId, body, c) => {
    updateInput(body);
    return { id: id(c, "fulfillmentId"), expectedVersion: kit.version(c, body), body };
  }));
  app.post(`${org}/fulfillments/:fulfillmentId/cancel`, write("cm.fulfillment.cancel", async (_orgId, body, c) => ({ id: id(c, "fulfillmentId"), expectedVersion: kit.version(c, body) })));

  // ---- orders ----
  app.patch(`${org}/orders/:idOrNumber`, write("cm.order.update", async (orgId, body, c) => {
    updateOrderInput(body);
    const order = await findOrder(db, orgId, ref(c));
    const given = body.expectedVersion ?? c.req.query("expectedVersion");
    return { idOrNumber: order.id, body, ...(given === undefined ? {} : { expectedVersion: kit.version(c, body) }) };
  }));
  // A pre-order's remaining balance (src/orders/deferred-balance.ts): its schedules, and collecting one now.
  app.get(`${org}/orders/:idOrNumber/payment-schedules`, read(async (_db, orgId, c) => paymentSchedulesOf(db, await findOrder(db, orgId, ref(c)))));
  app.post(`${org}/orders/:idOrNumber/collect-balance`, write("cm.order.collect_balance", async (orgId, body, c) => {
    assertKnownKeys(body, ["scheduleId"]);
    const order = await findOrder(db, orgId, ref(c));
    refuseImported(order);
    return { idOrNumber: order.id, ...(body.scheduleId === undefined || body.scheduleId === null ? {} : { scheduleId: uuid(body.scheduleId, "scheduleId") }) };
  }));
  app.post(`${org}/orders/:idOrNumber/close`, write("cm.order.close", async (orgId, _body, c) => ({ idOrNumber: (await findOrder(db, orgId, ref(c))).id })));
  app.post(`${org}/orders/:idOrNumber/open`, write("cm.order.open", async (orgId, _body, c) => ({ idOrNumber: (await findOrder(db, orgId, ref(c))).id })));
  app.post(`${org}/orders/:idOrNumber/status-links/revoke`, write("cm.order.revoke_status_links", async (orgId, _body, c) => ({ idOrNumber: (await findOrder(db, orgId, ref(c))).id })));
  app.post(`${org}/orders/:idOrNumber/edits`, write("cm.order.edit", async (orgId, body, c) => {
    editInput(body);
    return { idOrNumber: (await findOrder(db, orgId, ref(c))).id, body };
  }));
  app.post(`${org}/orders/:idOrNumber/cancel`, write("cm.order.cancel", async (orgId, body, c) => {
    cancelInput(body);
    const order = await findOrder(db, orgId, ref(c));
    if (order.status === "cancelled") throw new WriteError(409, `order #${order.number} is already cancelled`);
    return { idOrNumber: order.id, body };
  }, { action: "cm.order.cancel", matches: async (stored, body, c) => stored.idOrNumber === (await findOrder(db, c.req.param("orgId") ?? "", ref(c))).id && canonicalJson((stored.body ?? {}) as Params) === canonicalJson(body as Params) }));

  // ---- staged order edits ----
  const session = (c: Parameters<typeof kit.id>[0]) => id(c, "sessionId");
  app.post(`${org}/orders/:idOrNumber/edit-sessions`, write("cm.order_edit.begin", async (orgId, body, c) => {
    beginInput(body);
    return { idOrNumber: (await findOrder(db, orgId, ref(c))).id, body };
  }));
  // The edits still open on an order (at most one): how the Edit order screen finds the one it was left in.
  app.get(`${org}/orders/:idOrNumber/edit-sessions`, read((_db, orgId, c) => withReadOnlyOrgTx(db, orgId, async () => {
    const order = await findOrder(db, orgId, ref(c));
    const open = await db.select().from(orderEditSessions).where(and(eq(orderEditSessions.orgId, orgId), eq(orderEditSessions.orderId, order.id), eq(orderEditSessions.status, "open")));
    return { calculatedOrders: await Promise.all(open.map((s) => sessionView(db, order, s))) };
  })));
  app.get(`${org}/edit-sessions/:sessionId`, read(async (_db, orgId, c) => {
    const found = await getSession(db, orgId, session(c));
    return { calculatedOrder: await sessionView(db, found.order, found.session) };
  }));
  app.post(`${org}/edit-sessions/:sessionId/variants`, write("cm.order_edit.add_variant", async (_orgId, body, c) => { addVariantInput(body); return { id: session(c), body }; }));
  app.post(`${org}/edit-sessions/:sessionId/custom-items`, write("cm.order_edit.add_custom_item", async (_orgId, body, c) => { addCustomInput(body); return { id: session(c), body }; }));
  app.put(`${org}/edit-sessions/:sessionId/line-items/:lineId/quantity`, write("cm.order_edit.set_quantity", async (_orgId, body, c) => {
    setQuantityInput(body);
    return { id: session(c), lineId: id(c, "lineId"), body };
  }));
  app.post(`${org}/edit-sessions/:sessionId/line-items/:lineId/discounts`, write("cm.order_edit.add_discount", async (_orgId, body, c) => {
    addDiscountInput(body);
    return { id: session(c), lineId: id(c, "lineId"), body };
  }));
  app.delete(`${org}/edit-sessions/:sessionId/discounts/:discountId`, write("cm.order_edit.remove_discount", async (_orgId, _body, c) => ({ id: session(c), discountId: id(c, "discountId") })));
  app.post(`${org}/edit-sessions/:sessionId/shipping-lines`, write("cm.order_edit.add_shipping_line", async (_orgId, body, c) => {
    addShippingLineInput(body);
    return { id: session(c), body };
  }));
  app.patch(`${org}/edit-sessions/:sessionId/shipping-lines/:shippingLineId`, write("cm.order_edit.update_shipping_line", async (_orgId, body, c) => {
    updateShippingLineInput(body);
    return { id: session(c), shippingLineId: id(c, "shippingLineId"), body };
  }));
  app.delete(`${org}/edit-sessions/:sessionId/shipping-lines/:shippingLineId`, write("cm.order_edit.remove_shipping_line", async (_orgId, _body, c) => ({ id: session(c), shippingLineId: id(c, "shippingLineId") })));
  app.post(`${org}/edit-sessions/:sessionId/recalculate-tax`, write("cm.order_edit.recalculate_tax", async (_orgId, _body, c) => ({ id: session(c) })));
  app.post(`${org}/edit-sessions/:sessionId/discard`, write("cm.order_edit.discard", async (_orgId, _body, c) => ({ id: session(c) })));
  app.post(`${org}/edit-sessions/:sessionId/commit`, write("cm.order_edit.commit", async (orgId, body, c) => {
    commitInput(body);
    const { order, session: edit } = await getSession(db, orgId, session(c));
    return { id: edit.id, body, ...await editCommitTerms(db, order, edit) };
  }));
  app.post(`${org}/order-edits/:editId/payment-link`, write("cm.order_edit.send_payment_link", async (orgId, body, c) => {
    obj(body, "body");
    return { id: id(c, "editId"), owedMinor: await owedOfEdit(orgId, id(c, "editId")) };
  }));
  app.post(`${org}/order-edits/:editId/mark-paid`, write("cm.order_edit.mark_paid", async (orgId, body, c) => {
    obj(body, "body");
    return { id: id(c, "editId"), body, owedMinor: await owedOfEdit(orgId, id(c, "editId")) };
  }));
  async function owedOfEdit(orgId: string, editId: string): Promise<number> {
    const [edit] = await db.select({ orderId: orderEdits.orderId }).from(orderEdits).where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.id, editId)));
    if (!edit) throw new WriteError(404, "order edit not found");
    const [order] = await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, edit.orderId)));
    const owed = await outstanding(db, order);
    return Number(owed > 0n ? owed : 0n);
  }

  // ---- order risk ----
  app.get(`${org}/order-risk-settings`, read(async (_db, orgId) => {
    const [shop] = await db.select({ hold: shops.holdHighRiskOrders }).from(shops).where(eq(shops.orgId, orgId));
    return { holdHighRiskOrders: shop?.hold ?? true };
  }));
  app.put(`${org}/order-risk-settings`, write("cm.shop.set_risk_policy", async (_orgId, body) => {
    if (typeof body.holdHighRiskOrders !== "boolean") throw new WriteError(400, "holdHighRiskOrders must be true or false");
    return { body };
  }));
  app.get(`${org}/orders/:idOrNumber/risk`, read((_db, orgId, c) => withReadOnlyOrgTx(db, orgId, async () => {
    const order = await findOrder(db, orgId, ref(c));
    const history = await db.select().from(orderRiskAssessments).where(and(eq(orderRiskAssessments.orgId, orgId), eq(orderRiskAssessments.orderId, order.id)))
      .orderBy(desc(orderRiskAssessments.createdAt), desc(orderRiskAssessments.id));
    const latest = history[0] ?? null;
    return { riskLevel: order.riskLevel, assessment: latest && assessmentView(latest), history: history.map(assessmentView) };
  })));
  app.post(`${org}/orders/:idOrNumber/risk/assess`, write("cm.order.assess_risk", async (orgId, _body, c) => {
    const order = await findOrder(db, orgId, ref(c));
    refuseImported(order);
    return { idOrNumber: order.id };
  }));

  const authorizationOrderId = (c: Parameters<typeof kit.id>[0]) => {
    const credential = credentialOf(c);
    if (credential.sharedToken || credential.app || credential.actor.kind !== "person") throw new WriteError(403, "Only a person can capture or void an authorization");
    if (!c.req.header("idempotency-key")) throw new WriteError(400, "Idempotency-Key is required");
    return id(c, "orderId");
  };
  app.post(`${org}/orders/:orderId/capture`, write("cm.orders.capture", async (_orgId, body, c) => {
    assertKnownKeys(body, ["amountMinor"]);
    if (body.amountMinor !== undefined && readers.minor(body.amountMinor, "amountMinor") === 0n) throw new WriteError(400, "amountMinor must be positive");
    return { orderId: authorizationOrderId(c), ...body };
  }, { action: "cm.orders.capture", matches: (stored, body, c) =>
    canonicalJson(stored) === canonicalJson({ ...body, orderId: authorizationOrderId(c) } as Params) && !("orderId" in body) }));
  app.post(`${org}/orders/:orderId/void`, write("cm.orders.void", async (_orgId, body, c) => {
    assertKnownKeys(body, []);
    return { orderId: authorizationOrderId(c) };
  }, { action: "cm.orders.void", matches: (stored, body, c) => stored.orderId === authorizationOrderId(c) && Object.keys(body).length === 0 }));

  const gateOrderId = (c: Parameters<typeof kit.id>[0]) => {
    if (credentialOf(c).sharedToken) throw new WriteError(403, "Only a person can change a landed cost gate");
    return id(c, "orderId");
  };
  app.post(`${org}/orders/:orderId/landed-cost/waive`, write("cm.landed_cost.waive_gate", async (_orgId, body, c) => ({
    orderId: gateOrderId(c), body: waiveGateInput(body),
  })));
  app.post(`${org}/orders/:orderId/landed-cost/recommit`, write("cm.landed_cost.recommit", async (_orgId, body, c) => {
    assertKnownKeys(body, []);
    return { orderId: gateOrderId(c), body };
  }));

  app.post(`${org}/fraud-evaluations/:id/override`, write("cm.fraud.override_evaluation", async (_orgId, body, c) => {
    assertKnownKeys(body, ["reason"]);
    return { id: id(c, "id"), body: { reason: str(body.reason, "reason") } };
  }));

  // ---- draft orders ----
  app.get(`${org}/draft-orders`, read(async (_db, orgId, c) => {
    const tag = c.req.query("tag")?.trim() || undefined;
    return listDrafts(db, orgId, { tag });
  }));
  app.get(`${org}/draft-orders/:draftId`, read(async (_db, orgId, c) => getDraft(db, orgId, id(c, "draftId"))));
  // The body may follow Shopify's DraftOrderInput (lineItems, shippingLine, appliedDiscount, purchasingEntity) or the engine's own shape; the planner stores the engine shape.
  const shopCurrency = async (orgId: string) => {
    const [shop] = await db.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
    if (!shop) throw new WriteError(404, "shop not found");
    return shop.currency;
  };
  app.post(`${org}/draft-orders`, write("cm.draft_order.create", async (orgId, raw) => {
    const body = await resolveDraftReferences(db, orgId, shopifyDraftBody(raw, await shopCurrency(orgId)));
    draftInput(body, true);
    return { body };
  }));
  app.patch(`${org}/draft-orders/:draftId`, write("cm.draft_order.update", async (orgId, raw, c) => {
    const { expectedVersion: _v, ...rest } = raw;
    const body = await resolveDraftReferences(db, orgId, shopifyDraftBody(rest, await shopCurrency(orgId)));
    draftInput(body, false);
    return { id: id(c, "draftId"), expectedVersion: kit.version(c, raw), body };
  }));
  app.delete(`${org}/draft-orders/:draftId`, write("cm.draft_order.delete", async (_orgId, body, c) => ({ id: id(c, "draftId"), expectedVersion: kit.version(c, body) })));
  app.post(`${org}/draft-orders/:draftId/complete`, write("cm.draft_order.complete", async (orgId, body, c) => {
    obj(body, "body");
    const paymentPending = pendingPaymentInput(body.paymentPending);
    const draftId = id(c, "draftId");
    const [d] = await db.select({ totalMinor: draftOrders.totalMinor, status: draftOrders.status, currency: draftOrders.currency }).from(draftOrders).where(and(eq(draftOrders.orgId, orgId), eq(draftOrders.id, draftId)));
    if (!d) throw new WriteError(404, "draft order not found");
    return { id: draftId, expectedVersion: kit.version(c, body), totalMinor: Number(d.totalMinor), currency: d.currency, paymentPending };
  }));
}
