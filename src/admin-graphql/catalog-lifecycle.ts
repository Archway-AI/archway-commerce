import { and, eq, inArray, or } from "drizzle-orm";
import { bulkCycleJob } from "./bulk-cycles.ts";
import { duplicateInput } from "../admin/duplicate.ts";
import { userError } from "../admin/input.ts";
import { memberVersions, variantMembers } from "../admin/remove-unreferenced.ts";
import { satisfies } from "../apps/scopes.ts";
import { collectionDuplicateInput } from "../catalog/collection-duplicate.ts";
import { duplicatePublications } from "../catalog/duplicate-publications.ts";
import { reorderInput } from "../catalog/collection-reorder.ts";
import { govRequests, products } from "../db/schema.ts";
import type { ActionName } from "../governance/actions.ts";
import { paramsDigest } from "../governance/canonical.ts";
import type { Params } from "../governance/port.ts";
import { shownBody } from "../governance/run.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import { collectionNode, findCollectionByGid, findProductByGid, productNode, shopNode } from "./queries.ts";

type ProductDuplicate = {
  productId: string;
  newTitle: string;
  newStatus?: string | null;
  includeImages?: boolean | null;
  includeTranslations?: boolean | null;
  synchronous?: boolean | null;
};
type CollectionDuplicate = { collectionId: string; newTitle: string; copyPublications?: boolean | null };
export type MoveInput = { id: string; newPosition: unknown };

const DUPLICATE_CODES = new Set(["PENDING_APPROVAL", "GOVERNANCE_DENIED", "COLLECTION_NOT_FOUND", "BLANK", "TOO_LONG", "TAKEN", "INVALID"]);
const REORDER_CODES = new Set(["PENDING_APPROVAL", "GOVERNANCE_DENIED", "COLLECTION_NOT_FOUND", "MANUALLY_SORTED_COLLECTION", "INVALID_MOVE"]);

// Freeze resolved ids and versions at submission. Only a replay of the original input may reuse them.
export async function catalogSnapshot(ctx: AdminGraphqlCtx, action: ActionName, args: Params, prepare: () => Promise<Params>): Promise<Params> {
  const inputDigest = paramsDigest(args);
  const prior = await findPriorGovRequest(ctx, action);
  if (prior?.inputDigest === inputDigest) return prior;
  return { inputDigest, ...await prepare() };
}

function synchronousOnly(synchronous?: boolean | null) {
  if (synchronous === false) throw userError(400, ["synchronous"], "Asynchronous product operations are not supported.", "INVALID");
}

export function movePosition(value: unknown, index: number) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d{1,20}$/.test(value) && BigInt(value) <= 18446744073709551615n) {
    // Any position beyond the end means last. Keep the native move within the safe integer range.
    return Math.min(Number(value), Number.MAX_SAFE_INTEGER);
  }
  throw userError(400, ["moves", index, "newPosition"], "Give an unsigned 64-bit position.", "INVALID_MOVE");
}

async function resolveMoves(ctx: AdminGraphqlCtx, moves: MoveInput[]) {
  if (!moves.length || moves.length > 250) throw userError(400, ["moves"], "Give 1 to 250 moves.", "INVALID_MOVE");
  const parsed = moves.map(move => parseTypedGid(move.id, "Product"));
  const uuids = parsed.flatMap(key => key?.kind === "uuid" ? [key.id] : []);
  const legacyIds = parsed.flatMap(key => key?.kind === "legacy" ? [key.legacyId] : []);
  const rows = await ctx.db.select({ id: products.id, legacyId: products.legacyId }).from(products).where(and(
    eq(products.orgId, ctx.orgId), or(inArray(products.id, uuids), inArray(products.legacyId, legacyIds)),
  ));
  const byId = new Map(rows.flatMap(row => [[row.id, row.id] as const, [String(row.legacyId), row.id] as const]));
  return reorderInput({ moves: parsed.map((key, i) => ({
    id: key && byId.get(key.kind === "uuid" ? key.id : String(key.legacyId)),
    newPosition: movePosition(moves[i].newPosition, i),
  })) });
}

export const completedJob = (id: string) => ({ id: adminGid("Job", id), done: true });

const jobScopes = new Map<string, string>([
  ["cm.redirect.bulk_delete", "read_online_store_navigation"],
  ["cm.draft_order.bulk", "read_draft_orders"],
  ["cm.discount.bulk", "read_discounts"],
  ["cm.discount.redeem_codes_delete", "read_discounts"],
  ["cm.collection.reorder_products", "read_products"],
  ["cm.order.cancel", "read_orders"],
  ["cm.product_media.reorder", "read_products"],
  ["cm.shipping_profile.delete", "read_shipping"],
]);

export const catalogLifecycleQueryResolvers = {
  async job(_parent: unknown, { id }: { id: string }, ctx: AdminGraphqlCtx) {
    const key = parseTypedGid(id, "Job");
    if (key?.kind !== "uuid") return null;
    const [row] = await ctx.db.select({ id: govRequests.id, action: govRequests.action }).from(govRequests).where(and(
      eq(govRequests.orgId, ctx.orgId), eq(govRequests.id, key.id), eq(govRequests.requesterId, ctx.credential.actor.id),
      eq(govRequests.status, "executed"),
    ));
    if (!row) return bulkCycleJob(ctx, key.id);
    const scope = jobScopes.get(row.action);
    if (!scope || (ctx.credential.app && !satisfies(ctx.credential.app.scopes, [scope]))) return null;
    return completedJob(row.id);
  },
};

