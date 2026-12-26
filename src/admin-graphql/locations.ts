import { and, eq, isNotNull, or } from "drizzle-orm";
import { userError } from "../admin/input.ts";
import { fulfillmentServices, locations, metafieldDefinitions as definitions, metafields } from "../db/schema.ts";
import { shownBody } from "../governance/run.ts";
import { parseLocation } from "../locations/input.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { parseTypedGid } from "./gids.ts";
import { merchantMetafields } from "./merchant-metafields.ts";
import { mapWriteError, runGoverned, type GenericUserError } from "./mutations.ts";
import { findLocationByGid, locationNode } from "./queries.ts";

type Location = typeof locations.$inferSelect;
type Field = { id?: string | null; namespace?: string | null; key?: string | null; type?: string | null; value?: string | null };
type Input = { name?: string | null; address?: Record<string, string | null> | null; fulfillsOnlineOrders?: boolean | null; metafields?: Field[] | null };
type Args = { input?: Input; id?: string; locationId?: string; destinationLocationId?: string | null };
type Action = "cm.location.create" | "cm.location.update" | "cm.location.activate" | "cm.location.deactivate";

// A deactivated fulfillment service still owns its location. Its lifecycle is managed by the service actions.
function serviceLocations(ctx: AdminGraphqlCtx) {
  return once(ctx, "location:serviceIds", async () => {
    const rows = await ctx.db.select({ id: fulfillmentServices.locationId }).from(fulfillmentServices)
      .where(eq(fulfillmentServices.orgId, ctx.orgId));
    return new Set(rows.map((r) => r.id));
  });
}

export function locationDetails(ctx: AdminGraphqlCtx, loc: Location) {
  return {
    isFulfillmentService: async () => (await serviceLocations(ctx)).has(loc.id),
    ...merchantMetafields(ctx, "LOCATION", loc.id),
  };
}

async function locationInput(ctx: AdminGraphqlCtx, input: Input, ownerId?: string) {
  const parsed = parseLocation(input, !ownerId);
  if (!input.metafields?.length) return parsed;
  const ids = input.metafields.map((field) => parseTypedGid(field.id, "Metafield"));
  const targets = ids.flatMap((id) => id == null ? [] : [id.kind === "uuid" ? eq(metafields.id, id.id) : eq(metafields.legacyId, id.legacyId)]);
  const existing = ownerId && targets.length ? await ctx.db.select({
    id: metafields.id, legacyId: metafields.legacyId, namespace: metafields.namespace, key: metafields.key, type: metafields.type,
  }).from(metafields).where(and(
    eq(metafields.orgId, ctx.orgId), eq(metafields.ownerType, "LOCATION"), eq(metafields.ownerId, ownerId), or(...targets),
  )) : [];
  const fields = input.metafields.map((field, i) => {
    const id = ids[i];
    const saved = id && existing.find((row) => id.kind === "uuid" ? row.id === id.id : row.legacyId === id.legacyId);
    if (field.id != null && (!saved || (field.namespace != null && field.namespace !== saved.namespace) || (field.key != null && field.key !== saved.key))) {
      throw userError(400, ["metafields", i, "id"], "The metafield ID must identify this location's field.", "INVALID");
    }
    const namespace = saved?.namespace ?? field.namespace;
    if (namespace?.trim().startsWith("app--") || namespace?.trim().startsWith("$app")) {
      throw userError(400, ["metafields", i, "namespace"], "This namespace is reserved for an app.", "APP_NOT_AUTHORIZED");
    }
    return { namespace, key: saved?.key ?? field.key, type: field.type ?? saved?.type, value: field.value };
  });
  const keys = fields.map(({ namespace, key }) => and(eq(definitions.namespace, namespace?.trim() ?? ""), eq(definitions.key, key?.trim() ?? "")));
  const [appField] = await ctx.db.select({ id: definitions.id }).from(definitions).where(and(
    eq(definitions.orgId, ctx.orgId), eq(definitions.ownerType, "LOCATION"), isNotNull(definitions.appId), or(...keys),
  )).limit(1);
  if (appField) throw userError(400, ["metafields"], "An app manages this metafield.", "APP_NOT_AUTHORIZED");
  return { ...parsed, metafields: fields };
}

