import { and, eq } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import { returnLines, reverseDeliveries } from "../db/schema.ts";
import { safeProviderUrl } from "../fulfillment/label-port.ts";
import { shownBody } from "../governance/run.ts";
import type { DeliveryPlan, writeDelivery } from "../returns/delivery.ts";
import type { MoneySnapshot } from "../returns/process.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import { visibleReturn } from "./returns.ts";
import { reverseDeliveryNode } from "./reverse.ts";

type Shipping = {
  trackingInput?: { number?: string | null; url?: string | null } | null;
  labelInput?: { fileUrl: string } | null;
  notifyCustomer?: boolean | null;
};
type Create = Shipping & {
  reverseFulfillmentOrderId: string;
  reverseDeliveryLineItems: { reverseFulfillmentOrderLineItemId: string; quantity: number }[];
};
type Update = Shipping & { reverseDeliveryId: string };
type Receipt = Awaited<ReturnType<typeof writeDelivery>> & { money: MoneySnapshot };

const codes = new Set(["INVALID", "INVALID_STATE", "NOT_FOUND", "BLANK", "TAKEN", "TOO_BIG", "TOO_LONG", "MISSING_PERMISSION", "PENDING_APPROVAL", "GOVERNANCE_DENIED"]);

function uuid(value: string, type: string, field: string) {
  const id = parseTypedGid(value, type);
  if (id?.kind !== "uuid") throw new UserError(404, type + " not found.", { field });
  return id.id;
}

function link(value: string, field: string) {
  const url = value.length <= 2048 && safeProviderUrl(value);
  if (!url) throw new UserError(422, "Provide an HTTPS link without embedded credentials.", { field });
  return url;
}

async function targetOf(ctx: AdminGraphqlCtx, args: Create | Update) {
  if ("reverseDeliveryId" in args) {
    const id = uuid(args.reverseDeliveryId, "ReverseDelivery", "reverseDeliveryId");
    const [found] = await ctx.db.select({
      returnId: reverseDeliveries.returnId, reverseFulfillmentOrderId: reverseDeliveries.reverseFulfillmentOrderId,
    }).from(reverseDeliveries).where(and(eq(reverseDeliveries.orgId, ctx.orgId), eq(reverseDeliveries.id, id)));
    return found && { ...found, deliveryId: id };
  }
  const id = uuid(args.reverseFulfillmentOrderId, "ReverseFulfillmentOrder", "reverseFulfillmentOrderId");
  const [line] = await ctx.db.select({ returnId: returnLines.returnId }).from(returnLines)
    .where(and(eq(returnLines.orgId, ctx.orgId), eq(returnLines.id, id)));
  return line && { returnId: line.returnId, reverseFulfillmentOrderId: id, deliveryId: null };
}

async function changeDelivery(ctx: AdminGraphqlCtx, args: Create | Update) {
  const create = "reverseFulfillmentOrderId" in args;
  const field = [create ? "reverseFulfillmentOrderId" : "reverseDeliveryId"];
  try {
    const target = await targetOf(ctx, args);
    const visible = target && await visibleReturn(ctx, adminGid("Return", target.returnId));
    if (!visible?.ret.approvedAt) throw new UserError(404, "Return shipment not found.", { field });
    const { order, ret } = visible;
    const action = create ? "cm.return.delivery_create" : "cm.return.delivery_update";
    const prior = await findPriorGovRequest(ctx, action);
    const number = args.trackingInput?.number?.trim() || null;
    if (number && (number.length > 200 || /[\x00-\x1f\x7f]/.test(number))) {
      throw new UserError(422, "Tracking numbers must be at most 200 printable characters.", { field: "trackingInput.number" });
    }
    const url = args.trackingInput?.url == null ? null : link(args.trackingInput.url, "trackingInput.url");
    if (args.trackingInput && !number && !url) {
      throw new UserError(422, "Supply a tracking number or URL.", { field: "trackingInput", code: "BLANK" });
    }
    const labelUrl = args.labelInput && link(args.labelInput.fileUrl, "labelInput.fileUrl");
    if (!create && !args.trackingInput && !labelUrl) {
      throw new UserError(422, "Provide updated tracking or a shipping label.", { field: "trackingInput", code: "BLANK" });
    }
    const plan: DeliveryPlan = {
      id: ret.id, expectedVersion: typeof prior?.expectedVersion === "number" ? prior.expectedVersion : ret.version,
      reverseFulfillmentOrderId: target.reverseFulfillmentOrderId, deliveryId: target.deliveryId,
      items: create ? args.reverseDeliveryLineItems.map((item, i) => {
        const path = "reverseDeliveryLineItems[" + i + "]";
        if (item.quantity < 1) throw new UserError(422, "Quantity must be positive.", { field: path + ".quantity" });
        return {
          returnLineItemId: uuid(item.reverseFulfillmentOrderLineItemId, "ReverseFulfillmentOrderLineItem", path + ".reverseFulfillmentOrderLineItemId"),
          quantity: item.quantity,
        };
      }) : [],
      tracking: args.trackingInput ? { number, url } : null, labelUrl: labelUrl ?? null,
      notifyCustomer: args.notifyCustomer === true,
    };
    const ran = await runGoverned(ctx, action, plan, { field, allowedCodes: codes });
    if (!ran.ok) return { reverseDelivery: null, userErrors: ran.userErrors };
    ctx.memo.clear();
    const { delivery, deliveries, money, dispositions, return: saved } = shownBody(ran.result) as Receipt;
    const row = { ...ret, status: "open" as const, closedAt: null };
    const returnReceipt = {
      row, deliveries, money, dispositions, requestId: ran.request.id, asOf: ran.request.firstRunAt ?? new Date(saved.updatedAt),
      received: new Map(saved.returnLineItems.map(line => [line.id, line.processedQuantity])),
      restocked: new Map(saved.returnLineItems.map(line => [line.id, line.restockedQuantity])),
    };
    return { reverseDelivery: reverseDeliveryNode({ ...ctx, memo: new Map(), returnReceipt }, order, row, delivery), userErrors: [] };
  } catch (error) {
    const userErrors = mapWriteError(error, field, codes);
    if (!userErrors) throw error;
    return { reverseDelivery: null, userErrors };
  }
}

export const reverseDeliveryCreateWithShipping = (_: unknown, args: Create, ctx: AdminGraphqlCtx) => changeDelivery(ctx, args);
export const reverseDeliveryShippingUpdate = (_: unknown, args: Update, ctx: AdminGraphqlCtx) => changeDelivery(ctx, args);
