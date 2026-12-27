import { UserError } from "../admin/input.ts";
import { satisfies } from "../apps/scopes.ts";
import type { CustomizationRow } from "../functions/customization-store.ts";
import {
  customizationOptions, missingCustomization, type CustomizationReceipt, type CustomizationStore,
} from "../governance/customizations.ts";
import type { Params } from "../governance/port.ts";
import { shownBody } from "../governance/run.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { functionField } from "./function-metafields.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { paginate, type PageArgs } from "./paging.ts";
import { evalSearch, matchBool, matchDate, matchId, matchText, parseSearchQuery } from "./search.ts";
import { registrationFields, registrationOwner, submitRegistration } from "./function-registrations.ts";

export function customizationResolvers(store: CustomizationStore) {
  const codes = new Set([
    "CUSTOM_APP_FUNCTION_NOT_ELIGIBLE", "FUNCTION_DOES_NOT_IMPLEMENT", "FUNCTION_NOT_FOUND", "FUNCTION_PENDING_DELETION",
    "INVALID", store.ownerType + "_NOT_FOUND", store.ownerType + "_FUNCTION_NOT_ELIGIBLE",
    "MAXIMUM_ACTIVE_" + store.ownerType + "S", "REQUIRED_INPUT_FIELD", "INVALID_METAFIELDS", "MAXIMUM_" + store.ownerType + "S",
    "FUNCTION_ID_CANNOT_BE_CHANGED", "MISSING_FUNCTION_IDENTIFIER", "PENDING_APPROVAL", "GOVERNANCE_DENIED",
  ]);
  if (store.kind === "DeliveryCustomization") codes.add("UNAUTHORIZED_APP_SCOPE");

  function registrations(ctx: AdminGraphqlCtx) {
    const owner = registrationOwner(ctx);
    return once(ctx, store.kind, () => store.list(ctx.db, ctx.orgId, owner));
  }

  const globalId = (id: string) => adminGid(store.kind, id);

  function node(ctx: AdminGraphqlCtx, row: CustomizationRow | CustomizationReceipt) {
    return {
      ...registrationFields(ctx, store.kind, row, (): unknown => node(ctx, row)),
      functionId: row.functionId,
    };
  }

  async function metafieldById(ctx: AdminGraphqlCtx, legacyId: bigint) {
    const app = ctx.credential.app;
    if (!app || !satisfies(app.scopes, [store.scope])) return null;
    for (const row of await registrations(ctx)) {
      const field = row.metafields.find(item => item.legacyId === String(legacyId));
      if (field) return functionField(row, store.ownerType, field, () => node(ctx, row));
    }
    return null;
  }

  async function resolveNode(ctx: AdminGraphqlCtx, rawId: string) {
    const id = parseTypedGid(rawId, store.kind);
    if (!ctx.credential.app || !satisfies(ctx.credential.app.scopes, [store.scope]) || id?.kind !== "uuid") return null;
    const row = (await registrations(ctx)).find(item => item.id === id.id);
    return row ? node(ctx, row) : null;
  }

  const queries = {
    one(_: unknown, { id }: { id: string }, ctx: AdminGraphqlCtx) {
      return resolveNode(ctx, id);
    },
    async many(_: unknown, args: PageArgs & { query?: string | null }, ctx: AdminGraphqlCtx) {
      const expr = parseSearchQuery(args.query);
      const rows = (await registrations(ctx)).filter(row => evalSearch(expr, row, (item, field, op, value, prefix) => {
        switch (field) {
          case "id": return matchId(null, item.id, value, store.kind, op);
          case "enabled": return op === "=" && matchBool(item.enabled, value);
          case "function_id": return matchId(null, item.functionId, value, "ShopifyFunction", op);
          case "title": return op === "=" && matchText(item.title, value, prefix);
          case "created_at": return matchDate(item.createdAt, op, value);
          case "updated_at": return matchDate(item.updatedAt, op, value);
          default: return false;
        }
      }, (item, value, prefix) => matchText(item.title, value, prefix)));
      return paginate(store.kind, rows, item => item.id, args, item => node(ctx, item));
    },
  };

  async function target(ctx: AdminGraphqlCtx, owner: ReturnType<typeof registrationOwner>, rawId: string) {
    const id = parseTypedGid(rawId, store.kind);
    const item = id?.kind === "uuid" && await store.get(ctx.db, ctx.orgId, owner, id.id);
    if (!item) throw missingCustomization(store, ["id"]);
    return item;
  }

  type SaveArgs = Params & { id?: string };
  function save(operation: "create" | "update") {
    return async (_: unknown, args: SaveArgs, ctx: AdminGraphqlCtx) => {
      const result = await submitRegistration(ctx, `${store.action}.${operation}`, args, [store.field], codes, async owner => {
        const current = operation === "update" ? await target(ctx, owner, args.id!) : undefined;
        const body = await customizationOptions(store, ctx.db, ctx.orgId, owner, args[store.field] as Params, current);
        if (body.functionHandle) {
          const fn = await store.findFunction(ctx.db, ctx.orgId, owner, body.functionHandle);
          const field = [store.field, "functionHandle"];
          if (!fn) throw new UserError(404, store.label + " function not found.", { field, code: "FUNCTION_NOT_FOUND" });
          if (current && fn.id !== current.functionId) {
            throw new UserError(400, "A customization cannot switch functions.", { field, code: "FUNCTION_ID_CANNOT_BE_CHANGED" });
          }
          body.functionId = fn.id;
          body.functionVersion = fn.version;
        }
        return current ? { body, id: current.id, expectedVersion: current.version } : { body };
      });
      if (!result.ok) return { [store.field]: null, userErrors: result.userErrors };
      return { [store.field]: node(ctx, shownBody(result.result) as CustomizationReceipt), userErrors: [] };
    };
  }

  return {
    ...queries, resolveNode, metafieldById,
    create: save("create"),
    update: save("update"),

    async remove(_: unknown, args: { id: string }, ctx: AdminGraphqlCtx) {
      const result = await submitRegistration(ctx, `${store.action}.delete`, args, ["id"], codes, async owner => {
        const row = await target(ctx, owner, args.id);
        return { id: row.id, expectedVersion: row.version };
      });
      if (!result.ok) return { deletedId: null, userErrors: result.userErrors };
      const { id } = shownBody(result.result) as { id: string };
      return { deletedId: globalId(id), userErrors: [] };
    },

    async activate(_: unknown, args: { ids: string[]; enabled: boolean }, ctx: AdminGraphqlCtx) {
      const result = await submitRegistration(ctx, `${store.action}.activate`, args, ["ids"], codes, async () => {
        if (!args.ids.length || args.ids.length > 250) {
          throw new UserError(400, "Supply 1 to 250 customization IDs.", { field: "ids" });
        }
        const versions = new Map((await registrations(ctx)).map(row => [row.id, row.version]));
        const selected: Record<string, number> = {};
        const ids = args.ids.map((input, index) => {
          const id = parseTypedGid(input, store.kind);
          const field = ["ids", String(index)];
          if (id?.kind !== "uuid") throw missingCustomization(store, field);
          const version = versions.get(id.id);
          if (version == null) throw missingCustomization(store, field);
          if (Object.hasOwn(selected, id.id)) throw new UserError(400, "Duplicate customization ID.", { field });
          selected[id.id] = version;
          return id.id;
        });
        return { ids, enabled: args.enabled, versions: selected };
      });
      if (!result.ok) return { ids: null, userErrors: result.userErrors };
      const { ids } = shownBody(result.result) as { ids: string[] };
      return { ids: ids.map(globalId), userErrors: [] };
    },
  };
}
