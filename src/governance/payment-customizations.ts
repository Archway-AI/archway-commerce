import { and, eq, min } from "drizzle-orm";
import { expectedVersion, object, UserError, uuid } from "../admin/input.ts";
import type { Write } from "../content/executors.ts";
import type { Queryable } from "../db/client.ts";
import { functionRuns } from "../db/schema.ts";
import { iso } from "../format.ts";
import {
  activatePaymentCustomizations, createPaymentCustomization, deletePaymentCustomization, getPaymentCustomization,
  updatePaymentCustomization, type PaymentCustomizationRow, type PaymentCustomizationWrite, type PaymentOwner,
} from "../functions/payment-customizations.ts";
import { checkFunctionReferences, functionMetafieldInputs } from "./function-metafields.ts";
import type { Actor } from "./port.ts";
import type { Executors } from "./run.ts";

const fieldsPath = ["paymentCustomization", "metafields"];
const version = (value: unknown) => expectedVersion({ expectedVersion: value }, undefined);

export function missingCustomization(field: string[]) {
  return new UserError(404, "Payment customization not found.", { field, code: "PAYMENT_CUSTOMIZATION_NOT_FOUND" });
}

function invalid(field: string, message: string, code = "INVALID") {
  return new UserError(400, message, { field: ["paymentCustomization", field], code });
}

// The planner and executor validate the same input. On an update, merge only with the selected registration's values.
export async function paymentOptions(
  db: Queryable, orgId: string, owner: PaymentOwner, body: Record<string, unknown>, current?: PaymentCustomizationRow,
): Promise<PaymentCustomizationWrite> {
  const input: PaymentCustomizationWrite = {};
  if (body.functionHandle != null || !current) {
    if (typeof body.functionHandle !== "string" || !body.functionHandle.trim() || body.functionHandle.includes("\0")) {
      throw invalid("functionHandle", "Supply a function handle.", "MISSING_FUNCTION_IDENTIFIER");
    }
    input.functionHandle = body.functionHandle;
  }
  if (body.title != null || !current) {
    if (typeof body.title !== "string" || !body.title.trim()) throw invalid("title", "Supply a title.", "REQUIRED_INPUT_FIELD");
    if (body.title.includes("\0") || [...body.title.trim()].length > 255) throw invalid("title", "Supply a title of at most 255 characters.");
    input.title = body.title.trim();
  }
  if (body.enabled != null) {
    if (typeof body.enabled !== "boolean") throw invalid("enabled", "Expected a boolean.");
    input.enabled = body.enabled;
  }
  if (body.metafields != null && !(Array.isArray(body.metafields) && !body.metafields.length)) {
    input.metafields = await functionMetafieldInputs(db, orgId, owner, body.metafields, current?.metafields, fieldsPath);
  }
  return input;
}

function requesterApp(requester: Actor): PaymentOwner {
  if (!requester.app) throw new UserError(403, "Only an installed app can manage its payment customizations.");
  return requester.app;
}

export type PaymentReceipt = PaymentCustomizationRow & { firstFailureAt: string | null };

export function paymentCustomizationExecutors(write: Write): Executors {
  const save = (create: boolean) => write<PaymentReceipt>(create ? 201 : 200, async (tx, org, p, _requestId, requester) => {
    const owner = requesterApp(requester);
    const body = object(p.body, "body");
    const id = create ? undefined : uuid(p.id, "id");
    const current = id ? await getPaymentCustomization(tx, org, owner, id) : undefined;
    if (id && !current) throw missingCustomization(["id"]);
    const input = await paymentOptions(tx, org, owner, body, current ?? undefined);
    if (input.metafields) await checkFunctionReferences(tx, org, input.metafields, fieldsPath);
    if (input.functionHandle) {
      input.functionId = uuid(body.functionId, "functionId");
      input.functionVersion = version(body.functionVersion);
    }
    // Capture the failure history in the transaction with the registration. A later run or retention sweep
    // must not change a replay, even if the client originally omitted errorHistory from its selection.
    if (!id) return { ...await createPaymentCustomization(tx, org, owner, input), firstFailureAt: null };
    const row = await updatePaymentCustomization(tx, org, owner, id, { ...input, version: version(p.expectedVersion) });
    const [history] = await tx.select({ first: min(functionRuns.createdAt) }).from(functionRuns).where(and(
      eq(functionRuns.orgId, org), eq(functionRuns.functionId, row.functionId),
      eq(functionRuns.paymentCustomizationId, row.id), eq(functionRuns.status, "failure"),
    ));
    return { ...row, firstFailureAt: history.first ? iso(history.first) : null };
  });
  return {
    "cm.payment_customization.create": save(true),
    "cm.payment_customization.update": save(false),
    "cm.payment_customization.delete": write(200, (tx, org, p, _requestId, requester) =>
      deletePaymentCustomization(tx, org, requesterApp(requester), uuid(p.id, "id"), version(p.expectedVersion))),
    "cm.payment_customization.activate": write(200, (tx, org, p, _requestId, requester) => {
      if (!Array.isArray(p.ids) || !p.ids.length || p.ids.length > 250 || typeof p.enabled !== "boolean") {
        throw new UserError(400, "Supply 1 to 250 IDs and an activation state.", { field: "ids" });
      }
      const ids = p.ids.map((id, index) => uuid(id, "ids." + index));
      const versions = object(p.versions, "versions");
      const expected = Object.fromEntries(ids.map(id => [id, version(versions[id])]));
      return activatePaymentCustomizations(tx, org, requesterApp(requester), ids, p.enabled, expected);
    }),
  };
}
