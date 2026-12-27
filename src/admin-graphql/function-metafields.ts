import { GraphQLError } from "graphql";
import { selectedNamespace } from "../apps/metafield-namespace.ts";
import { satisfies } from "../apps/scopes.ts";
import type { TransformMetafield } from "../db/schema.ts";
import { functionAppLegacyId } from "../governance/function-metafields.ts";
import { metafieldNode } from "./catalog-metafield-query.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { checkInputSize, paginate, type PageArgs } from "./paging.ts";

type Registration = {
  id: string; orgId: string; appId: string; installationId: string;
  createdAt: Date; updatedAt?: Date; metafields: TransformMetafield[];
};
const ownerScopes = {
  CARTTRANSFORM: "read_cart_transforms",
  PAYMENT_CUSTOMIZATION: "read_payment_customizations",
  DELIVERY_CUSTOMIZATION: "read_delivery_customizations",
  VALIDATION: "read_validations",
} as const;
type OwnerType = keyof typeof ownerScopes;
type MetafieldArgs = PageArgs & { namespace?: string | null; keys?: string[] | null };

export function functionField(row: Registration, ownerType: OwnerType, value: TransformMetafield, owner: () => unknown) {
  if (!value.legacyId) throw new Error("Function metafield has no legacy ID.");
  return {
    ...metafieldNode({
      ...value, id: value.legacyId, legacyId: BigInt(value.legacyId), ownerType, ownerId: row.id,
      orgId: row.orgId, createdAt: value.createdAt ?? row.createdAt, updatedAt: value.updatedAt ?? row.updatedAt ?? row.createdAt,
    }),
    // Resolve the same snapshot on a replay, even if this registration has since been removed.
    functionOwner(ctx: AdminGraphqlCtx) {
      const app = ctx.credential.app;
      const grant = ownerScopes[ownerType];
      if (!app || !satisfies(app.scopes, [grant]) || row.orgId !== ctx.orgId ||
          row.installationId !== app.installationId || row.appId !== app.appId) return null;
      return owner();
    },
  };
}

export function functionMetafields(ctx: AdminGraphqlCtx, row: Registration, ownerType: OwnerType, owner: () => unknown) {
  const appId = () => once(ctx, "function-app-id", () => functionAppLegacyId(ctx.db, ctx.orgId, row));
  const fieldNode = (field: TransformMetafield) => functionField(row, ownerType, field, owner);
  return {
    metafield: async ({ namespace, key }: { namespace?: string | null; key: string }) => {
      const resolved = selectedNamespace(namespace, await appId());
      const match = row.metafields.find(field => field.namespace === resolved && field.key === key);
      return match ? fieldNode(match) : null;
    },
    metafields: async (args: MetafieldArgs) => {
      if (args.keys) checkInputSize("keys", args.keys.length);
      const legacyId = args.namespace != null || args.keys?.length ? await appId() : undefined;
      const namespace = selectedNamespace(args.namespace, legacyId);
      const keys = args.keys && new Set(args.keys.map(key => {
        const at = key.indexOf(".");
        if (at < 1) throw new GraphQLError("Metafield keys must be qualified by namespace.", { extensions: { code: "BAD_USER_INPUT" } });
        const requested = selectedNamespace(key.slice(0, at), legacyId);
        return requested ? requested + key.slice(at) : null;
      }));
      const fields = row.metafields.filter(field =>
        (args.namespace == null || namespace === field.namespace) && (!keys || keys.has(field.namespace + "." + field.key)));
      return paginate("Metafield", fields, field => field.legacyId!, args, field => fieldNode(field));
    },
  };
}
