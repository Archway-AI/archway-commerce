import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { outstandingPackages } from "./packages.ts";
import { returnLines, returns, reverseDeliveries, reverseDeliveryLines } from "../db/schema.ts";
import { queueReverseDelivery } from "../events/reverse-delivery.ts";
import { resolveTracking } from "../fulfillment/carriers.ts";
import type { Actor } from "../governance/port.ts";
import { lockOrder } from "../orders/common.ts";
import { lineStates } from "../orders/state.ts";
import { dispositionsOf, type Disposition } from "./reverse.ts";
import {
  checkReturnAccess, loadReturn, presentReturn, returnDetail, sameVersion, shippedReturnLines,
  type ItemQuantity, type ReturnLineRow,
} from "./store.ts";

type Tracking = { number: string | null; url: string | null };

export type DeliveryPlan = {
  id: string;
  expectedVersion: number;
  reverseFulfillmentOrderId: string;
  deliveryId: string | null;
  items: ItemQuantity[];
  tracking: Tracking | null;
  labelUrl: string | null;
  notifyCustomer: boolean;
};

export type Delivery = {
  id: string;
  returnId: string;
  reverseFulfillmentOrderId: string;
  createdAt: string;
  updatedAt: string;
  version: number;
  tracking: (Tracking & { carrierName: string | null }) | null;
  label: { fileUrl: string; createdAt: string; updatedAt: string } | null;
  lines: (ItemQuantity & { id: string; createdAt: string })[];
};

export async function deliveriesOf(db: Queryable, orgId: string, returnId: string): Promise<Delivery[]> {
  const rows = await db.select({ header: reverseDeliveries, line: reverseDeliveryLines }).from(reverseDeliveries)
    .innerJoin(reverseDeliveryLines, and(eq(reverseDeliveryLines.orgId, reverseDeliveries.orgId), eq(reverseDeliveryLines.deliveryId, reverseDeliveries.id)))
    .where(and(eq(reverseDeliveries.orgId, orgId), eq(reverseDeliveries.returnId, returnId)))
    .orderBy(asc(reverseDeliveries.createdAt), asc(reverseDeliveries.id), asc(reverseDeliveryLines.position));
  return Array.from(Map.groupBy(rows, row => row.header.id).values(), group => {
    const { header } = group[0];
    return {
      id: header.id,
      returnId,
      reverseFulfillmentOrderId: header.reverseFulfillmentOrderId,
      createdAt: header.createdAt.toISOString(),
      updatedAt: header.updatedAt.toISOString(),
      version: header.version,
      tracking: header.trackingNumber || header.trackingUrl ? {
        number: header.trackingNumber, url: header.trackingUrl, carrierName: header.trackingCompany,
      } : null,
      label: header.labelUrl ? {
        fileUrl: header.labelUrl, createdAt: header.labelCreatedAt!.toISOString(), updatedAt: header.labelUpdatedAt!.toISOString(),
      } : null,
      lines: group.map(({ line }) => ({
        id: line.id, createdAt: line.createdAt.toISOString(), returnLineItemId: line.returnLineItemId, quantity: line.quantity,
      })),
    };
  });
}

async function shipmentGroup(tx: Tx, orgId: string, plan: DeliveryPlan, orderId: string) {
  const lines = await tx.select().from(returnLines)
    .where(and(eq(returnLines.orgId, orgId), eq(returnLines.returnId, plan.id))).orderBy(asc(returnLines.id)).for("update");
  const fulfillmentId = lines.find(line => line.id === plan.reverseFulfillmentOrderId)?.fulfillmentId;
  const group = lines.filter(line => line.fulfillmentId === fulfillmentId);
  if (!fulfillmentId || group[0]?.id !== plan.reverseFulfillmentOrderId) {
    throw new UserError(404, "Reverse fulfillment order not found.", { field: "reverseFulfillmentOrderId", code: "NOT_FOUND" });
  }
  const shipped = (await shippedReturnLines(tx, orgId, orderId)).filter(row => row.fulfillmentId === fulfillmentId);
  const quantities = new Map(shipped.map(row => [row.orderLineId, row.quantity]));
  if (group.some(line => (quantities.get(line.orderLineId) ?? 0) < line.quantity)) {
    throw new UserError(409, "The fulfillment is no longer active.", { field: "reverseFulfillmentOrderId", code: "INVALID_STATE" });
  }
  return group;
}

