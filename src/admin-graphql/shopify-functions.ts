import { and, asc, eq, isNull, ne, or, sql } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { appInstallations, shopFunctions } from "../db/schema.ts";
import { CART_TRANSFORM_TARGET } from "../functions/targets.ts";
import { contractApp } from "./apps.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { paginate, type PageArgs } from "./paging.ts";

// Discovery belongs to the calling installation. Deployed functions are visible before
// activation, including those with no registrations. Never select Wasm or configuration.
function deployedFunctions(ctx: AdminGraphqlCtx) {
  const grant = ctx.credential.app;
  if (!grant) throw new GraphQLError("Function discovery requires an installed app.", { extensions: { code: "ACCESS_DENIED" } });
  // Check the effective token ceiling and the installation's current grant. A concurrent
  // scope downgrade must take effect even when the app credential was already resolved.
  type Installation = typeof shopFunctions.paymentInstallationId | typeof shopFunctions.deliveryInstallationId | typeof shopFunctions.validationInstallationId;
  const canRead = (resource: string) => {
    const read = "read_" + resource;
    if (!grant.scopes.has(read)) return sql`false`;
    return sql`${appInstallations.grantedScopes} && array[${read}, ${"write_" + resource}]::text[]`;
  };
  const visible = (column: Installation, resource: string) =>
    or(isNull(column), and(eq(column, grant.installationId), canRead(resource)));
  return once(ctx, "shopify-functions", async () => {
    const rows = await ctx.db.select({
      id: shopFunctions.id, title: shopFunctions.title, handle: shopFunctions.handle,
      description: shopFunctions.description, ui: shopFunctions.ui,
      apiType: shopFunctions.apiType, apiVersion: shopFunctions.apiVersion, inputQuery: shopFunctions.inputQuery,
    }).from(shopFunctions).innerJoin(appInstallations, and(
      eq(appInstallations.orgId, shopFunctions.orgId), eq(appInstallations.appId, shopFunctions.appId),
      eq(appInstallations.id, grant.installationId), isNull(appInstallations.uninstalledAt),
    )).where(and(
      eq(shopFunctions.orgId, ctx.orgId), eq(shopFunctions.appId, grant.appId),
      // Cart transforms belong to the app and have no installation column.
      or(ne(shopFunctions.target, CART_TRANSFORM_TARGET), canRead("cart_transforms")),
      visible(shopFunctions.paymentInstallationId, "payment_customizations"),
      visible(shopFunctions.deliveryInstallationId, "delivery_customizations"),
      visible(shopFunctions.validationInstallationId, "validations"),
    )).orderBy(asc(shopFunctions.createdAt), asc(shopFunctions.id));
    return rows.map(({ ui, ...row }) => ({
      ...row, appKey: grant.clientId, useCreationUi: ui.enableCreate,
      appBridge: { createPath: ui.paths.create, detailsPath: ui.paths.details },
      app: () => contractApp(ctx, grant.appId),
    }));
  });
}

export async function shopifyFunctionFor(ctx: AdminGraphqlCtx, functionId: string) {
  return (await deployedFunctions(ctx)).find(fn => fn.id === functionId) ?? null;
}

export const shopifyFunctionQueryResolvers = {
  shopifyFunction(_: unknown, args: { id: string }, ctx: AdminGraphqlCtx) {
    return shopifyFunctionFor(ctx, args.id);
  },
  async shopifyFunctions(_: unknown, args: PageArgs & { apiType?: string | null; useCreationUi?: boolean | null }, ctx: AdminGraphqlCtx) {
    const rows = (await deployedFunctions(ctx)).filter(fn =>
      (args.apiType == null || args.apiType === fn.apiType) && (args.useCreationUi == null || args.useCreationUi === fn.useCreationUi));
    return paginate("ShopifyFunction", rows, fn => fn.id, args);
  },
};
