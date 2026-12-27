import { UserError } from "../admin/input.ts";
import { satisfies } from "../apps/scopes.ts";
import {
  findValidationFunction, getValidation, listValidations, type ValidationOwner, type ValidationRow,
} from "../functions/validations.ts";
import type { FunctionReceipt } from "../governance/function-history.ts";
import type { Params } from "../governance/port.ts";
import { shownBody } from "../governance/run.ts";
import { missingValidation, validationOptions } from "../governance/validations.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { functionField } from "./function-metafields.ts";
import { registrationFields, registrationOwner, submitRegistration } from "./function-registrations.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { paginate, type PageArgs } from "./paging.ts";

const codes = new Set([
  "NOT_FOUND", "FUNCTION_NOT_FOUND", "CUSTOM_APP_FUNCTION_NOT_ELIGIBLE", "FUNCTION_DOES_NOT_IMPLEMENT", "PUBLIC_APP_NOT_ALLOWED",
  "FUNCTION_PENDING_DELETION", "MAX_VALIDATIONS_ACTIVATED", "MISSING_FUNCTION_IDENTIFIER", "INVALID_TYPE", "INVALID_VALUE",
  "APP_NOT_AUTHORIZED", "UNSTRUCTURED_RESERVED_NAMESPACE", "DISALLOWED_OWNER_TYPE", "INCLUSION", "TAKEN", "PRESENT", "BLANK",
  "TOO_LONG", "TOO_SHORT", "INVALID", "CAPABILITY_VIOLATION", "INTERNAL_ERROR", "PENDING_APPROVAL", "GOVERNANCE_DENIED",
]);

function registrations(ctx: AdminGraphqlCtx) {
  const owner = registrationOwner(ctx);
  return once(ctx, "validations", () => listValidations(ctx.db, ctx.orgId, owner));
}

function validationNode(ctx: AdminGraphqlCtx, row: ValidationRow | FunctionReceipt<ValidationRow>) {
  return {
    ...registrationFields(ctx, "Validation", row, (): unknown => validationNode(ctx, row)),
    blockOnFailure: row.blockOnFailure,
  };
}

export async function validationMetafieldById(ctx: AdminGraphqlCtx, legacyId: bigint) {
  const app = ctx.credential.app;
  if (!app || !satisfies(app.scopes, ["read_validations"])) return null;
  for (const row of await registrations(ctx)) {
    const field = row.metafields.find(item => item.legacyId === String(legacyId));
    if (field) return functionField(row, "VALIDATION", field, () => validationNode(ctx, row));
  }
  return null;
}

export async function resolveValidationNode(ctx: AdminGraphqlCtx, rawId: string) {
  const id = parseTypedGid(rawId, "Validation");
  const app = ctx.credential.app;
  if (!app || !satisfies(app.scopes, ["read_validations"]) || id?.kind !== "uuid") return null;
  const row = (await registrations(ctx)).find(item => item.id === id.id);
  return row ? validationNode(ctx, row) : null;
}

export const validationQueryResolvers = {
  validation(_: unknown, { id }: { id: string }, ctx: AdminGraphqlCtx) {
    return resolveValidationNode(ctx, id);
  },
  async validations(_: unknown, args: PageArgs & { sortKey?: "CREATED_AT" | "ID" | null }, ctx: AdminGraphqlCtx) {
    // The store already orders by creation time and ID. Never mutate that shared list when an alias requests ID order.
    const rows = await registrations(ctx);
    const ordered = args.sortKey === "CREATED_AT" ? rows : rows.toSorted((a, b) => a.id.localeCompare(b.id));
    return paginate("Validation", ordered, row => row.id, args, row => validationNode(ctx, row));
  },
};

async function target(ctx: AdminGraphqlCtx, owner: ValidationOwner, rawId: string) {
  const id = parseTypedGid(rawId, "Validation");
  const row = id?.kind === "uuid" && await getValidation(ctx.db, ctx.orgId, owner, id.id);
  if (!row) throw missingValidation();
  return row;
}

type SaveArgs = { id?: string; validation: Params };
function save(operation: "create" | "update") {
  return async (_: unknown, args: SaveArgs, ctx: AdminGraphqlCtx) => {
    const result = await submitRegistration(ctx, `cm.validation.${operation}`, args, ["validation"], codes, async owner => {
      const current = operation === "update" ? await target(ctx, owner, args.id!) : undefined;
      const { enable, ...settings } = args.validation;
      const body = await validationOptions(ctx.db, ctx.orgId, owner, { ...settings, enabled: enable }, current);
      if (current) return { body, id: current.id, expectedVersion: current.version };
      const fn = await findValidationFunction(ctx.db, ctx.orgId, owner, body.functionHandle!);
      if (!fn) throw new UserError(404, "Validation function not found.", {
        field: ["validation", "functionHandle"], code: "FUNCTION_NOT_FOUND",
      });
      return { body: { ...body, functionId: fn.id, functionVersion: fn.version } };
    });
    if (!result.ok) return { validation: null, userErrors: result.userErrors };
    return { validation: validationNode(ctx, shownBody(result.result) as FunctionReceipt<ValidationRow>), userErrors: [] };
  };
}

export const validationMutationResolvers = {
  validationCreate: save("create"),
  validationUpdate: save("update"),
  async validationDelete(_: unknown, args: { id: string }, ctx: AdminGraphqlCtx) {
    const result = await submitRegistration(ctx, "cm.validation.delete", args, ["id"], codes, async owner => {
      const row = await target(ctx, owner, args.id);
      return { id: row.id, expectedVersion: row.version };
    });
    if (!result.ok) return { deletedId: null, userErrors: result.userErrors };
    const { id } = shownBody(result.result) as { id: string };
    return { deletedId: adminGid("Validation", id), userErrors: [] };
  },
};
