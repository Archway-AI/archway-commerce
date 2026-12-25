// Admin routes of fulfilment orders, under /admin/v1/orgs/:orgId. Each write is one governed action; the planner checks the request.
//
//   GET  fulfillment-orders/:id                        one fulfilment order
//   POST fulfillment-orders/:id/move                   cm.fulfillment_order.move          {newLocationId, fulfillmentOrderLineItems?, force?}
//   POST fulfillment-orders/:id/hold                   cm.fulfillment_order.hold          {reason, reasonNotes?, handle?, externalId?}
//   POST fulfillment-orders/:id/release-hold           cm.fulfillment_order.release_hold  {handle? | externalId?}
//   POST fulfillment-orders/:id/reschedule             cm.fulfillment_order.reschedule    {newFulfillAt}
//   GET  orders/:id/packing-slip.html                  printable slips, one per location packing part of the order (?fulfillmentOrderId= for one)
//   GET  packing-slips/print?orders=1001,1002          one printable page, one slip per order and location (up to 100 orders)
//   GET/PUT/DELETE packing-slip-template               cm.packing_slip_template.set | reset   {body, expectedVersion?}  (a person's: an agent key is refused, staff ask an owner)
//   GET/PUT locations/:id/local-delivery               cm.local_delivery.settings_set     {enabled?, instructions?, latitude?, longitude?}
//   POST locations/:id/local-delivery/zones            cm.local_delivery.zone_create      {name, kind, country, postcodes | radiusKm, priceMinor, minOrderMinor?}
//   PATCH/DELETE local-delivery/zones/:id              cm.local_delivery.zone_update | zone_delete
//   GET  fulfillments/:id/events                       the shipment events of a fulfilment
//   POST fulfillments/:id/events                       cm.fulfillment_event.create        FulfillmentEventInput {status, message?, happenedAt?, ...}
//   POST carriers/:carrier/events                      cm.fulfillment_event.create        {trackingNumber, events: [{externalId, status, ...}]}  (a carrier's push, through an integration holding an admin key)
//   POST fulfillments/sync-tracking                    cm.fulfillment.sync_tracking       {fulfillmentId?}  (polls the carrier adapters)
//   POST orders/:idOrNumber/shipping-labels/rates      a read: the shop's label provider's rates {direction?, fulfillmentId?, returnId?, packageId?, parcel?} -> {provider, reference, rates}
//   GET  orders/:idOrNumber/shipping-labels            the order's labels -> {labels, providerConfigured, provider}
//   POST orders/:idOrNumber/shipping-labels            cm.shipping_label.buy (direction outbound)  {rateId, shipmentId?} | {carrierCode, serviceCode}, fulfillmentId?, format?, packageId?, parcel?
//   POST shipping-labels/:labelId/void                 cm.shipping_label.void  (the return route is in src/returns/admin.ts)
//   POST shipping-labels/:labelId/adjustments          cm.shipping_label.record_adjustment  {amount (signed decimal), reason?, providerReference?, declaredWeightGrams?, actualWeightGrams?}
//   GET  shipping/ledger                               the label fee ledger, newest first {labelId?, entryType?, limit?} -> {entries}
import { and, eq, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { UserError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { fulfillmentOrders } from "../db/schema.ts";
import { credentialOf } from "../governance/auth.ts";
import { findOrder, uuidOf } from "../orders/common.ts";
import { carrierByCompany, CARRIERS } from "./carriers.ts";
import { eventInput, eventsOf, inboundInput } from "./events.ts";
import { holdInput, releaseInput, rescheduleInput } from "./holds.ts";
import { localDeliveryOf, settingsInput, zoneInput } from "./local-delivery.ts";
import { moveInput } from "./move.ts";
import { pageCsp, renderSlips, templateInput, templateOf } from "./packing-slip.ts";
import { readSnapshot, viewOf } from "./orders.ts";
import { buyInput, labelProviderOf, listOrderLabels, quoteInput, quoteOrderLabelRates } from "./labels.ts";
import { adjustmentBody, listLabelAdjustments, readLedger } from "./label-ledger.ts";
import type { RateOptions } from "./shop-ports.ts";
import { currentShopSettings } from "../shop/settings.ts";

/** `rateOptions`: test seams for the shop's label provider (local base URLs). */
export function registerFulfillmentOrderRoutes(app: Hono, kit: AdminKit, rateOptions?: RateOptions): void {
  const { db, org, write, read, id } = kit;
  // The template is markup that renders a customer's name, address and phone for staff: a person changes it, an agent or an app does not.
  const person = (c: Context) => {
    if (credentialOf(c).actor.kind !== "person") throw new UserError(403, "Only a person can change the packing slip template", { code: "ACCESS_DENIED" });
  };
  const plan = <T>(action: "cm.fulfillment_order.move" | "cm.fulfillment_order.hold" | "cm.fulfillment_order.release_hold" | "cm.fulfillment_order.reschedule", check: (body: Record<string, unknown>) => T) =>
    write(action, async (_orgId, body, c) => { check(body); return { id: id(c, "fulfillmentOrderId"), body }; });

  app.get(`${org}/fulfillment-orders/:fulfillmentOrderId`, read(async (_db, orgId, c) => {
    const [fo] = await db.select().from(fulfillmentOrders).where(and(eq(fulfillmentOrders.orgId, orgId), eq(fulfillmentOrders.id, id(c, "fulfillmentOrderId"))));
    if (!fo) throw new UserError(404, "fulfilment order not found", { field: "id", code: "FULFILLMENT_ORDER_NOT_FOUND" });
    const order = await findOrder(db, orgId, fo.orderId);
    const s = await readSnapshot(db, order);
    return { fulfillmentOrder: viewOf(s, s.fos.find((f) => f.id === fo.id) ?? fo) };
  }));
  app.get(`${org}/fulfillments/:fulfillmentId/events`, read(async (_db, orgId, c) => ({ events: await eventsOf(db, orgId, id(c, "fulfillmentId")) })));
  app.post(`${org}/fulfillments/:fulfillmentId/events`, write("cm.fulfillment_event.create", async (_orgId, body, c) => {
    eventInput(body);
    return { id: id(c, "fulfillmentId"), source: "manual", events: [body] };
  }));
  app.post(`${org}/carriers/:carrier/events`, write("cm.fulfillment_event.create", async (orgId, body, c) => {
    const carrier = carrierByCompany(c.req.param("carrier"));
    if (!carrier) throw new UserError(404, `unknown carrier: use one of ${CARRIERS.map((x) => x.key).join(", ")}`, { field: "carrier", code: "NOT_FOUND" });
    const input = inboundInput(body);
    const { rows } = await db.execute<{ id: string }>(sql`select id from base.cm__fulfillments where org_id = ${orgId} and status in ('pending','open','success')
      and upper(regexp_replace(tracking_number, '[[:space:]-]+', '', 'g')) = ${input.trackingNumber} order by created_at desc limit 2`);
    if (!rows.length) throw new UserError(404, "no shipping fulfilment has that tracking number", { field: "trackingNumber", code: "NOT_FOUND" });
    if (rows.length > 1) throw new UserError(409, "more than one shipping fulfilment has that tracking number: post to /fulfillments/:id/events instead", { field: "trackingNumber", code: "INVALID" });
    return { id: rows[0].id, source: carrier.key, events: (body.events as Record<string, unknown>[]) };
  }));
  app.post(`${org}/fulfillments/sync-tracking`, write("cm.fulfillment.sync_tracking", async (_orgId, body) => (body.fulfillmentId === undefined ? {} : { id: uuidOf(body.fulfillmentId, "fulfillmentId") })));
  // ---- packing slips ----
  const html = (run: Parameters<AdminKit["read"]>[0]) => async (c: Context) => {
    const res = await kit.read(run)(c);
    if (res.status !== 200) return res;
    c.header("Content-Security-Policy", pageCsp(kit.mediaOrigins));
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    return c.html(((await res.json()) as { html: string }).html);
  };
  const refs = (c: Context) => (c.req.query("orders") ?? "").split(",").map((r) => r.trim()).filter(Boolean);
  app.get(`${org}/packing-slip-template`, read(async (_db, orgId) => ({ template: await templateOf(db, orgId) })));
  app.put(`${org}/packing-slip-template`, write("cm.packing_slip_template.set", async (_orgId, body, c) => {
    person(c);
    templateInput(body);
    return { body, ...(typeof body.expectedVersion === "number" ? { expectedVersion: body.expectedVersion } : {}) };
  }));
  app.delete(`${org}/packing-slip-template`, write("cm.packing_slip_template.reset", async (_orgId, _body, c) => { person(c); return {}; }));
  app.get(`${org}/orders/:idOrNumber/packing-slip.html`, html(async (_db, orgId, c) => ({ html: (await renderSlips(db, orgId, [c.req.param("idOrNumber") ?? ""], c.req.query("fulfillmentOrderId") ?? null, kit.mediaOrigins)).html })));
  app.get(`${org}/packing-slips/print`, html(async (_db, orgId, c) => ({ html: (await renderSlips(db, orgId, refs(c), null, kit.mediaOrigins)).html })));
  // ---- local delivery ----
  app.get(`${org}/locations/:locationId/local-delivery`, read(async (_db, orgId, c) => localDeliveryOf(db, orgId, id(c, "locationId"))));
  app.put(`${org}/locations/:locationId/local-delivery`, write("cm.local_delivery.settings_set", async (_orgId, body, c) => {
    settingsInput(body);
    return { id: id(c, "locationId"), body };
  }));
  app.post(`${org}/locations/:locationId/local-delivery/zones`, write("cm.local_delivery.zone_create", async (_orgId, body, c) => {
    zoneInput(body, true);
    return { id: id(c, "locationId"), body };
  }));
  app.patch(`${org}/local-delivery/zones/:zoneId`, write("cm.local_delivery.zone_update", async (_orgId, body, c) => {
    zoneInput(body, false);
    return { id: id(c, "zoneId"), expectedVersion: kit.version(c, body), body };
  }));
  app.delete(`${org}/local-delivery/zones/:zoneId`, write("cm.local_delivery.zone_delete", async (_orgId, body, c) => ({ id: id(c, "zoneId"), expectedVersion: kit.version(c, body) })));
  // Shipping labels (src/fulfillment/labels.ts): a quote reads, a purchase and a void are governed.
  const orderOf = (orgId: string, c: Context) => findOrder(db, orgId, c.req.param("idOrNumber") ?? "");
  app.post(`${org}/orders/:idOrNumber/shipping-labels/rates`, read(async (_db, orgId, c) => {
    const input = quoteInput(await kit.readBody(c));
    const order = await orderOf(orgId, c);
    return quoteOrderLabelRates(db, orgId, order.id, input, await currentShopSettings(db, orgId), rateOptions);
  }));
  app.get(`${org}/orders/:idOrNumber/shipping-labels`, read(async (_db, orgId, c) => {
    const order = await orderOf(orgId, c);
    const provider = labelProviderOf(await currentShopSettings(db, orgId), rateOptions);
    const labels = await listOrderLabels(db, orgId, order.id);
    const adjustments = await listLabelAdjustments(db, orgId, labels.map((l) => l.id));
    return { labels: labels.map((label) => ({ ...label, adjustments: adjustments.get(label.id) ?? [] })), providerConfigured: provider !== null, provider };
  }));
  app.post(`${org}/orders/:idOrNumber/shipping-labels`, write("cm.shipping_label.buy", async (orgId, body, c) => {
    const order = await orderOf(orgId, c);
    return buyInput({ ...body, orderId: order.id, direction: "outbound" });
  }));
  app.post(`${org}/shipping-labels/:labelId/void`, write("cm.shipping_label.void", async (_orgId, _body, c) => ({ id: id(c, "labelId") })));
  app.post(`${org}/shipping-labels/:labelId/adjustments`, write("cm.shipping_label.record_adjustment", async (_orgId, body, c) => { adjustmentBody(body); return { id: id(c, "labelId"), body }; }));
  app.get(`${org}/shipping/ledger`, read(async (_db, orgId, c) => {
    const entryType = c.req.query("entryType");
    if (entryType !== undefined && !["purchase", "void_refund", "carrier_adjustment"].includes(entryType)) throw new UserError(400, "entryType must be purchase, void_refund or carrier_adjustment", { field: "entryType", code: "INVALID" });
    return { entries: await readLedger(db, orgId, { labelId: c.req.query("labelId") ? uuidOf(c.req.query("labelId"), "labelId") : undefined, entryType: entryType as "purchase" | undefined, limit: Number(c.req.query("limit") ?? 100) || 100 }) };
  }));
  app.post(`${org}/fulfillment-orders/:fulfillmentOrderId/move`, plan("cm.fulfillment_order.move", moveInput));
  app.post(`${org}/fulfillment-orders/:fulfillmentOrderId/hold`, plan("cm.fulfillment_order.hold", holdInput));
  app.post(`${org}/fulfillment-orders/:fulfillmentOrderId/release-hold`, plan("cm.fulfillment_order.release_hold", releaseInput));
  app.post(`${org}/fulfillment-orders/:fulfillmentOrderId/reschedule`, plan("cm.fulfillment_order.reschedule", rescheduleInput));
}
