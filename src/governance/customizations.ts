import { expectedVersion, object, UserError, uuid } from "../admin/input.ts";
import type { Write } from "../content/executors.ts";
import type { Queryable } from "../db/client.ts";
import { functionReceipt, type FunctionReceipt } from "./function-history.ts";
import type { CustomizationOwner, CustomizationRow, CustomizationWrite } from "../functions/customization-store.ts";
import type { paymentStore } from "./payment-customizations.ts";
import type { deliveryStore } from "./delivery-customizations.ts";
import { checkFunctionReferences, functionMetafieldInputs } from "./function-metafields.ts";
import type { Actor } from "./port.ts";
import type { Executors } from "./run.ts";

export type CustomizationStore = typeof paymentStore | typeof deliveryStore;
const version = (value: unknown) => expectedVersion({ expectedVersion: value }, undefined);

export function missingCustomization(store: CustomizationStore, field: string[]) {
  return new UserError(404, store.label + " customization not found.", { field, code: store.ownerType + "_NOT_FOUND" });
}

// The planner and executor validate the same input. On an update, merge only with the selected registration's values.
export async function customizationOptions(
  store: CustomizationStore, db: Queryable, orgId: string, owner: CustomizationOwner,
  body: Record<string, unknown>, current?: CustomizationRow,
): Promise<CustomizationWrite> {
  const invalid = (field: string, message: string, code = "INVALID") =>
    new UserError(400, message, { field: [store.field, field], code });
  const input: CustomizationWrite = {};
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
    input.metafields = await functionMetafieldInputs(db, orgId, owner, body.metafields, current?.metafields, [store.field, "metafields"]);
  }
  return input;
}

function requesterApp(requester: Actor): CustomizationOwner {
  if (!requester.app) throw new UserError(403, "Only an installed app can manage its customizations.");
  return requester.app;
}

export type CustomizationReceipt = FunctionReceipt<CustomizationRow>;

export function customizationExecutors(write: Write, store: CustomizationStore): Executors {
  const save = (create: boolean) => write<CustomizationReceipt>(create ? 201 : 200, async (tx, org, p, _requestId, requester) => {
    const owner = requesterApp(requester);
    const body = object(p.body, "body");
    const id = create ? undefined : uuid(p.id, "id");
    const current = id ? await store.get(tx, org, owner, id) : undefined;
    if (id && !current) throw missingCustomization(store, ["id"]);
    const input = await customizationOptions(store, tx, org, owner, body, current ?? undefined);
    if (input.metafields) await checkFunctionReferences(tx, org, input.metafields, [store.field, "metafields"]);
    if (input.functionHandle) {
      input.functionId = uuid(body.functionId, "functionId");
      input.functionVersion = version(body.functionVersion);
    }
    if (!id) return { ...await store.create(tx, org, owner, input), firstFailureAt: null };
    const row = await store.update(tx, org, owner, id, { ...input, version: version(p.expectedVersion) });
    return functionReceipt(tx, store.kind, row);
  });
  return {
    [store.action + ".create"]: save(true),
    [store.action + ".update"]: save(false),
    [store.action + ".delete"]: write(200, (tx, org, p, _requestId, requester) =>
      store.remove(tx, org, requesterApp(requester), uuid(p.id, "id"), version(p.expectedVersion))),
    [store.action + ".activate"]: write(200, (tx, org, p, _requestId, requester) => {
      if (!Array.isArray(p.ids) || !p.ids.length || p.ids.length > 250 || typeof p.enabled !== "boolean") {
        throw new UserError(400, "Supply 1 to 250 IDs and an activation state.", { field: "ids" });
      }
      const ids = p.ids.map((id, index) => uuid(id, "ids." + index));
      const versions = object(p.versions, "versions");
      const expected = Object.fromEntries(ids.map(id => [id, version(versions[id])]));
      return store.activate(tx, org, requesterApp(requester), ids, p.enabled, expected);
    }),
  };
}
