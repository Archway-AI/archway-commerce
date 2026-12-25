import { and, eq } from "drizzle-orm";
import { assertKnownKeys, UserError, uuid, type Fields } from "../admin/input.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { landedCostOperations as ops, refunds } from "../db/schema.ts";
import { releaseGateHolds } from "../fulfillment/holds.ts";
import { positiveMinor, subtractMinor } from "../money/money.ts";
import { editFlag, withSegment } from "../orders/attention.ts";
import { lockOrder, str, type OrderRow } from "../orders/common.ts";
import { evaluateLandedCostGate, LANDED_COST_HOLD_PREFIX, type LandedCostOperationRow } from "./gate.ts";
import { digest, forOrder, identity, orderPort, prepareLandedCostCancel } from "./operations.ts";

type Operation = typeof ops.$inferSelect;
function gateRow(row: Operation): LandedCostOperationRow {
  return { ...row, createdAt: row.createdAt.toISOString(), confirmedAt: row.state === "confirmed" ? row.updatedAt.toISOString() : null,
    dapDisclosedAt: row.dapDisclosedAt?.toISOString() ?? null,
    dapDisclosureNotificationId: row.dapDisclosedAt ? row.operationKey : null };
}

async function evaluate(db: Queryable, order: OrderRow, rows: Operation[]) {
  const succeeded = rows.some(r => r.operation === "waive")
    ? await db.select().from(refunds).where(and(eq(refunds.orgId, order.orgId), eq(refunds.orderId, order.id), eq(refunds.status, "succeeded"))) : [];
  return evaluateLandedCostGate({ orderId: order.id, landedCostMode: order.landedCostMode, collected: order,
    operations: rows.map(gateRow), refunds: succeeded, fulfillmentCreatedAts: [] });
}

export async function landedCostGate(db: Queryable, order: OrderRow) {
  if (order.landedCostMode !== "ddp") return "none" as const;
  return (await evaluate(db, order, await db.select().from(ops).where(forOrder(order)))).status;
}

export async function hasLandedCostWaive(tx: Tx, order: OrderRow) {
  const [waive] = await tx.select().from(ops).where(and(forOrder(order), eq(ops.operation, "waive")));
  return !!waive && (await evaluate(tx, order, [waive])).reason === "waived";
}

export async function releaseLandedCost(tx: Tx, order: OrderRow, by: string) {
  await editFlag(tx, order, flag => withSegment(flag, "landed_cost:", null), new Date());
  await releaseGateHolds(tx, order, LANDED_COST_HOLD_PREFIX, by);
}

type OrderKey = Pick<OrderRow, "orgId" | "id">;

async function activeOrder(tx: Tx, input: OrderKey) {
  const order = await lockOrder(tx, input.orgId, input.id);
  if (order.status === "cancelled" || !["paid", "partially_refunded"].includes(order.financialStatus) || await landedCostGate(tx, order) !== "active") {
    throw new UserError(409, "no active landed cost gate", { code: "GATE_INACTIVE" });
  }
  return order;
}

export function waiveGateInput(body: Fields) {
  assertKnownKeys(body, ["reason", "refundId", "dapDisclosedAt"]);
  const reason = str(body.reason, "reason");
  const refundId = uuid(body.refundId, "refundId");
  const timestamp = str(body.dapDisclosedAt, "dapDisclosedAt");
  const date = timestamp.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(timestamp)
      || !Number.isFinite(Date.parse(timestamp)) || new Date(date).toISOString().slice(0, 10) !== date) {
    throw new UserError(400, "dapDisclosedAt must be an ISO timestamp with a time zone");
  }
  return { reason, refundId, dapDisclosedAt: new Date(timestamp).toISOString() };
}

type WaiveInput = { actor: string; reason: string; refundId: string; dapDisclosedAt: Date | string };
export async function waiveLandedCostGate(tx: Tx, input: OrderKey, audit: WaiveInput) {
  const order = await activeOrder(tx, input);
  const now = new Date();
  const { actor, reason, refundId, dapDisclosedAt } = audit;
  const disclosed = new Date(dapDisclosedAt);
  if (!actor?.trim() || !reason?.trim() || !refundId || !dapDisclosedAt || !Number.isFinite(disclosed.getTime()) || disclosed > now) {
    throw new UserError(400, "record the actor, reason, refund and prior DAP disclosure");
  }
  const waive: Operation = { ...identity(order), operation: "waive", state: "confirmed", operationKey: `waive:${order.id}`,
    requestDigest: digest(order.id, refundId, actor, reason), waivedBy: actor, waiveReason: reason, waiveRefundId: refundId,
    dapDisclosedAt: disclosed, createdAt: now, updatedAt: now, attemptFence: 1, leaseUntil: null, nextDueAt: null,
    remoteId: null, lastErrorCode: null };
  if ((await evaluate(tx, order, [waive])).reason !== "waived") throw new UserError(409, "refund all collected landed cost first");
  await tx.insert(ops).values(waive);
  await prepareLandedCostCancel(tx, order);
  await releaseLandedCost(tx, order, actor);
}

export async function requoteAndRecommitLandedCost(tx: Tx, input: OrderKey) {
  const order = await activeOrder(tx, input);
  const commits = await tx.select().from(ops).where(and(forOrder(order), eq(ops.operation, "commit")));
  if (commits.some(row => row.state !== "refused")) throw new UserError(409, "a commit is still pending");
  const { requoteOrder, landedMinor } = await import("./service.ts");
  const quote = await requoteOrder(tx, order, await orderPort(tx, order));
  const delta = positiveMinor(subtractMinor(landedMinor(quote), landedMinor(order)));
  const operationKey = `commit:${order.id}:${quote.id}:${delta}`;
  await tx.insert(ops).values({ ...identity(order), operationKey, operation: "commit", state: "prepared", nextDueAt: new Date(),
    requestDigest: digest(operationKey, quote.remoteQuoteId ?? "") });
  return quote;
}
