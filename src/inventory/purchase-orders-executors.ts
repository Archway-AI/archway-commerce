// What each purchase order action does when governance lets it run. Each reads its plain-JSON parameters and validates them again with the parsers the
// planners in purchase-orders-routes.ts used. A stock change records who made it (the governance requester's display); a receipt is referenced by the
// governance request's id, so the one call cannot be counted twice.
import { object } from "../admin/input.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import type { Write } from "../content/executors.ts";
import { purchaseOrderCreateInput, purchaseOrderReceiveInput, purchaseOrderUpdateInput } from "./purchase-orders-input.ts";
import { closePurchaseOrder, createPurchaseOrder, deletePurchaseOrder, orderPurchaseOrder, receivePurchaseOrder, updatePurchaseOrder } from "./purchase-orders.ts";

const body = (p: Params) => object(p.body ?? {}, "body");
const text = (p: Params, name: string) => p[name] as string;
const version = (p: Params) => p.expectedVersion as number;
const maybeVersion = (p: Params) => (typeof p.expectedVersion === "number" ? p.expectedVersion : undefined);

export function purchaseOrderExecutors(write: Write): Executors {
  return {
    "cm.purchase_order.create": write(201, (tx, org, p) => createPurchaseOrder(tx, org, purchaseOrderCreateInput(body(p)))),
    "cm.purchase_order.update": write(200, (tx, org, p) => updatePurchaseOrder(tx, org, text(p, "id"), version(p), purchaseOrderUpdateInput(body(p)))),
    "cm.purchase_order.order": (ctx, params) => write(200, (tx, org, p) => orderPurchaseOrder(tx, org, text(p, "id"), maybeVersion(p), ctx.requester.display))(ctx, params),
    "cm.purchase_order.receive": (ctx, params) => write(200, (tx, org, p, requestId) =>
      receivePurchaseOrder(tx, org, text(p, "id"), maybeVersion(p), purchaseOrderReceiveInput(body(p)), requestId, ctx.requester.display))(ctx, params),
    "cm.purchase_order.close": (ctx, params) => write(200, (tx, org, p) => closePurchaseOrder(tx, org, text(p, "id"), maybeVersion(p), ctx.requester.display))(ctx, params),
    "cm.purchase_order.delete": write(200, (tx, org, p) => deletePurchaseOrder(tx, org, text(p, "id"), version(p))),
  };
}