async function prepare(ctx: AdminGraphqlCtx, action: Action, args: Args) {
  if (action === "cm.location.create") return { merchantOnly: true, body: await locationInput(ctx, args.input!) };
  const edit = action === "cm.location.update";
  const field = edit ? "id" : "locationId";
  const current = await findLocationByGid(ctx, args[field]!);
  if (!current) throw userError(404, [field], "Location not found.", "NOT_FOUND");
  const { id } = current;
  const services = await serviceLocations(ctx);
  if (services.has(id)) {
    if (edit && args.input?.fulfillsOnlineOrders != null) {
      throw userError(400, ["fulfillsOnlineOrders"], "The fulfillment service controls this setting.", "CANNOT_MODIFY_ONLINE_ORDER_FULFILLMENT_FOR_FS_LOCATION");
    }
    throw userError(400, [field], "Manage this location through its fulfillment service.", "SERVICE_LOCATION");
  }
  if (edit) return { id, merchantOnly: true, body: await locationInput(ctx, args.input!, id) };
  if (args.destinationLocationId == null) return { id };
  const destination = await findLocationByGid(ctx, args.destinationLocationId);
  if (!destination) throw userError(404, ["destinationLocationId"], "Destination not found.", "DESTINATION_LOCATION_NOT_FOUND_OR_INACTIVE");
  if (id === destination.id) throw userError(400, ["destinationLocationId"], "Choose a different destination.", "DESTINATION_LOCATION_IS_THE_SAME_LOCATION");
  if (services.has(destination.id)) {
    throw userError(400, ["destinationLocationId"], "Choose a merchant-managed destination.", "DESTINATION_LOCATION_NOT_SHOPIFY_MANAGED");
  }
  return { id, body: { destinationLocationId: destination.id } };
}

const deactivateCodes: Record<string, string> = {
  CANNOT_DISABLE_DEFAULT_LOCATION: "PERMANENTLY_BLOCKED_FROM_DEACTIVATION_ERROR",
  SERVICE_LOCATION: "PERMANENTLY_BLOCKED_FROM_DEACTIVATION_ERROR",
  LOCATION_HAS_INVENTORY: "HAS_ACTIVE_INVENTORY_ERROR",
  LOCATION_HAS_FULFILLMENT_ORDERS: "HAS_FULFILLMENT_ORDERS_ERROR",
  LOCATION_HAS_ACTIVE_TRANSFERS: "HAS_ACTIVE_TRANSFERS_ERROR",
};

function write(action: Action) {
  const activate = action === "cm.location.activate";
  const deactivate = action === "cm.location.deactivate";
  const lifecycle = activate || deactivate;
  const errorsKey = activate ? "locationActivateUserErrors" : deactivate ? "locationDeactivateUserErrors" : "userErrors";
  const field = lifecycle ? ["locationId"] : ["input"];
  const fallback = deactivate ? "TEMPORARILY_BLOCKED_FROM_DEACTIVATION_ERROR" : activate ? "GENERIC_ERROR" : "INVALID";
  const codes = new Set(["PENDING_APPROVAL", "GOVERNANCE_DENIED",
    ...(lifecycle ? ["NOT_FOUND", "IDEMPOTENCY_KEY_PARAMETER_MISMATCH"] : ["INVALID_VALUE", "TOO_SHORT", "TOO_LONG", "TAKEN", "BLANK", "APP_NOT_AUTHORIZED"]),
    ...(deactivate ? [...Object.keys(deactivateCodes), "DESTINATION_LOCATION_NOT_FOUND_OR_INACTIVE", "DESTINATION_LOCATION_IS_THE_SAME_LOCATION",
      "DESTINATION_LOCATION_NOT_SHOPIFY_MANAGED", "CANNOT_DISABLE_ONLINE_ORDER_FULFILLMENT"] : []),
    ...(action === "cm.location.update" ? ["NOT_FOUND", "CANNOT_MODIFY_ONLINE_ORDER_FULFILLMENT_FOR_FS_LOCATION", "CANNOT_DISABLE_ONLINE_ORDER_FULFILLMENT"] : []),
  ]);
  const failure = (errors: GenericUserError[]) => ({
    location: null,
    [errorsKey]: errors.map((e) => {
      const code = e.code === "NOT_FOUND" && lifecycle ? "LOCATION_NOT_FOUND" : deactivate ? deactivateCodes[e.code] ?? e.code : e.code;
      const path = e.field ?? field;
      if (lifecycle) return { ...e, code, field: path[0] === "id" ? field : path };
      return { ...e, code, field: path[0] === "id" || path[0] === "input" ? path : ["input", ...path] };
    }),
  });
  return async (_: unknown, args: Args, ctx: AdminGraphqlCtx) => {
    try {
      const params = await prepare(ctx, action, args);
      const result = await runGoverned(ctx, action, params, { field, allowedCodes: codes, fallbackCode: fallback });
      if (!result.ok) return failure(result.userErrors);
      const saved = shownBody(result.result) as { location: Location };
      return { location: locationNode(ctx, saved.location), [errorsKey]: [] };
    } catch (error) {
      const errors = mapWriteError(error, field, codes, fallback);
      if (!errors) throw error;
      return failure(errors);
    }
  };
}

export const locationMutationResolvers = {
  locationAdd: write("cm.location.create"),
  locationEdit: write("cm.location.update"),
  locationActivate: write("cm.location.activate"),
  locationDeactivate: write("cm.location.deactivate"),
};
