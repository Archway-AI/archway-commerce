import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { landedCostAccounts, landedCostOperations as ops } from "../db/schema.ts";
import type { OrderRow } from "../orders/common.ts";
import { getLandedCostPort } from "./provider.ts";

export const digest = (...fields: string[]) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
export const forOrder = (order: OrderRow) => and(eq(ops.orgId, order.orgId), eq(ops.orderId, order.id));

export function identity(order: OrderRow) {
  if (!order.landedCostProvider || !order.landedCostAccountId) throw new Error("Missing frozen landed cost account");
  return { orgId: order.orgId, orderId: order.id, landedCostProvider: order.landedCostProvider, landedCostAccountId: order.landedCostAccountId };
}

export async function orderPort(tx: Tx, order: OrderRow) {
  const [account] = await tx.select().from(landedCostAccounts).where(and(eq(landedCostAccounts.orgId, order.orgId),
    eq(landedCostAccounts.id, identity(order).landedCostAccountId)));
  return getLandedCostPort(tx, order.orgId, account.live, account.accountRef);
}

export async function prepareLandedCostCancel(tx: Tx, order: OrderRow) {
  if (order.landedCostMode !== "ddp") return;
  await tx.update(ops).set({ state: "refused", lastErrorCode: "cancelled", updatedAt: new Date() })
    .where(and(forOrder(order), eq(ops.operation, "commit"), inArray(ops.state, ["prepared", "unknown", "sent"])));
  const operationKey = `cancel:${order.id}`;
  await tx.insert(ops).values({ ...identity(order), operationKey, operation: "cancel", state: "prepared", nextDueAt: new Date(),
    requestDigest: digest(operationKey) }).onConflictDoNothing();
}

export async function prepareLandedCostDrawback(tx: Tx, order: OrderRow, refundId: string,
  amounts: { dutyMinor: bigint; importTaxMinor: bigint }) {
  if (order.landedCostMode !== "ddp" || (!amounts.dutyMinor && !amounts.importTaxMinor)) return;
  const operationKey = `drawback:${refundId}:${amounts.dutyMinor}:${amounts.importTaxMinor}`;
  await tx.insert(ops).values({ ...identity(order), operationKey, operation: "drawback", state: "prepared", nextDueAt: new Date(),
    requestDigest: digest(order.id, operationKey) }).onConflictDoNothing();
}
