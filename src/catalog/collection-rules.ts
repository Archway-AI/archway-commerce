// The writes behind the smart collection routes: setting (or clearing) a collection's rules, and re-running every collection's rules.
// They run as the executors of `cm.collection.set_rules` and `cm.collection.resync` (src/content/executors.ts).
import { and, eq, sql } from "drizzle-orm";
import { lockCollection, requireVersion, summary } from "../admin/catalog.ts";
import { queueEvent } from "../admin/events.ts";
import { WriteError } from "../admin/input.ts";
import type { Tx } from "../db/client.ts";
import { collections } from "../db/schema.ts";
import type { CollectionRuleSet } from "../db/schema.ts";
import { syncAll, syncCollection, validateRuleSet } from "./smart-collections.ts";

/** The `ruleSet` of a set-rules request: a rule set, or null for a manual collection. Anything else is the caller's mistake (400). */
export function ruleSetOf(input: { ruleSet?: unknown }): CollectionRuleSet | null {
  if (input.ruleSet === undefined) throw new WriteError(400, "ruleSet is required: a rule set, or null for a manual collection");
  return input.ruleSet === null ? null : validateRuleSet(input.ruleSet);
}

/** One request is one change: the version moves once and one collections/update is queued (by the sync when it moves members, else here). */
export async function setCollectionRules(tx: Tx, orgId: string, id: string, expected: number, ruleSet: CollectionRuleSet | null) {
  const current = await lockCollection(tx, orgId, id);
  requireVersion(expected, current.version);
  const [row] = await tx.update(collections).set({ ruleSet, updatedAt: sql`now()`, version: current.version + 1 })
    .where(and(eq(collections.orgId, orgId), eq(collections.id, id))).returning();
  const changed = ruleSet ? await syncCollection(tx, orgId, id) : false;
  if (!changed) await queueEvent(tx, orgId, "collections/update", "Collection", row);
  return { ...summary(row), changed };
}

export const resyncCollections = async (tx: Tx, orgId: string) => ({ collectionIds: await syncAll(tx, orgId) });
