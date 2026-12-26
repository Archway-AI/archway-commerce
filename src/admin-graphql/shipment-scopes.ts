import { or, sql, type SQLWrapper } from "drizzle-orm";
import { fulfillmentServices } from "../db/schema.ts";
import type { AdminGraphqlCtx } from "./context.ts";

/** An assigned grant follows this app's active services. Routing requires the merchant or third-party grant. */
export function shipmentLocationScope(ctx: AdminGraphqlCtx, column: SQLWrapper, mode: "read" | "write" | "route" = "read") {
  const app = ctx.credential.app;
  if (!app) return undefined;
  const grant = mode === "read" ? "read" : "write";
  const managed = app.scopes.has(`${grant}_merchant_managed_fulfillment_orders`);
  const thirdParty = app.scopes.has(`${grant}_third_party_fulfillment_orders`);
  const assigned = mode !== "route" && app.scopes.has(`${grant}_assigned_fulfillment_orders`);
  if (managed && thirdParty) return undefined;
  const service = sql`select 1 from ${fulfillmentServices} where ${fulfillmentServices.orgId} = ${ctx.orgId}
    and ${fulfillmentServices.locationId} = ${column}`;
  return or(
    managed ? sql`not exists (${service})` : undefined,
    thirdParty ? sql`exists (${service})` : undefined,
    assigned ? sql`exists (${service} and ${fulfillmentServices.active} and ${fulfillmentServices.appId} = ${app.appId})` : undefined,
  ) ?? sql`false`;
}
