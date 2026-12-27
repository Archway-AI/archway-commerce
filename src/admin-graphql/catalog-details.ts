import { and, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { variantSellable } from "../catalog/batch.ts";
import { tickBatch } from "../catalog/loaders.ts";
import { bundleComponents, collectionProducts, collections, products, variants } from "../db/schema.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { parseTypedGid } from "./gids.ts";
import { ADMIN_MAX_PAGE_SIZE } from "./paging.ts";
import { contentTranslations } from "./translations.ts";

type Stock = { sellable: number; requiresComponents: boolean };

// The storefront expression expects the alias v. It includes only active online locations
// and computes a bundle's availability from its limiting component.
export function onlineStock(ctx: AdminGraphqlCtx, variantId: string) {
  return once(ctx, "admin-online-stock:" + variantId, async () => {
    const batch = await once(ctx, "admin-online-stock", async () => tickBatch<Stock>(async (ids) => {
      const v = alias(variants, "v");
      const rows = await ctx.db.select({
        id: v.id,
        sellable: variantSellable(ctx.orgId).mapWith(Number),
        requiresComponents: sql<boolean>`exists (select 1 from ${bundleComponents}
          where ${bundleComponents.orgId} = ${ctx.orgId} and ${bundleComponents.bundleVariantId} = ${v.id})`,
      }).from(v).where(and(eq(v.orgId, ctx.orgId), inArray(v.id, ids)));
      return new Map(rows.map((row) => [row.id, row]));
    }));
    return batch(variantId);
  });
}

export function parentProductScope(productId: string, variantId?: string) {
  const component = alias(variants, "component");
  const parent = alias(variants, "parent");
  return sql`exists (
    select 1 from ${bundleComponents}
    join ${variants} as component on ${component.orgId} = ${bundleComponents.orgId} and ${component.id} = ${bundleComponents.componentVariantId}
    join ${variants} as parent on ${parent.orgId} = ${bundleComponents.orgId} and ${parent.id} = ${bundleComponents.bundleVariantId}
    where ${bundleComponents.orgId} = ${products.orgId} and ${parent.productId} = ${products.id}
      and ${component.productId} = ${productId} ${variantId ? sql`and ${component.id} = ${variantId}` : sql``}
  )`;
}

export function catalogTranslations(ctx: AdminGraphqlCtx, gid: string) {
  type Read = ReturnType<ReturnType<typeof contentTranslations>>;
  return async (args: Parameters<Read>[0]) => {
    const batch = await once(ctx, "catalog-translations", async () => tickBatch<Read>(async (ids) => {
      const readers = new Map<string, Read>();
      for (let start = 0; start < ids.length; start += ADMIN_MAX_PAGE_SIZE) {
        const lookup = contentTranslations(ctx);
        for (const id of ids.slice(start, start + ADMIN_MAX_PAGE_SIZE)) readers.set(id, lookup(id));
      }
      return readers;
    }));
    const read = await batch(gid);
    return read ? read(args) : [];
  };
}

export async function combinedListingRole(ctx: AdminGraphqlCtx, product: typeof products.$inferSelect) {
  if (product.combinedListingParentId) return "CHILD";
  const parents = await once(ctx, "catalog-listing-parents", async () => tickBatch<boolean>(async (ids) => {
    const rows = await ctx.db.selectDistinct({ id: products.combinedListingParentId }).from(products)
      .where(and(eq(products.orgId, ctx.orgId), inArray(products.combinedListingParentId, ids)));
    return new Map(rows.flatMap(({ id }) => id ? [[id, true] as const] : []));
  }));
  return await parents(product.id) ? "PARENT" : null;
}

// A single predicate serves Product.inCollection and Collection.hasProduct. A page
// asking about one target shares a membership lookup across the page's source rows.
export async function catalogMembership(ctx: AdminGraphqlCtx, sourceId: string, type: "Collection" | "Product", id: string) {
  const target = parseTypedGid(id, type);
  if (!target) return false;
  const lookup = await once(ctx, "catalog-membership:" + id, async () => tickBatch<boolean>(async (ids) => {
    const table = type === "Collection" ? collections : products;
    const source = type === "Collection" ? collectionProducts.productId : collectionProducts.collectionId;
    const member = type === "Collection" ? collectionProducts.collectionId : collectionProducts.productId;
    const rows = await ctx.db.select({ id: source }).from(collectionProducts)
      .innerJoin(table, and(eq(table.orgId, collectionProducts.orgId), eq(table.id, member)))
      .where(and(eq(collectionProducts.orgId, ctx.orgId), inArray(source, ids),
        target.kind === "uuid" ? eq(table.id, target.id) : eq(table.legacyId, target.legacyId)));
    return new Map(rows.map((row) => [row.id, true]));
  }));
  return await lookup(sourceId) ?? false;
}