async function packageItems(
  tx: Tx, orgId: string, orderId: string, group: ReturnLineRow[], requested: ItemQuantity[], dispositions: Disposition[],
) {
  // The order cap also accounts for units restocked by a direct refund. The
  // return cap only includes dispositions of this shipment. Earlier staff
  // restocks are in the counter even when there is no disposition record.
  const states = await lineStates(tx, orgId, orderId);
  const orderLeft = new Map(states.map(state => [state.line.id, state.returnable]));
  const left = new Map(group.map(line => [line.id, line.quantity - line.restockedQuantity]));
  for (const d of dispositions) {
    if (d.dispositionType !== "RESTOCKED" && left.has(d.returnLineItemId)) {
      left.set(d.returnLineItemId, left.get(d.returnLineItemId)! - d.quantity);
    }
  }
  const offsets = new Map(group.map(line => [line.id, Math.max(line.receivedQuantity, line.quantity - left.get(line.id)!)]));
  if (group.every(line => offsets.get(line.id)! >= line.quantity)) {
    throw new UserError(409, "This reverse fulfillment order is complete.", { field: "reverseFulfillmentOrderId", code: "INVALID_STATE" });
  }
  // Returns for the same order line share the remaining physical stock.
  // A package on another return consumes that stock but does not use this return's units.
  for (const p of await outstandingPackages(tx, orgId, orderId)) {
    orderLeft.set(p.orderLineId, (orderLeft.get(p.orderLineId) ?? 0) - p.quantity);
    if (offsets.has(p.returnLineItemId)) offsets.set(p.returnLineItemId, Math.max(offsets.get(p.returnLineItemId)!, p.endOffset));
  }
  for (const line of group) left.set(line.id, Math.min(line.quantity - offsets.get(line.id)!, orderLeft.get(line.orderLineId) ?? 0));

  // Shopify's empty list expands to each original quantity, never just the unallocated remainder.
  const items = requested.length ? requested : group.map(line => ({ returnLineItemId: line.id, quantity: line.quantity }));
  const seen = new Set<string>();
  for (const [index, item] of items.entries()) {
    const field = ["reverseDeliveryLineItems", String(index)];
    const idField = [...field, "reverseFulfillmentOrderLineItemId"];
    if (!left.has(item.returnLineItemId)) throw new UserError(404, "Reverse fulfillment order line not found.", { field: idField, code: "NOT_FOUND" });
    if (seen.has(item.returnLineItemId)) throw new UserError(422, "An item may appear only once per delivery.", { field: idField, code: "INVALID" });
    seen.add(item.returnLineItemId);
    const available = Math.max(0, left.get(item.returnLineItemId)!);
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > available) {
      throw new UserError(422, `Quantity must be positive and cannot exceed the ${available} remaining units.`, {
        field: requested.length ? [...field, "quantity"] : ["reverseDeliveryLineItems"], code: "INVALID",
      });
    }
  }
  return items.map(item => ({ ...item, unitOffset: offsets.get(item.returnLineItemId)! }));
}

