import { UserError } from "../admin/input.ts";
import { satisfies } from "../apps/scopes.ts";
import {
  findPaymentFunction, getPaymentCustomization, listPaymentCustomizations,
  type PaymentCustomizationRow, type PaymentOwner,
} from "../functions/payment-customizations.ts";
import { missingCustomization, paymentOptions, type PaymentReceipt } from "../governance/payment-customizations.ts";
import type { Params } from "../governance/port.ts";
import { shownBody } from "../governance/run.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { functionField } from "./function-metafields.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { paginate, type PageArgs } from "./paging.ts";
import { evalSearch, matchBool, matchDate, matchId, matchText, parseSearchQuery } from "./search.ts";
import { registrationFields, registrationOwner, submitRegistration } from "./function-registrations.ts";

const codes = new Set([
  "CUSTOM_APP_FUNCTION_NOT_ELIGIBLE", "FUNCTION_DOES_NOT_IMPLEMENT", "FUNCTION_NOT_FOUND", "FUNCTION_PENDING_DELETION",
  "INVALID", "PAYMENT_CUSTOMIZATION_NOT_FOUND", "PAYMENT_CUSTOMIZATION_FUNCTION_NOT_ELIGIBLE",
  "MAXIMUM_ACTIVE_PAYMENT_CUSTOMIZATIONS", "REQUIRED_INPUT_FIELD", "INVALID_METAFIELDS", "MAXIMUM_PAYMENT_CUSTOMIZATIONS",
  "FUNCTION_ID_CANNOT_BE_CHANGED", "MISSING_FUNCTION_IDENTIFIER", "PENDING_APPROVAL", "GOVERNANCE_DENIED",
]);

function registrations(ctx: AdminGraphqlCtx) {
  const owner = registrationOwner(ctx);
  return once(ctx, "payment-customizations", () => listPaymentCustomizations(ctx.db, ctx.orgId, owner));
}

const paymentId = (id: string) => adminGid("PaymentCustomization", id);

function paymentNode(ctx: AdminGraphqlCtx, row: PaymentCustomizationRow | PaymentReceipt) {
  return {
    ...registrationFields(ctx, "PaymentCustomization", row, (): unknown => paymentNode(ctx, row)),
    functionId: row.functionId,
  };
}

export async function paymentMetafieldById(ctx: AdminGraphqlCtx, legacyId: bigint) {
  const app = ctx.credential.app;
  if (!app || !satisfies(app.scopes, ["read_payment_customizations"])) return null;
  for (const row of await registrations(ctx)) {
    const field = row.metafields.find(item => item.legacyId === String(legacyId));
    if (field) return functionField(row, "PAYMENT_CUSTOMIZATION", field, () => paymentNode(ctx, row));
  }
  return null;
}

export async function resolvePaymentCustomizationNode(ctx: AdminGraphqlCtx, rawId: string) {
  const id = parseTypedGid(rawId, "PaymentCustomization");
  if (!ctx.credential.app || id?.kind !== "uuid") return null;
  const row = (await registrations(ctx)).find(item => item.id === id.id);
  return row ? paymentNode(ctx, row) : null;
}

export const paymentCustomizationQueryResolvers = {
  paymentCustomization(_: unknown, { id }: { id: string }, ctx: AdminGraphqlCtx) {
    return resolvePaymentCustomizationNode(ctx, id);
  },
  async paymentCustomizations(_: unknown, args: PageArgs & { query?: string | null }, ctx: AdminGraphqlCtx) {
    const expr = parseSearchQuery(args.query);
    const rows = (await registrations(ctx)).filter(row => evalSearch(expr, row, (item, field, op, value, prefix) => {
      switch (field) {
        case "id": return matchId(null, item.id, value, "PaymentCustomization", op);
        case "enabled": return op === "=" && matchBool(item.enabled, value);
        case "function_id": return matchId(null, item.functionId, value, "ShopifyFunction", op);
        case "title": return op === "=" && matchText(item.title, value, prefix);
        case "created_at": return matchDate(item.createdAt, op, value);
        case "updated_at": return matchDate(item.updatedAt, op, value);
        default: return false;
      }
    }, (item, value, prefix) => matchText(item.title, value, prefix)));
    return paginate("PaymentCustomization", rows, item => item.id, args, item => paymentNode(ctx, item));
  },
};

