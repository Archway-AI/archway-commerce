import { and, eq } from "drizzle-orm";
import { expectedVersion, object, UserError, uuid, WriteError } from "../admin/input.ts";
import { selectedNamespace } from "../apps/metafield-namespace.ts";
import { assertReferencesExist } from "../content/data.ts";
import type { Write } from "../content/executors.ts";
import { normalizeValue, referencedGids } from "../content/values.ts";
import type { Queryable } from "../db/client.ts";
import { apps } from "../db/schema.ts";
import {
  createCartTransform, deleteCartTransform, type TransformMetafield, type TransformOwner,
} from "../functions/cart-transforms.ts";
import type { Actor } from "./port.ts";
import type { Executors } from "./run.ts";

export async function transformAppLegacyId(db: Queryable, orgId: string, owner: TransformOwner) {
  const [app] = await db.select({ legacyId: apps.legacyId }).from(apps)
    .where(and(eq(apps.orgId, orgId), eq(apps.id, owner.appId)));
  if (!app) throw new UserError(403, "An installed app is required.");
  return app.legacyId;
}

function invalidField(message: string, field: string[]) {
  return new UserError(400, message, { field, code: "INVALID_METAFIELDS" });
}

// Parse both the API input and the governed snapshot. Only the executor assigns metafield IDs.
export async function transformOptions(db: Queryable, orgId: string, owner: TransformOwner, input: Record<string, unknown>) {
  const functionHandle = input.functionHandle;
  if (typeof functionHandle !== "string" || !functionHandle.trim()) {
    throw new UserError(400, "Supply a function handle.", { field: "functionHandle", code: "MISSING_FUNCTION_IDENTIFIER" });
  }
  if (functionHandle.includes("\0")) throw new UserError(400, "Invalid function handle.", { field: "functionHandle" });
  const blockOnFailure = input.blockOnFailure ?? false;
  if (typeof blockOnFailure !== "boolean") throw new UserError(400, "Expected a boolean.", { field: "blockOnFailure" });
  const values = input.metafields ?? [];
  if (!Array.isArray(values) || values.length > 250) throw invalidField("Supply at most 250 metafields.", ["metafields"]);
  const appId = values.length ? await transformAppLegacyId(db, orgId, owner) : undefined;
  const seen = new Set<string>();
  const metafields = values.map((raw, index): TransformMetafield => {
    const path = ["metafields", String(index)];
    const item = object(raw, path.join("."));
    if (item.id != null) throw invalidField("A new metafield cannot specify an ID.", [...path, "id"]);
    const namespace = selectedNamespace(item.namespace, appId);
    if (!namespace || !/^[A-Za-z0-9_-]{3,100}$/.test(namespace)) throw invalidField("Invalid or reserved namespace.", [...path, "namespace"]);
    const key = item.key;
    if (typeof key !== "string" || !/^[A-Za-z0-9_-]{2,64}$/.test(key)) throw invalidField("Invalid metafield key.", [...path, "key"]);
    const qualified = namespace + "." + key;
    if (seen.has(qualified)) throw invalidField("Duplicate namespace and key.", [...path, "key"]);
    seen.add(qualified);
    const type = item.type;
    if (typeof type !== "string" || !type) throw invalidField("A metafield type is required.", [...path, "type"]);
    try {
      return { namespace, key, type, value: normalizeValue(type, item.value) };
    } catch (error) {
      if (!(error instanceof WriteError)) throw error;
      throw invalidField(error.message, [...path, "value"]);
    }
  });
  return { functionHandle, blockOnFailure, metafields };
}

function requesterApp(requester: Actor): TransformOwner {
  if (!requester.app) throw new UserError(403, "Only an installed app can manage its cart transform.");
  return requester.app;
}

export function cartTransformExecutors(write: Write): Executors {
  return {
    "cm.cart_transform.create": write(201, async (tx, orgId, params, _requestId, requester) => {
      const owner = requesterApp(requester);
      const body = object(params.body, "body");
      const options = await transformOptions(tx, orgId, owner, body);
      const references = options.metafields.flatMap(({ type, value }) => referencedGids(type, value));
      if (references.length) {
        try { await assertReferencesExist(tx, orgId, references, "metafields"); }
        catch (error) {
          if (!(error instanceof WriteError)) throw error;
          throw invalidField(error.message, ["metafields"]);
        }
      }
      return createCartTransform(tx, orgId, owner, {
        ...options,
        functionId: uuid(body.functionId, "functionId"),
        functionVersion: expectedVersion({ expectedVersion: body.functionVersion }, undefined),
      });
    }),
    "cm.cart_transform.delete": write(200, (tx, orgId, params, _requestId, requester) =>
      deleteCartTransform(tx, orgId, requesterApp(requester), uuid(params.id, "id"))),
  };
}