function shippingDetails(plan: DeliveryPlan, prior?: typeof reverseDeliveries.$inferSelect) {
  const number = plan.tracking?.number ?? prior?.trackingNumber ?? null;
  // A supplied custom link belongs to its number. Never send a new number
  // alongside an old parcel's URL.
  const tracking = resolveTracking({
    trackingNumber: number,
    trackingUrl: plan.tracking?.url ?? (prior?.trackingNumber === number ? prior.trackingUrl : undefined),
    trackingCompany: prior?.trackingNumber === number ? prior.trackingCompany : undefined,
  });
  const labelUrl = plan.labelUrl ?? prior?.labelUrl ?? null;
  const changed = labelUrl !== prior?.labelUrl;
  if (prior && !changed && tracking.trackingNumber === prior.trackingNumber && tracking.trackingUrl === prior.trackingUrl) {
    throw new UserError(422, "Provide new tracking or label information.", { field: "trackingInput", code: "INVALID" });
  }
  return {
    ...tracking,
    labelUrl,
    labelCreatedAt: labelUrl ? prior?.labelCreatedAt ?? sql`statement_timestamp()` : null,
    labelUpdatedAt: labelUrl && changed ? sql`statement_timestamp()` : prior?.labelUpdatedAt ?? null,
  };
}

export async function writeDelivery(tx: Tx, orgId: string, plan: DeliveryPlan, requestId: string, app?: Actor["app"]) {
  const peek = await loadReturn(tx, orgId, plan.id);
  const order = await lockOrder(tx, orgId, peek.orderId);
  const ret = await loadReturn(tx, orgId, plan.id, true);
  await checkReturnAccess(tx, orgId, order, app);
  sameVersion(ret, plan.expectedVersion);
  if (ret.status !== "open") throw new UserError(409, "Only an open return can change shipping details.", { code: "INVALID_STATE" });

  const group = await shipmentGroup(tx, orgId, plan, order.id);
  const dispositions = await dispositionsOf(tx, orgId, ret.id);
  const id = plan.deliveryId ?? randomUUIDv7();
  if (plan.deliveryId === null) {
    const items = await packageItems(tx, orgId, order.id, group, plan.items, dispositions);
    await tx.insert(reverseDeliveries).values({
      orgId, id, returnId: ret.id, reverseFulfillmentOrderId: plan.reverseFulfillmentOrderId, requestId, ...shippingDetails(plan),
    });
    await tx.insert(reverseDeliveryLines).values(items.map(({ returnLineItemId, quantity, unitOffset }, position) => ({
      orgId, id: randomUUIDv7(), deliveryId: id, returnLineItemId, quantity, unitOffset, position,
    })));
  } else {
    const target = and(eq(reverseDeliveries.orgId, orgId), eq(reverseDeliveries.id, id), eq(reverseDeliveries.returnId, ret.id),
      eq(reverseDeliveries.reverseFulfillmentOrderId, plan.reverseFulfillmentOrderId));
    const [prior] = await tx.select().from(reverseDeliveries).where(target).for("update");
    if (!prior) throw new UserError(404, "Reverse delivery not found.", { field: "reverseDeliveryId", code: "NOT_FOUND" });
    if (plan.items.length) throw new UserError(422, "Delivery contents cannot be changed.", { field: "reverseDeliveryLineItems", code: "INVALID" });
    if (!(await outstandingPackages(tx, orgId, order.id, id)).some(item => item.shippable > 0)) {
      throw new UserError(409, "All items in this delivery have been received or inspected.", { field: "reverseDeliveryId", code: "INVALID_STATE" });
    }
    await tx.update(reverseDeliveries).set({
      ...shippingDetails(plan, prior), version: prior.version + 1, updatedAt: sql`statement_timestamp()`,
    }).where(target);
  }
  await tx.update(returns).set({ updatedAt: sql`statement_timestamp()`, version: ret.version + 1 })
    .where(and(eq(returns.orgId, orgId), eq(returns.id, ret.id)));
  const deliveries = await deliveriesOf(tx, orgId, ret.id);
  const delivery = deliveries.find(d => d.id === id)!;
  await queueReverseDelivery(tx, orgId, delivery, order, plan.notifyCustomer, ret.legacyId);
  return { delivery, deliveries, dispositions, return: presentReturn(await returnDetail(tx, orgId, ret.id)) };
}
