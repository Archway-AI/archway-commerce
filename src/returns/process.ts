import { and, eq, isNull, sql } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import type { Tx } from "../db/client.ts";
import { govRequests } from "../db/schema.ts";
import type { Actor } from "../governance/port.ts";
import { lockOrder } from "../orders/common.ts";
import { fenceRefusal } from "../orders/fence.ts";
import { relatedReturns } from "./history.ts";
import { deliveriesOf } from "./delivery.ts";
import { closeIfFullyProcessed, disposeReceivedItems, dispositionsOf, DispositionError, type DispositionInput } from "./reverse.ts";
import {
  checkReturnAccess, loadReturn, parseItems, queueReturnEvent, receiveReturn, returnDetail,
  type ItemQuantity, type ReturnDetail, type OrderRow,
} from "./store.ts";

export type ProcessPlan = {
  id: string;
  expectedVersion: number;
  returnLineItems: ItemQuantity[];
  dispositions: DispositionInput[];
  note: string | null;
  notifyCustomer: boolean;
};

// A pending refund may reserve credit for the goods named in this request. No receipt,
// inventory movement or event is committed until the approved refund plan is written.
export function projectedReceipt(detail: ReturnDetail, plan: ProcessPlan): ReturnDetail {
  if (detail.ret.id !== plan.id || detail.ret.status !== "open" || detail.ret.version !== plan.expectedVersion) {
    throw new UserError(409, "Read the current open return before processing.", { field: "input.returnId", code: "INVALID_STATE" });
  }
  const lines = detail.lines.map(line => ({ ...line }));
  const byId = new Map(lines.map(line => [line.id, line]));
  const quantities = new Map<string, number>();
  for (const [index, item] of parseItems(plan.returnLineItems).entries()) {
    const line = byId.get(item.returnLineItemId);
    const path = ["input", "returnLineItems", String(index)];
    if (!line) throw new UserError(404, "Return line not found.", { field: [...path, "id"] });
    if (line.receivedQuantity + item.quantity > line.quantity) {
      throw new UserError(422, "Quantity exceeds the remaining processable quantity.", { field: [...path, "quantity"] });
    }
    line.receivedQuantity += item.quantity;
    quantities.set(line.id, item.quantity);
  }
  for (const disposition of plan.dispositions) {
    const left = quantities.get(disposition.returnLineItemId) ?? 0;
    if (disposition.quantity <= 0 || disposition.quantity > left) {
      throw new UserError(422, "Dispositions must cover only the items being processed.", { field: "input.returnLineItems" });
    }
    quantities.set(disposition.returnLineItemId, left - disposition.quantity);
  }
  return { ...detail, lines };
}

export async function processReturn(tx: Tx, orgId: string, plan: ProcessPlan, requestId: string, app?: Actor["app"], refund = false) {
  const peek = await loadReturn(tx, orgId, plan.id);
  const order = await lockOrder(tx, orgId, peek.orderId);
  const detail = await returnDetail(tx, orgId, plan.id, true);
  await checkReturnAccess(tx, orgId, order, app, refund);
  const fenced = await fenceRefusal(tx, order, "refund_items");
  if (fenced) throw new UserError(409, fenced, { field: "input.returnId", code: "INVALID_STATE" });
  projectedReceipt(detail, plan);
  // A financial transfer has its own refund notice, so never send both emails.
  const received = await receiveReturn(tx, orgId, plan.id, plan.expectedVersion, plan.returnLineItems, !refund && plan.notifyCustomer === true);
  let receipt;
  if (plan.dispositions.length) {
    try {
      receipt = await disposeReceivedItems(tx, orgId, plan.id, received.return.version, plan.dispositions, requestId);
    } catch (error) {
      if (!(error instanceof DispositionError)) throw error;
      const id = plan.dispositions[error.index].returnLineItemId;
      const line = plan.returnLineItems.findIndex(item => item.returnLineItemId === id);
      const index = plan.dispositions.slice(0, error.index).filter(d => d.returnLineItemId === id).length;
      const path = ["input", "returnLineItems", String(line), "dispositions", String(index), error.field!.at(-1)!];
      throw new UserError(error.status, error.message, { field: path, code: error.code });
    }
  }
  const dispositions = receipt?.dispositions ?? await dispositionsOf(tx, orgId, plan.id);
  const processed = await returnDetail(tx, orgId, plan.id);
  const complete = await closeIfFullyProcessed(tx, orgId, processed, dispositions);
  await queueReturnEvent(tx, orgId, "returns/process", processed);
  if (complete) await queueReturnEvent(tx, orgId, "returns/close", processed, false);
  if (!refund) await stampReturnReceipt(tx, orgId, requestId);
  const saved = receipt?.return ?? received.return;
  return {
    id: saved.id, updatedAt: saved.updatedAt, closedAt: processed.ret.closedAt?.toISOString() ?? null,
    money: refund ? undefined : moneySnapshot(order),
    returnShippingFeeMinor: saved.fees.returnShippingFeeMinor,
    returnLineItems: saved.returnLineItems.map(({ id, quantity, processedQuantity, restockedQuantity, restockingFee }) =>
      ({ id, quantity, processedQuantity, restockedQuantity, restockingFee })),
    related: await relatedReturns(tx, orgId, order.id, plan.id),
    deliveries: await deliveriesOf(tx, orgId, plan.id),
    dispositions,
  };
}

export function moneySnapshot(order: OrderRow) {
  return { financialStatus: order.financialStatus, refundedMinor: String(order.refundedMinor), updatedAt: order.updatedAt.toISOString() };
}

export type MoneySnapshot = ReturnType<typeof moneySnapshot>;
export type ProcessReceipt = Awaited<ReturnType<typeof processReturn>>;

// Serialize a return receipt against refunds while the order lock is still held.
export async function stampReturnReceipt(tx: Tx, orgId: string, requestId: string) {
  await tx.update(govRequests).set({ writeSeq: sql`nextval('base.cm__money_write_seq')` })
    .where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, requestId), isNull(govRequests.writeSeq)));
}
