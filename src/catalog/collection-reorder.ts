// CollectionReorderProducts: moves products inside a manually sorted collection. The moves run one after the other, as Shopify's do: each takes a product
// out of the list and puts it at `newPosition` (past the end means last). Afterwards the positions are 0..n-1 with no gaps. A reorder that changes nothing writes nothing.
import { and, eq, sql } from "drizzle-orm";
import { lockCollection, requireVersion, summary } from "../admin/catalog.ts";
import { queueEvent } from "../admin/events.ts";
import { userError, uuid, WriteError } from "../admin/input.ts";
import type { Tx } from "../db/client.ts";
import { collectionProducts, collections } from "../db/schema.ts";

const MAX_MOVES = 250;

export type Move = { id: string; newPosition: number };

export function reorderInput(body: Record<string, unknown>, kind: "product" | "media" = "product"): Move[] {
  const { moves } = body;
  if (!Array.isArray(moves) || !moves.length || moves.length > MAX_MOVES) throw userError(400, ["moves"], `Give 1 to ${MAX_MOVES} moves.`, "INVALID_MOVE");
  return moves.map((raw, i) => {
    const move = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const { newPosition } = move;
    if (typeof newPosition !== "number" || !Number.isSafeInteger(newPosition) || newPosition < 0) throw userError(400, ["moves", i, "newPosition"], "Give a whole position of 0 or more.", "INVALID_MOVE");
    try {
      return { id: uuid(move.id, "id"), newPosition };
    } catch (error) {
      if (error instanceof WriteError) throw userError(400, ["moves", i, "id"], kind === "product" ? "Give the id of a product." : "Give the id of a media item.", "INVALID_MOVE");
      throw error;
    }
  });
}

export function applyMoves(list: string[], moves: Move[], missing: string) {
  for (const [i, m] of moves.entries()) {
    const at = list.indexOf(m.id);
    if (at < 0) throw userError(400, ["moves", i, "id"], missing, "INVALID_MOVE");
    list.splice(at, 1);
    list.splice(Math.min(m.newPosition, list.length), 0, m.id);
  }
}

export async function reorderProducts(tx: Tx, orgId: string, id: string, expected: number, moves: Move[]) {
  let collection;
  try {
    collection = await lockCollection(tx, orgId, id);
  } catch (error) {
    if (error instanceof WriteError && error.status === 404) throw userError(404, ["id"], "Collection not found.", "COLLECTION_NOT_FOUND");
    throw error;
  }
  requireVersion(expected, collection.version);
  if (collection.sortOrder !== "manual") throw userError(409, ["id"], "Products can only be reordered in a collection that is sorted manually.", "MANUALLY_SORTED_COLLECTION");

  const members = await tx.select({ productId: collectionProducts.productId }).from(collectionProducts)
    .where(and(eq(collectionProducts.orgId, orgId), eq(collectionProducts.collectionId, id))).orderBy(collectionProducts.position, collectionProducts.productId);
  const list = members.map((m) => m.productId);
  const before = list.join();
  applyMoves(list, moves, "That product is not in this collection.");
  if (list.join() === before) return { ...summary(collection), userErrors: [] };

  await tx.execute(sql`
    update base.cm__collection_products cp set position = want.position
    from (select product_id, (ordinality - 1)::int as position from unnest(${sql.param(list)}::uuid[]) with ordinality as t(product_id, ordinality)) want
    where cp.org_id = ${orgId} and cp.collection_id = ${id} and cp.product_id = want.product_id`);
  const [row] = await tx.update(collections).set({ version: collection.version + 1, updatedAt: sql`now()` }).where(and(eq(collections.orgId, orgId), eq(collections.id, id))).returning();
  await queueEvent(tx, orgId, "collections/update", "Collection", row);
  return { ...summary(row), userErrors: [] };
}
