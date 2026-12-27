import { and, eq, inArray, notExists } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import { installationGrant } from "../apps/installation-grant.ts";
import type { Tx } from "../db/client.ts";
import { govRequests, subscriptionContracts as contracts, subscriptionCycleBatches as batches, type BulkCycleItem } from "../db/schema.ts";
import type { Actor, Params } from "../governance/port.ts";

export const cycleRequestKey = (id: string, item: BulkCycleItem) => `bulk-cycle:${id}:${item.contractId}:${item.cycleIndex}`;

// This executor only records the work list and pre-dispatch refusals. It cannot claim a cycle.
export async function recordBillingBatch(tx: Tx, orgId: string, p: Params, _requestId: string, requester: Actor) {
  const app = requester.app;
  if (app) {
    const grant = await installationGrant(tx, orgId, app.appId, true);
    if (!grant || grant.id !== app.installationId || !grant.scopes.includes("write_own_subscription_contracts")) {
      throw new WriteError(403, "The app no longer has permission to manage billing.");
    }
  }
  const owned = and(eq(batches.orgId, orgId), eq(batches.requesterId, requester.id));
  if (typeof p.batchId === "string") {
    const key = p.refusedKey;
    const where = and(owned, eq(batches.id, p.batchId));
    const [batch] = await tx.select().from(batches).where(where).for("update");
    if (!batch || typeof key !== "string" || !batch.items.some(item => cycleRequestKey(batch.id, item) === key)) {
      throw new WriteError(404, "The cycle does not belong to this request.");
    }
    if (!batch.refusedKeys.includes(key)) {
      await tx.update(batches).set({ refusedKeys: [...batch.refusedKeys, key] }).where(and(where,
        notExists(tx.select({ id: govRequests.id }).from(govRequests).where(and(
          eq(govRequests.orgId, orgId), eq(govRequests.requesterId, requester.id),
          eq(govRequests.action, "cm.subscription.billing_attempt_create"), eq(govRequests.idempotencyKey, key),
        ))),
      ));
    }
    return { id: batch.id };
  }
  if (!Array.isArray(p.items) || p.items.length > 100 || typeof p.keyDigest !== "string" || typeof p.intentDigest !== "string") {
    throw new WriteError(422, "Invalid billing selection.");
  }
  const items: BulkCycleItem[] = p.items;
  if (items.length) {
    const rows = await tx.select({ id: contracts.id }).from(contracts).where(and(eq(contracts.orgId, orgId),
      inArray(contracts.id, items.map(item => item.contractId)), app ? eq(contracts.appId, app.appId) : undefined,
    )).orderBy(contracts.id).for("share");
    if (rows.length !== items.length) throw new WriteError(409, "The contracts available for billing have changed.");
  }
  const { keyDigest, intentDigest } = p;
  await tx.insert(batches).values({ orgId, requesterId: requester.id, keyDigest, intentDigest, items }).onConflictDoNothing();
  const [batch] = await tx.select({ id: batches.id, digest: batches.intentDigest }).from(batches)
    .where(and(owned, eq(batches.keyDigest, keyDigest)));
  if (batch.digest !== intentDigest) throw new WriteError(409, "The idempotency key already names a different batch.");
  return { id: batch.id };
}
