import { expectedVersion, object, UserError, uuid } from "../admin/input.ts";
import type { Write } from "../content/executors.ts";
import type { Queryable } from "../db/client.ts";
import {
  createValidation, deleteValidation, getValidation, updateValidation,
  type ValidationOwner, type ValidationRow, type ValidationWrite,
} from "../functions/validations.ts";
import { functionReceipt, type FunctionReceipt } from "./function-history.ts";
import { checkFunctionReferences, functionMetafieldInputs } from "./function-metafields.ts";
import type { Actor } from "./port.ts";
import type { Executors } from "./run.ts";

const fieldsPath = ["validation", "metafields"];
const version = (value: unknown) => expectedVersion({ expectedVersion: value }, undefined);

export function missingValidation() {
  return new UserError(404, "Validation not found.", { field: "id", code: "NOT_FOUND" });
}

function invalid(field: string, code: string, message: string) {
  return new UserError(400, message, { field: ["validation", field], code });
}

export async function validationOptions(
  db: Queryable, orgId: string, owner: ValidationOwner, body: Record<string, unknown>, current?: ValidationRow,
): Promise<ValidationWrite> {
  const input: ValidationWrite = {};
  if (!current) {
    const handle = body.functionHandle;
    if (typeof handle !== "string" || !handle.trim() || handle.includes("\0")) {
      throw invalid("functionHandle", "MISSING_FUNCTION_IDENTIFIER", "Supply a function handle.");
    }
    input.functionHandle = handle;
  }
  if (body.title != null) {
    if (typeof body.title !== "string" || !body.title.trim()) throw invalid("title", "BLANK", "Supply a nonblank title.");
    if (body.title.includes("\0")) throw invalid("title", "INVALID", "Invalid title.");
    if ([...body.title.trim()].length > 255) throw invalid("title", "TOO_LONG", "Supply a title of at most 255 characters.");
    input.title = body.title.trim();
  }
  for (const key of ["enabled", "blockOnFailure"] as const) {
    const value = body[key];
    if (value == null) continue;
    if (typeof value !== "boolean") throw invalid(key === "enabled" ? "enable" : key, "INVALID_TYPE", "Expected a boolean.");
    input[key] = value;
  }
  if (body.metafields != null && !(Array.isArray(body.metafields) && !body.metafields.length)) {
    try {
      input.metafields = await functionMetafieldInputs(db, orgId, owner, body.metafields, current?.metafields, fieldsPath);
    } catch (error) {
      if (!(error instanceof UserError) || error.code !== "INVALID_METAFIELDS") throw error;
      const field = error.field?.at(-1);
      const code = field === "type" ? "INVALID_TYPE" : field === "id" ? "NOT_FOUND" : "INVALID_VALUE";
      throw new UserError(400, error.message, { field: error.field, code });
    }
  }
  return input;
}

function requesterApp(requester: Actor): ValidationOwner {
  if (!requester.app) throw new UserError(403, "Only an installed app can manage its validations.", { code: "APP_NOT_AUTHORIZED" });
  return requester.app;
}

export function validationExecutors(write: Write): Executors {
  const save = (create: boolean) => write<FunctionReceipt<ValidationRow>>(create ? 201 : 200, async (tx, org, p, _requestId, requester) => {
    const owner = requesterApp(requester);
    const body = object(p.body, "body");
    const id = create ? undefined : uuid(p.id, "id");
    const current = id ? await getValidation(tx, org, owner, id) : undefined;
    if (id && !current) throw missingValidation();
    const input = await validationOptions(tx, org, owner, body, current ?? undefined);
    if (input.metafields) await checkFunctionReferences(tx, org, input.metafields, fieldsPath);
    if (!id) {
      const row = await createValidation(tx, org, owner, {
        ...input, functionId: uuid(body.functionId, "functionId"), functionVersion: version(body.functionVersion),
      });
      return { ...row, firstFailureAt: null };
    }
    const row = await updateValidation(tx, org, owner, id, { ...input, version: version(p.expectedVersion) });
    return functionReceipt(tx, "Validation", row);
  });
  return {
    "cm.validation.create": save(true),
    "cm.validation.update": save(false),
    "cm.validation.delete": write(200, (tx, org, p, _requestId, requester) =>
      deleteValidation(tx, org, requesterApp(requester), uuid(p.id, "id"), version(p.expectedVersion))),
  };
}