async function target(ctx: AdminGraphqlCtx, owner: PaymentOwner, rawId: string) {
  const id = parseTypedGid(rawId, "PaymentCustomization");
  const item = id?.kind === "uuid" && await getPaymentCustomization(ctx.db, ctx.orgId, owner, id.id);
  if (!item) throw missingCustomization(["id"]);
  return item;
}

type SaveArgs = { id?: string; paymentCustomization: Params };
function save(operation: "create" | "update") {
  return async (_: unknown, args: SaveArgs, ctx: AdminGraphqlCtx) => {
    const result = await submitRegistration(ctx, `cm.payment_customization.${operation}`, args, ["paymentCustomization"], codes, async owner => {
      const current = operation === "update" ? await target(ctx, owner, args.id!) : undefined;
      const body = await paymentOptions(ctx.db, ctx.orgId, owner, args.paymentCustomization, current);
      if (body.functionHandle) {
        const fn = await findPaymentFunction(ctx.db, ctx.orgId, owner, body.functionHandle);
        const field = ["paymentCustomization", "functionHandle"];
        if (!fn) throw new UserError(404, "Payment function not found.", { field, code: "FUNCTION_NOT_FOUND" });
        if (current && fn.id !== current.functionId) {
          throw new UserError(400, "A customization cannot switch functions.", { field, code: "FUNCTION_ID_CANNOT_BE_CHANGED" });
        }
        body.functionId = fn.id;
        body.functionVersion = fn.version;
      }
      return current ? { body, id: current.id, expectedVersion: current.version } : { body };
    });
    if (!result.ok) return { paymentCustomization: null, userErrors: result.userErrors };
    return { paymentCustomization: paymentNode(ctx, shownBody(result.result) as PaymentReceipt), userErrors: [] };
  };
}

export const paymentCustomizationMutationResolvers = {
  paymentCustomizationCreate: save("create"),
  paymentCustomizationUpdate: save("update"),

  async paymentCustomizationDelete(_: unknown, args: { id: string }, ctx: AdminGraphqlCtx) {
    const result = await submitRegistration(ctx, "cm.payment_customization.delete", args, ["id"], codes, async owner => {
      const row = await target(ctx, owner, args.id);
      return { id: row.id, expectedVersion: row.version };
    });
    if (!result.ok) return { deletedId: null, userErrors: result.userErrors };
    const { id } = shownBody(result.result) as { id: string };
    return { deletedId: paymentId(id), userErrors: [] };
  },

  async paymentCustomizationActivation(_: unknown, args: { ids: string[]; enabled: boolean }, ctx: AdminGraphqlCtx) {
    const result = await submitRegistration(ctx, "cm.payment_customization.activate", args, ["ids"], codes, async () => {
      if (!args.ids.length || args.ids.length > 250) {
        throw new UserError(400, "Supply 1 to 250 customization IDs.", { field: "ids" });
      }
      const versions = new Map((await registrations(ctx)).map(row => [row.id, row.version]));
      const selected: Record<string, number> = {};
      const ids = args.ids.map((input, index) => {
        const id = parseTypedGid(input, "PaymentCustomization");
        const field = ["ids", String(index)];
        if (id?.kind !== "uuid") throw missingCustomization(field);
        const version = versions.get(id.id);
        if (version == null) throw missingCustomization(field);
        if (Object.hasOwn(selected, id.id)) throw new UserError(400, "Duplicate customization ID.", { field });
        selected[id.id] = version;
        return id.id;
      });
      return { ids, enabled: args.enabled, versions: selected };
    });
    if (!result.ok) return { ids: null, userErrors: result.userErrors };
    const { ids } = shownBody(result.result) as { ids: string[] };
    return { ids: ids.map(paymentId), userErrors: [] };
  },
};
