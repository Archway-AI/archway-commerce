import { and, eq, or, sql } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { metafields, type MetafieldOwnerType } from "../db/schema.ts";
import { merchantMetafieldScope, metafieldNode } from "./catalog-metafield-query.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { checkInputSize, paginateInSql, type PageArgs } from "./paging.ts";

export function merchantMetafields(ctx: AdminGraphqlCtx, ownerType: MetafieldOwnerType, ownerId: string) {
  const scope = merchantMetafieldScope(ctx, ownerType, ownerId);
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
      const [field] = await ctx.db.select().from(metafields).where(and(scope, eq(metafields.namespace, namespace), eq(metafields.key, key)));
      return field ? metafieldNode(field) : null;
    },
    metafields: (args: PageArgs & { namespace?: string | null; keys?: string[] | null }) => {
      checkReader();
      if (args.keys != null) checkInputSize("keys", args.keys.length);
      const keys = args.keys?.map((value) => {
        const at = value.indexOf(".");
        if (at < 1) throw new GraphQLError("Metafield keys must be qualified by namespace.", { extensions: { code: "BAD_USER_INPUT" } });
        return and(eq(metafields.namespace, value.slice(0, at)), eq(metafields.key, value.slice(at + 1)));
      });
      const filter = and(args.namespace == null ? undefined : eq(metafields.namespace, args.namespace),
        keys ? or(...keys) ?? sql`false` : undefined);
      return paginateInSql(ctx.db, metafields, "Metafield", scope, filter, { columns: [metafields.legacyId] }, args, metafieldNode);
    },
  };
}