export const catalogLifecycleMutationResolvers = {
  async productDelete(_parent: unknown, args: { input: { id: string }; synchronous?: boolean | null }, ctx: AdminGraphqlCtx) {
    const shop = () => shopNode(ctx);
    const field = ["input", "id"];
    const action = "cm.product.delete";
    try {
      synchronousOnly(args.synchronous);
      const params = await catalogSnapshot(ctx, action, args, async () => {
        const row = await findProductByGid(ctx, args.input.id);
        if (!row) throw userError(404, field, "Product not found.", "NOT_FOUND");
        const variantVersions = memberVersions(await variantMembers(ctx.db, ctx.orgId, row.id));
        return { productId: args.input.id, id: row.id, expectedVersion: row.version, variantVersions };
      });
      const ran = await runGoverned(ctx, action, params, { field });
      if (!ran.ok) return { shop, deletedProductId: null, userErrors: ran.userErrors };
      const saved = shownBody(ran.result) as { legacyId: number };
      ctx.memo.clear();
      return { shop, deletedProductId: adminGid("Product", saved.legacyId), userErrors: [] };
    } catch (error) {
      const userErrors = mapWriteError(error, field);
      if (!userErrors) throw error;
      return { shop, deletedProductId: null, userErrors };
    }
  },

  async productDuplicate(_parent: unknown, args: ProductDuplicate, ctx: AdminGraphqlCtx) {
    const shop = () => shopNode(ctx);
    const field = ["productId"];
    const action = "cm.product.duplicate";
    try {
      synchronousOnly(args.synchronous);
      const params = await catalogSnapshot(ctx, action, args, async () => {
        const row = await findProductByGid(ctx, args.productId);
        if (!row) throw userError(404, field, "Product not found.", "NOT_FOUND");
        const body = {
          newTitle: args.newTitle, newStatus: args.newStatus ?? row.status.toUpperCase(),
          includeImages: args.includeImages ?? false, includeTranslations: args.includeTranslations ?? false,
          publicationDigest: (await duplicatePublications(ctx.db, ctx.orgId, "product", row.id)).digest,
          expectedVersion: row.version, variantVersions: memberVersions(await variantMembers(ctx.db, ctx.orgId, row.id)),
        };
        duplicateInput(body);
        return { productId: args.productId, id: row.id, body };
      });
      const ran = await runGoverned(ctx, action, params, { field });
      if (!ran.ok) return { shop, newProduct: null, userErrors: ran.userErrors };
      const saved = shownBody(ran.result) as { newProduct: { id: string } };
      const row = await findProductByGid(ctx, adminGid("Product", saved.newProduct.id));
      ctx.memo.clear();
      return { shop, newProduct: row ? productNode(ctx, row) : null, userErrors: [] };
    } catch (error) {
      const userErrors = mapWriteError(error, field);
      if (!userErrors) throw error;
      return { shop, newProduct: null, userErrors };
    }
  },

  async collectionDuplicate(_parent: unknown, { input }: { input: CollectionDuplicate }, ctx: AdminGraphqlCtx) {
    const field = ["input", "collectionId"];
    const action = "cm.collection.duplicate";
    try {
      const params = await catalogSnapshot(ctx, action, input, async () => {
        const body = collectionDuplicateInput(input);
        const row = await findCollectionByGid(ctx, input.collectionId);
        if (!row) throw userError(404, field, "Collection not found.", "COLLECTION_NOT_FOUND");
        if (body.copyPublications) body.publicationDigest = (await duplicatePublications(ctx.db, ctx.orgId, "collection", row.id)).digest;
        return { collectionId: input.collectionId, id: row.id, expectedVersion: row.version, body };
      });
      const ran = await runGoverned(ctx, action, params, { field, allowedCodes: DUPLICATE_CODES });
      if (!ran.ok) return { collection: null, userErrors: ran.userErrors };
      const saved = shownBody(ran.result) as { id: string };
      const row = await findCollectionByGid(ctx, adminGid("Collection", saved.id));
      ctx.memo.clear();
      return { collection: row ? collectionNode(ctx, row) : null, job: null, userErrors: [] };
    } catch (error) {
      const userErrors = mapWriteError(error, field, DUPLICATE_CODES);
      if (!userErrors) throw error;
      return { collection: null, userErrors };
    }
  },

  async collectionReorderProducts(_parent: unknown, args: { id: string; moves: MoveInput[] }, ctx: AdminGraphqlCtx) {
    const field = ["id"];
    const action = "cm.collection.reorder_products";
    try {
      const params = await catalogSnapshot(ctx, action, args, async () => {
        const row = await findCollectionByGid(ctx, args.id);
        if (!row) throw userError(404, field, "Collection not found.", "COLLECTION_NOT_FOUND");
        return { collectionId: args.id, id: row.id, expectedVersion: row.version, body: { moves: await resolveMoves(ctx, args.moves) } };
      });
      const ran = await runGoverned(ctx, action, params, { field, allowedCodes: REORDER_CODES, fallbackCode: "INVALID_MOVE" });
      if (!ran.ok) return { job: null, userErrors: ran.userErrors };
      ctx.memo.clear();
      return { job: completedJob(ran.request.id), userErrors: [] };
    } catch (error) {
      const userErrors = mapWriteError(error, field, REORDER_CODES, "INVALID_MOVE");
      if (!userErrors) throw error;
      return { job: null, userErrors };
    }
  },
};
