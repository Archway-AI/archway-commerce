import { and, eq, inArray } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { accessDenied, metafieldReadScopes } from "../apps/guard.ts";
import { satisfies } from "../apps/scopes.ts";
import { readFiles } from "../content/data.ts";
import { parseReferenceGid, parseType, referencedGids, REFERENCE_TARGETS } from "../content/values.ts";
import { articles, collections, metafields, pages, products, variants, type MetafieldOwnerType } from "../db/schema.ts";
import { transformMetafieldById } from "./cart-transforms.ts";
import type { functionField } from "./function-metafields.ts";
import { paymentMetafieldById } from "./payment-customizations.ts";
import { deliveryMetafieldById } from "./delivery-customizations.ts";
import { validationMetafieldById } from "./validations.ts";
import { merchantMetafieldScope, metafieldNode } from "./catalog-metafield-query.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { articleNode, pageNode } from "./editorial.ts";
import { fileNode } from "./file-nodes.ts";
import { adminGid, legacyIdFromString, parseTypedGid } from "./gids.ts";
import { ownerNames, simpleMetafieldOwner } from "./metafield-definitions.ts";
import { referencedMetaobjects } from "./metaobjects.ts";
import { paginate, type PageArgs } from "./paging.ts";
import { collectionNode, customerNode, findCustomerByGid, productNode, resolveNodeById, shopNode, variantNode } from "./queries.ts";

function requireReader(ctx: AdminGraphqlCtx, field: string, type: string) {
  const app = ctx.credential.app;
  if (!app) return;
  const need = REFERENCE_TARGETS.file_reference.includes(type) ? ["read_files"] : metafieldReadScopes(type);
  if (!need?.length) throw new GraphQLError("Merchant access required.", { extensions: { code: "ACCESS_DENIED" } });
  if (!satisfies(app.scopes, need)) throw accessDenied(field, need);
}

export async function metafieldOwner(parent: unknown, _args: unknown, ctx: AdminGraphqlCtx) {
  const row = parent as ReturnType<typeof metafieldNode>;
  if (row.ownerType === "CARTTRANSFORM" || row.ownerType === "PAYMENT_CUSTOMIZATION" ||
      row.ownerType === "DELIVERY_CUSTOMIZATION" || row.ownerType === "VALIDATION") {
    return (parent as ReturnType<typeof functionField>).functionOwner(ctx);
  }
  if (row.orgId !== ctx.orgId || !Object.hasOwn(ownerNames, row.ownerType)) return null;
  const type = ownerNames[row.ownerType as MetafieldOwnerType];
  if (type === "Market" && ctx.credential.app && !satisfies(ctx.credential.app.scopes, ["read_markets"])) {
    throw accessDenied("owner", ["read_markets"]);
  }
  requireReader(ctx, "owner", type);
  if (type === "Shop") return row.ownerId === ctx.orgId ? shopNode(ctx) : null;
  if (["Customer", "Order"].includes(type) && !ctx.canReadPii) {
    throw new GraphQLError("Personal data access is required for private metafields.", { extensions: { code: "ACCESS_DENIED" } });
  }
  const id = adminGid(type, row.ownerId);
  if (type === "Customer") {
    const customer = await findCustomerByGid(ctx, id);
    return customer && !customer.redactedAt ? customerNode(ctx, customer) : null;
  }
  return resolveNodeById(ctx, id);
}

export async function resolveMetafieldNode(ctx: AdminGraphqlCtx, rawId: string) {
  const id = parseTypedGid(rawId, "Metafield");
  if (!id) return null;
  const [row] = await ctx.db.select().from(metafields).where(and(merchantMetafieldScope(ctx),
    id.kind === "uuid" ? eq(metafields.id, id.id) : eq(metafields.legacyId, id.legacyId)));
  if (!row) {
    if (id.kind !== "legacy") return null;
    return await transformMetafieldById(ctx, id.legacyId) ?? await paymentMetafieldById(ctx, id.legacyId) ??
      await deliveryMetafieldById(ctx, id.legacyId) ?? validationMetafieldById(ctx, id.legacyId);
  }
  const node = metafieldNode(row);
  if (row.ownerType === "MARKET") {
    // Access to the value alone does not grant the nested Market.
    requireReader(ctx, "node", "Market");
    return await simpleMetafieldOwner(ctx, "Market", adminGid("Market", row.ownerId)) ? node : null;
  }
  return await metafieldOwner(node, {}, ctx) ? node : null;
}

