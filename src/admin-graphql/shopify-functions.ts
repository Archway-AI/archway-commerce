import { and, asc, eq, isNull, or } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { appInstallations, shopFunctions } from "../db/schema.ts";
import { contractApp } from "./apps.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { paginate, type PageArgs } from "./paging.ts";

// Discovery belongs to the calling installation. Deployed functions are visible before
// activation, including those with no registrations. Never select Wasm or configuration.
function deployedFunctions(ctx: AdminGraphqlCtx) {
  const grant = ctx.credential.app;
  if (!grant) throw new GraphQLError("Function discovery requires an installed app.", { extensions: { code: "ACCESS_DENIED" } });
  return once(ctx, "shopify-functions", async () => {
    const rows = await ctx.db.select({
      id: shopFunctions.id, title: shopFunctions.title, handle: shopFunctions.handle,
      apiType: shopFunctions.apiType, apiVersion: shopFunctions.apiVersion, inputQuery: shopFunctions.inputQuery,
    }).from(shopFunctions).innerJoin(appInstallations, and(
      eq(appInstallations.orgId, shopFunctions.orgId), eq(appInstallations.appId, shopFunctions.appId),
      eq(appInstallations.id, grant.installationId), isNull(appInstallations.uninstalledAt),
    )).where(and(
      eq(shopFunctions.orgId, ctx.orgId), eq(shopFunctions.appId, grant.appId),
      or(isNull(shopFunctions.paymentInstallationId), eq(shopFunctions.paymentInstallationId, grant.installationId)),
      grant.scopes.has("read_validations")
        ? or(isNull(shopFunctions.validationInstallationId), eq(shopFunctions.validationInstallationId, grant.installationId))
        : isNull(shopFunctions.validationInstallationId),
    )).orderBy(asc(shopFunctions.createdAt), asc(shopFunctions.id));
    return rows.map(row => ({
      ...row, appKey: grant.clientId, description: null, useCreationUi: false,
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
