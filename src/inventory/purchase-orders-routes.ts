// Admin routes for purchase orders, under /admin/v1/orgs/:orgId. Each write is one governed action (cm.purchase_order.*): the planner only checks the
// shape of the request and names the action (the state of the order is checked by the executor, so a retry under one Idempotency-Key gets the first
// answer back). 4xx bodies carry Shopify's `userErrors` beside `error`.
import type { Hono } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { purchaseOrderCreateInput, purchaseOrderReceiveInput, purchaseOrderUpdateInput } from "./purchase-orders-input.ts";
import { readPurchaseOrder, readPurchaseOrders } from "./purchase-orders.ts";

export function registerPurchaseOrderRoutes(app: Hono, kit: AdminKit): void {
  const { org, write, read, id, version } = kit;
  const optionalVersion = (body: Record<string, unknown>, c: Parameters<typeof version>[0]) =>
    body.expectedVersion === undefined && c.req.query("expectedVersion") === undefined ? {} : { expectedVersion: version(c, body) };
  const path = `${org}/purchase-orders`;

  app.get(path, read(async (db, orgId, c) => readPurchaseOrders(db, orgId, c.req.query())));
  app.get(`${path}/:purchaseOrderId`, read(async (db, orgId, c) => readPurchaseOrder(db, orgId, id(c, "purchaseOrderId"))));
  app.post(path, write("cm.purchase_order.create", async (_o, body) => { purchaseOrderCreateInput(body); return { body }; }));
  app.patch(`${path}/:purchaseOrderId`, write("cm.purchase_order.update", async (_o, body, c) => {
    purchaseOrderUpdateInput(body);
    return { id: id(c, "purchaseOrderId"), expectedVersion: version(c, body), body };
  }));
  app.post(`${path}/:purchaseOrderId/order`, write("cm.purchase_order.order", async (_o, body, c) => ({ id: id(c, "purchaseOrderId"), ...optionalVersion(body, c) })));
  app.post(`${path}/:purchaseOrderId/receive`, write("cm.purchase_order.receive", async (_o, body, c) => {
    purchaseOrderReceiveInput(body);
    return { id: id(c, "purchaseOrderId"), ...optionalVersion(body, c), body };
  }));
  app.post(`${path}/:purchaseOrderId/close`, write("cm.purchase_order.close", async (_o, body, c) => ({ id: id(c, "purchaseOrderId"), ...optionalVersion(body, c) })));
  app.delete(`${path}/:purchaseOrderId`, write("cm.purchase_order.delete", async (_o, body, c) => ({ id: id(c, "purchaseOrderId"), expectedVersion: version(c, body) })));
}