async function loadTargets(ctx: AdminGraphqlCtx, type: string, ids: bigint[]) {
  switch (type) {
    case "Product":
      return (await ctx.db.select().from(products).where(and(eq(products.orgId, ctx.orgId), inArray(products.legacyId, ids))))
        .map((row) => productNode(ctx, row));
    case "ProductVariant":
      return (await ctx.db.select({ variant: variants, product: products }).from(variants)
        .innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
        .where(and(eq(variants.orgId, ctx.orgId), inArray(variants.legacyId, ids))))
        .map(({ variant, product }) => variantNode(ctx, variant, product));
    case "Collection":
      return (await ctx.db.select().from(collections).where(and(eq(collections.orgId, ctx.orgId), inArray(collections.legacyId, ids))))
        .map((row) => collectionNode(ctx, row));
    case "Page":
      return (await ctx.db.select().from(pages).where(and(eq(pages.orgId, ctx.orgId), inArray(pages.legacyId, ids))))
        .map((row) => pageNode(ctx, row));
    case "Article":
      return (await ctx.db.select().from(articles).where(and(eq(articles.orgId, ctx.orgId), inArray(articles.legacyId, ids))))
        .map((row) => articleNode(ctx, row));
    case "Metaobject":
      return referencedMetaobjects(ctx, ids.map(String));
    case "File":
      return (await readFiles(ctx.db, ctx.orgId, ids.map(String))).map(fileNode);
    default:
      return [];
  }
}

// Batch by backing relation and restore the stored order, including repeated references.
async function targets(parent: unknown, ctx: AdminGraphqlCtx, list: boolean) {
  const { type, value } = parent as { type: string; value: string | null };
  const parsed = parseType(type);
  if (!value || parsed?.list !== list || !REFERENCE_TARGETS[parsed.base]) return null;
  const groups = new Map<string, Set<bigint>>();
  const keys: string[] = [];
  for (const gid of referencedGids(type, value)) {
    const ref = parseReferenceGid(gid);
    if (!ref || ref.type === "TaxonomyValue" || !REFERENCE_TARGETS[parsed.base].includes(ref.type)) continue;
    const id = legacyIdFromString(ref.id);
    if (id == null) continue;
    const name = ref.type === "OnlineStorePage" ? "Page" : ref.type;
    requireReader(ctx, list ? "references" : "reference", name);
    const group = REFERENCE_TARGETS.file_reference.includes(name) ? "File" : name;
    if (!groups.has(group)) groups.set(group, new Set());
    groups.get(group)!.add(id);
    keys.push(adminGid(name, id));
  }
  const batches = await Promise.all([...groups].map(([group, ids]) => {
    const key = `metafield-targets:${group}:${[...ids].sort().join(",")}`;
    return once(ctx, key, () => loadTargets(ctx, group, [...ids]));
  }));
  const byId = new Map<string, { id: string }>();
  for (const batch of batches) for (const node of batch) byId.set(node.id, node);
  return keys.flatMap((key, index) => {
    const node = byId.get(key);
    return node ? [{ node, index }] : [];
  });
}

export async function metaobjectThumbnail(parent: unknown, _args: unknown, ctx: AdminGraphqlCtx) {
  const { type, value } = parent as { type: string; value: string | null };
  if (type === "color" && value) return { hex: value };
  if (type !== "file_reference") return null;
  const file = (await targets(parent, ctx, false))?.[0]?.node;
  return file ? { file } : null;
}

export const referenceResolvers = {
  reference: async (parent: unknown, _args: unknown, ctx: AdminGraphqlCtx) => (await targets(parent, ctx, false))?.[0]?.node ?? null,
  references: async (parent: unknown, args: PageArgs, ctx: AdminGraphqlCtx) => {
    const rows = await targets(parent, ctx, true);
    return rows && paginate("MetafieldReference", rows, (row) => String(row.index), args, (row) => row.node);
  },
};
