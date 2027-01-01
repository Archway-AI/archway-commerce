import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { metafields, type MetafieldOwnerType } from "../db/schema.ts";
import { merchantMetafieldScope, metafieldNode } from "./catalog-metafield-query.ts";
import { batched, type AdminGraphqlCtx } from "./context.ts";
import { checkBound, checkInputSize, emptyConnection, paginate, paginateInSql, type PageArgs } from "./paging.ts";

type MetafieldRow = typeof metafields.$inferSelect;

export function merchantMetafields(ctx: AdminGraphqlCtx, ownerType: MetafieldOwnerType, ownerId: string) {
  function checkReader() {
    if ((ownerType === "ORDER" || ownerType === "CUSTOMER") && !ctx.canReadPii) {
      throw new GraphQLError("Personal data access is required for private metafields.", { extensions: { code: "ACCESS_DENIED" } });
    }
    if (ownerType === "SHOP" && ctx.credential.app) {
      throw new GraphQLError("Shop metafields require merchant access.", { extensions: { code: "ACCESS_DENIED" } });
    }
  }
  return {
    metafield: async ({ namespace, key }: { namespace?: string | null; key: string }) => {
      checkReader();
      if (!namespace) return null;
      const lookupKey = JSON.stringify([ownerId, namespace, key]);
      const field = await batched<MetafieldRow>(ctx, `mf-one:${ownerType}`, lookupKey, async (compositeKeys) => {
        const requests = compositeKeys.map((raw) => JSON.parse(raw) as [string, string, string]);
        const ownerIds = [...new Set(requests.map(([id]) => id))];
        const pairMap = new Map<string, [string, string]>();
        for (const [, ns, k] of requests) pairMap.set(JSON.stringify([ns, k]), [ns, k]);
        const pairs = [...pairMap.values()];
        const pairCond = pairs.length === 1
          ? and(eq(metafields.namespace, pairs[0][0]), eq(metafields.key, pairs[0][1]))
          : or(...pairs.map(([ns, k]) => and(eq(metafields.namespace, ns), eq(metafields.key, k))));
        const rows = await ctx.db.select().from(metafields).where(and(
          merchantMetafieldScope(ctx, ownerType),
          inArray(metafields.ownerId, ownerIds),
          pairCond,
        ));
        return new Map(rows.map((row) => [JSON.stringify([row.ownerId, row.namespace, row.key]), row]));
      });
      return field ? metafieldNode(field) : null;
    },
    metafields: async (args: PageArgs & { namespace?: string | null; keys?: string[] | null }) => {
      checkReader();
      if (args.keys != null) checkInputSize("keys", args.keys.length);
      const parsedKeys = args.keys?.map((value) => {
        const at = value.indexOf(".");
        if (at < 1) throw new GraphQLError("Metafield keys must be qualified by namespace.", { extensions: { code: "BAD_USER_INPUT" } });
        return [value.slice(0, at), value.slice(at + 1)] as const;
      });
      const keys = parsedKeys?.map(([ns, k]) => and(eq(metafields.namespace, ns), eq(metafields.key, k)));
      const filter = and(
        args.namespace == null ? undefined : eq(metafields.namespace, args.namespace),
        keys ? or(...keys) ?? sql`false` : undefined,
      );
      if (args.after || args.before) {
        const scope = merchantMetafieldScope(ctx, ownerType, ownerId);
        return paginateInSql(ctx.db, metafields, "Metafield", scope, filter, { columns: [metafields.legacyId] }, args, metafieldNode);
      }
      checkBound("first", args.first);
      checkBound("last", args.last);
      if (parsedKeys && parsedKeys.length === 0) return emptyConnection();
      const filterKey = JSON.stringify([args.namespace ?? null, parsedKeys ? [...parsedKeys].map(([ns, k]) => `${ns}.${k}`).sort() : null]);
      const rows = (await batched<MetafieldRow[]>(ctx, `mf-list:${ownerType}:${filterKey}`, ownerId, async (ownerIds) => {
        const fetched = await ctx.db.select().from(metafields).where(and(
          merchantMetafieldScope(ctx, ownerType),
          inArray(metafields.ownerId, ownerIds),
          filter,
        )).orderBy(asc(metafields.legacyId));
        return Map.groupBy(fetched, (row) => row.ownerId);
      })) ?? [];
      return paginate("Metafield", rows, (row) => String(row.legacyId), args, metafieldNode);
    },
  };
}
