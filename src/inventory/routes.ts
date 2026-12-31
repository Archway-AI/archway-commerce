// Admin routes for inventory operations, under /admin/v1/orgs/:orgId. Each write is one governed action (cm.inventory.*): the planner checks the
// request and names the action, the executor in executors.ts runs it in one transaction. 4xx bodies carry Shopify's `userErrors` beside `error`.
import { and, eq } from "drizzle-orm";
import { inventoryShipments } from "../db/schema.ts";
import type { Hono } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { uuid, WriteError } from "../admin/input.ts";
import { activationInput, inventoryItemInput, adjustInput, moveInput, receiveIncomingInput, shipmentCreateInput, shipmentReceiveInput, shipmentUpdateInput, thresholdInput, transferCreateInput, transferReceiveInput, transferUpdateInput } from "./input.ts";
import { readItems } from "./items.ts";
import { readAdjustments, readLevels } from "./ops.ts";
import { readShipments } from "./shipments.ts";
import { readTransfers } from "./transfers.ts";
import { readWaitlistDemand } from "./waitlist.ts";
import { credentialOf } from "../governance/auth.ts";
import { mayReadPersonalData } from "../governance/pii.ts";

export function registerInventoryRoutes(app: Hono, kit: AdminKit): void {
  const { org, write, read, id, version } = kit;
  const optionalVersion = (body: Record<string, unknown>, c: Parameters<typeof version>[0]) =>
    body.expectedVersion === undefined && c.req.query("expectedVersion") === undefined ? {} : { expectedVersion: version(c, body) };

  app.get(`${org}/inventory/levels`, read(async (db, orgId, c) => {
    const rawLimit = c.req.query("limit");
    return readLevels(db, orgId, {
      variantId: c.req.query("inventoryItemId") ? uuid(c.req.query("inventoryItemId"), "inventoryItemId") : undefined,
      locationId: c.req.query("locationId") ? uuid(c.req.query("locationId"), "locationId") : undefined,
      after: c.req.query("after"),
      limit: rawLimit !== undefined && rawLimit.trim() !== "" ? Number(rawLimit) : undefined,
    });
  }));
  app.get(`${org}/inventory/adjustments`, read(async (db, orgId, c) => readAdjustments(db, orgId, {
    variantId: c.req.query("inventoryItemId") ? uuid(c.req.query("inventoryItemId"), "inventoryItemId") : undefined,
    locationId: c.req.query("locationId") ? uuid(c.req.query("locationId"), "locationId") : undefined,
    before: c.req.query("before") ? uuid(c.req.query("before"), "before") : undefined,
    after: c.req.query("after") ? uuid(c.req.query("after"), "after") : undefined,
    limit: Number(c.req.query("limit") ?? 100) || 100,
  })));
  // Inventory items for the admin's inventory screens: one row per item with its levels at each location (or at one), the unavailable states and totals.
  app.get(`${org}/inventory/items`, read(async (db, orgId, c) => readItems(db, orgId, c.req.query())));

  // Back-in-stock waitlist (db/0892): demand per variant; the shoppers' addresses only for a reader that may read personal data.
  app.get(`${org}/inventory/waitlist`, read(async (db, orgId, c) => readWaitlistDemand(db, orgId, {
    includeSubscribers: c.req.query("includeSubscribers") === "true", mayReadPii: mayReadPersonalData(credentialOf(c)), limit: Number(c.req.query("limit") ?? 100) || 100,
  })));
  app.delete(`${org}/inventory/waitlist/:id`, write("cm.waitlist.remove", async (_o, _body, c) => ({ id: id(c, "id") })));

  // inventoryAdjustQuantities
  app.post(`${org}/inventory/activate`, write("cm.inventory.activate", async (_o, body) => ({ body: activationInput(body) })));
  app.patch(`${org}/inventory/items/:inventoryItemId`, write("cm.inventory.item_update", async (_o, input, c) => {
    const { expectedVersion, ...body } = input;
    inventoryItemInput(body);
    return { id: id(c, "inventoryItemId"), expectedVersion: version(c, input), body };
  }));
  app.post(`${org}/inventory/adjustments`, write("cm.inventory.adjust", async (_o, body) => { adjustInput(body); return { body }; }));
  // inventoryMoveQuantities: stock moves between available and the unavailable states, or between two unavailable states.
  app.post(`${org}/inventory/moves`, write("cm.inventory.move", async (_o, body) => { moveInput(body); return { body }; }));
  // Stock that was on its way has arrived.
  app.post(`${org}/inventory/incoming/receive`, write("cm.inventory.receive_incoming", async (_o, body) => { receiveIncomingInput(body); return { body }; }));
  // The low-stock threshold of one variant, at one location or at every location it is stocked at.
  app.put(`${org}/variants/:variantId/low-stock-threshold`, write("cm.inventory.set_threshold", async (_o, body, c) => {
    thresholdInput(body);
    return { id: id(c, "variantId"), body };
  }));

  // Transfers
  app.get(`${org}/inventory/transfers`, read(async (db, orgId, c) => {
    const rawLimit = c.req.query("limit");
    return readTransfers(db, orgId, {
      status: c.req.query("status"),
      after: c.req.query("after"),
      limit: rawLimit !== undefined && rawLimit.trim() !== "" ? Number(rawLimit) : undefined,
    });
  }));
  app.get(`${org}/inventory/transfers/:transferId`, read(async (db, orgId, c) => {
    const { inventoryTransfers: [t] } = await readTransfers(db, orgId, { id: id(c, "transferId"), limit: 1 });
    if (!t) throw new WriteError(404, "Transfer not found");
    return { inventoryTransfer: t };
  }));
  app.post(`${org}/inventory/transfers`, write("cm.inventory.transfer_create", async (_o, body) => { transferCreateInput(body); return { body }; }));
  app.patch(`${org}/inventory/transfers/:transferId`, write("cm.inventory.transfer_update", async (_o, body, c) => {
    transferUpdateInput(body);
    return { id: id(c, "transferId"), expectedVersion: version(c, body), body };
  }));
  app.post(`${org}/inventory/transfers/:transferId/ship`, write("cm.inventory.transfer_ship", async (_o, body, c) => ({ id: id(c, "transferId"), ...optionalVersion(body, c) })));
  app.post(`${org}/inventory/transfers/:transferId/receive`, write("cm.inventory.transfer_receive", async (_o, body, c) => {
    transferReceiveInput(body);
    return { id: id(c, "transferId"), ...optionalVersion(body, c), body };
  }));
  app.post(`${org}/inventory/transfers/:transferId/cancel`, write("cm.inventory.transfer_cancel", async (_o, body, c) => ({ id: id(c, "transferId"), ...optionalVersion(body, c) })));
  app.delete(`${org}/inventory/transfers/:transferId`, write("cm.inventory.transfer_delete", async (_o, body, c) => ({ id: id(c, "transferId"), expectedVersion: version(c, body) })));

  // Shipments of a transfer (db/0896): each carries part of the transfer, with its own tracking, and is shipped and received on its own.
  app.get(`${org}/inventory/transfers/:transferId/shipments`, read(async (db, orgId, c) => readShipments(db, orgId, id(c, "transferId"))));
  app.post(`${org}/inventory/transfers/:transferId/shipments`, write("cm.inventory_shipment.create", async (_o, body, c) => {
    shipmentCreateInput(body);
    return { id: id(c, "transferId"), body };
  }));
  app.post(`${org}/inventory/transfers/:transferId/shipments/in-transit`, write("cm.inventory_shipment.create_in_transit", async (_o, input, c) => {
    const { expectedVersion, ...body } = input;
    shipmentCreateInput(body);
    return { id: id(c, "transferId"), expectedVersion: version(c, input), body };
  }));
  app.patch(`${org}/inventory/shipments/:shipmentId`, write("cm.inventory_shipment.update", async (_o, input, c) => {
    const { expectedVersion, ...body } = input;
    shipmentUpdateInput(body);
    return { id: id(c, "shipmentId"), expectedVersion: version(c, input), body };
  }));
  app.delete(`${org}/inventory/shipments/:shipmentId`, write("cm.inventory_shipment.delete", async (_o, body, c) => ({
    id: id(c, "shipmentId"), expectedVersion: version(c, body),
  })));
  app.post(`${org}/inventory/shipments/:shipmentId/ship`, write("cm.inventory_shipment.ship", async (orgId, body, c) => {
    const shipmentId = id(c, "shipmentId");
    const supplied = optionalVersion(body, c);
    if (supplied.expectedVersion !== undefined) return { id: shipmentId, ...supplied };
    const [row] = await kit.db.select({ version: inventoryShipments.version }).from(inventoryShipments)
      .where(and(eq(inventoryShipments.orgId, orgId), eq(inventoryShipments.id, shipmentId)));
    if (!row) throw new WriteError(404, "Shipment not found");
    return { id: shipmentId, plannedVersion: row.version };
  }, {
    action: "cm.inventory_shipment.ship",
    matches: (stored, body, c) => stored.id === id(c, "shipmentId") && !stored.graphqlDigest &&
      stored.expectedVersion === optionalVersion(body, c).expectedVersion,
  }));
  app.post(`${org}/inventory/shipments/:shipmentId/receive`, write("cm.inventory_shipment.receive", async (_o, body, c) => {
    shipmentReceiveInput(body);
    return { id: id(c, "shipmentId"), body };
  }));
}
