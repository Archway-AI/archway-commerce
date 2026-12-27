import { and, eq, isNull, sql } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { collections, customers, metafieldDefinitions as definitions, metafields, type MetafieldOwnerType } from "../db/schema.ts";
import { gid } from "../format.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { resolveNodeById } from "./queries.ts";

type CustomId = { namespace?: string | null; key: string; value: string };
type Identifier = { id?: string; handle?: string; emailAddress?: string; phoneNumber?: string; customId?: CustomId };
type Kind = "Location" | "ProductVariant" | "Order" | "Customer" | "Collection";

function invalid(message: string): never {
  throw new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

// A plain metafield value is never an identifier. Definition and value must agree on the shop and entire key.
export async function uniqueOwnerId(ctx: AdminGraphqlCtx, ownerType: MetafieldOwnerType, customId: CustomId): Promise<string | null> {
  const { namespace, key, value } = customId;
  if (!namespace || namespace.startsWith("$app") || namespace.startsWith("app--")) return null;
  const d = definitions, m = metafields;
  const rows = await ctx.db.select({ id: m.ownerId }).from(m).innerJoin(d, and(
    eq(d.orgId, m.orgId), eq(d.ownerType, m.ownerType), eq(d.namespace, m.namespace), eq(d.key, m.key),
  )).where(and(
    eq(m.orgId, ctx.orgId), eq(m.ownerType, ownerType), eq(m.namespace, namespace), eq(m.key, key), eq(m.value, value),
    isNull(d.appId), eq(d.uniqueValues, true),
  )).limit(2);
  return rows.length === 1 ? rows[0].id : null;
}

function byIdentifier(kind: Kind, ownerType: MetafieldOwnerType) {
  return async (_: unknown, { identifier }: { identifier: Identifier }, ctx: AdminGraphqlCtx) => {
    if (Object.values(identifier).filter((v) => v != null).length !== 1) invalid("Supply exactly one identifier.");
    const { id, customId, handle, emailAddress, phoneNumber } = identifier;
    if (id != null) return resolveNodeById(ctx, id, kind);
    if (kind === "Customer" && !ctx.canReadPii) {
      throw new GraphQLError("Personal data access is required to search these identifiers.", { extensions: { code: "ACCESS_DENIED" } });
    }
    let owner: string | null = null;
    if (customId) {
      owner = await uniqueOwnerId(ctx, ownerType, customId);
    } else if (kind === "Collection" && handle != null) {
      const [row] = await ctx.db.select({ id: collections.id }).from(collections)
        .where(and(eq(collections.orgId, ctx.orgId), eq(collections.handle, handle)));
      owner = row?.id ?? null;
    } else if (kind === "Customer" && (emailAddress != null || phoneNumber != null)) {
      const match = emailAddress != null ? sql`lower(${customers.email}) = ${emailAddress.trim().toLowerCase()}` : eq(customers.phone, phoneNumber!.trim());
      const rows = await ctx.db.select({ id: customers.id }).from(customers)
        .where(and(eq(customers.orgId, ctx.orgId), isNull(customers.redactedAt), match)).limit(2);
      if (rows.length === 1) owner = rows[0].id;
    }
    // Reuse the normal node projection and its order history window even for a custom identifier.
    return owner ? resolveNodeById(ctx, gid(kind, owner), kind) : null;
  };
}

export const identifierQueryResolvers = {
  locationByIdentifier: byIdentifier("Location", "LOCATION"),
  collectionByIdentifier: byIdentifier("Collection", "COLLECTION"),
  customerByIdentifier: byIdentifier("Customer", "CUSTOMER"),
  orderByIdentifier: byIdentifier("Order", "ORDER"),
  productVariantByIdentifier: byIdentifier("ProductVariant", "PRODUCTVARIANT"),
};
