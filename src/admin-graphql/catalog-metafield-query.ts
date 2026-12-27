import { and, eq, sql } from "drizzle-orm";
import { metafieldDigest } from "../content/data.ts";
import { jsonValue } from "../content/values.ts";
import { iso } from "../format.ts";
import { customers, metafieldDefinitions as definitions, metafields, type MetafieldOwnerType } from "../db/schema.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid } from "./gids.ts";

type MetafieldResult = Pick<typeof metafields.$inferSelect, "namespace" | "key" | "type" | "value" | "id" | "orgId" | "ownerId"> & {
  createdAt: Date | string;
  updatedAt: Date | string;
  ownerType: string;
  legacyId: bigint | number;
};

export function metafieldNode(field: MetafieldResult) {
  return {
    __typename: "Metafield",
    orgId: field.orgId,
    ownerId: field.ownerId,
    id: adminGid("Metafield", field.legacyId),
    legacyResourceId: String(field.legacyId),
    ownerType: field.ownerType,
    namespace: field.namespace,
    key: field.key,
    type: field.type,
    value: field.value,
    createdAt: iso(field.createdAt),
    updatedAt: iso(field.updatedAt),
    compareDigest: () => metafieldDigest(field.orgId, field),
    sizeInBytes: () => Buffer.byteLength(field.value),
    jsonValue: () => jsonValue(field.type, field.value),
  };
}

export function merchantMetafieldScope(ctx: AdminGraphqlCtx, ownerType?: MetafieldOwnerType, ownerId?: string) {
  // A definition can be app-owned even when the namespace isn't reserved.
  return and(eq(metafields.orgId, ctx.orgId), ownerType ? eq(metafields.ownerType, ownerType) : undefined, ownerId == null ? undefined : eq(metafields.ownerId, ownerId),
    ownerType === "CUSTOMER" ? sql`exists (select 1 from ${customers} where ${customers.orgId} = ${metafields.orgId}
      and ${customers.id} = ${metafields.ownerId} and ${customers.redactedAt} is null)` : undefined,
    sql`${metafields.namespace} not like 'app--%' and ${metafields.namespace} not like '$app%'`,
    sql`not exists (select 1 from ${definitions} where ${definitions.orgId} = ${metafields.orgId}
      and ${definitions.ownerType} = ${metafields.ownerType} and ${definitions.namespace} = ${metafields.namespace}
      and ${definitions.key} = ${metafields.key} and ${definitions.appId} is not null)`)!;
}
