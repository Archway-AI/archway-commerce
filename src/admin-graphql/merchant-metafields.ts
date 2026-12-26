import { and, eq, or, sql } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { metafieldDefinitions as definitions, metafields } from "../db/schema.ts";
import { metafieldNode } from "./catalog-metafield-query.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { checkInputSize, paginateInSql, type PageArgs } from "./paging.ts";

export function merchantMetafields(ctx: AdminGraphqlCtx, ownerType: "ARTICLE" | "BLOG" | "PAGE" | "LOCATION", ownerId: string) {
  // Only merchant fields are visible here, including when an app uses a non-reserved namespace.
  const scope = and(eq(metafields.orgId, ctx.orgId), eq(metafields.ownerType, ownerType), eq(metafields.ownerId, ownerId),
    sql`${metafields.namespace} not like 'app--%' and ${metafields.namespace} not like '$app%'`,
    sql`not exists (select 1 from ${definitions} where ${definitions.orgId} = ${metafields.orgId}
      and ${definitions.ownerType} = ${metafields.ownerType} and ${definitions.namespace} = ${metafields.namespace}
      and ${definitions.key} = ${metafields.key} and ${definitions.appId} is not null)`)!;
  return {
    metafield: async ({ namespace, key }: { namespace?: string | null; key: string }) => {
      if (!namespace) return null;
      const [field] = await ctx.db.select().from(metafields).where(and(scope, eq(metafields.namespace, namespace), eq(metafields.key, key)));
      return field ? metafieldNode(field) : null;
    },
    metafields: (args: PageArgs & { namespace?: string | null; keys?: string[] | null }) => {
      if (args.keys != null) checkInputSize("keys", args.keys.length);
      const keys = args.keys?.map((value) => {
        const at = value.indexOf(".");
        if (at < 1) throw new GraphQLError("Metafield keys must be qualified by namespace.", { extensions: { code: "BAD_USER_INPUT" } });
        return and(eq(metafields.namespace, value.slice(0, at)), eq(metafields.key, value.slice(at + 1)));
      });
      const filter = and(scope, args.namespace == null ? undefined : eq(metafields.namespace, args.namespace),
        keys ? or(...keys) ?? sql`false` : undefined);
      return paginateInSql(ctx.db, metafields, "Metafield", scope, filter, { columns: [metafields.legacyId] }, args, metafieldNode);
    },
  };
}
