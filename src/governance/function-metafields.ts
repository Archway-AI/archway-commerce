import { and, eq } from "drizzle-orm";
import { object, UserError, WriteError } from "../admin/input.ts";
import { parseTypedGid } from "../admin-graphql/gids.ts";
import { selectedNamespace } from "../apps/metafield-namespace.ts";
import { assertReferencesExist } from "../content/data.ts";
import { normalizeValue, referencedGids } from "../content/values.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { apps, type TransformMetafield } from "../db/schema.ts";
import { MAX_CONFIGURATION_BYTES } from "../functions/limits.ts";

export async function functionAppLegacyId(db: Queryable, orgId: string, owner: { appId: string }) {
  const [app] = await db.select({ legacyId: apps.legacyId }).from(apps)
    .where(and(eq(apps.orgId, orgId), eq(apps.id, owner.appId)));
  if (!app) throw new UserError(403, "An installed app is required.");
  return app.legacyId;
}

function invalidField(message: string, field: string[]) {
  return new UserError(400, message, { field, code: "INVALID_METAFIELDS" });
}

// MetafieldInput is a patch. Only the current registration's IDs may be updated, and the store assigns new IDs.
export async function functionMetafieldInputs(
  db: Queryable, orgId: string, owner: { appId: string }, values: unknown,
  existing: readonly TransformMetafield[] = [], path = ["metafields"],
) {
  if (!Array.isArray(values) || values.length > 250) throw invalidField("Supply at most 250 metafields.", path);
  const appId = values.length ? await functionAppLegacyId(db, orgId, owner) : undefined;
  const byId = new Map(existing.map(field => [field.legacyId, field]));
  const merged = new Map(existing.map(field => [field.namespace + "." + field.key, field]));
  const seen = new Set<string>();
  values.forEach((raw, index) => {
    const at = [...path, String(index)];
    const item = object(raw, at.join("."));
    const id = typeof item.id === "string" ? parseTypedGid(item.id, "Metafield") : null;
    const match = id?.kind === "legacy" ? byId.get(String(id.legacyId)) : undefined;
    if (item.id != null && !match) throw invalidField("Unknown metafield ID.", [...at, "id"]);
    const namespace = selectedNamespace(item.namespace ?? match?.namespace, appId);
    if (!namespace || !/^[A-Za-z0-9_-]{3,100}$/.test(namespace)) throw invalidField("Invalid or reserved namespace.", [...at, "namespace"]);
    const key = item.key ?? match?.key;
    if (typeof key !== "string" || !/^[A-Za-z0-9_-]{2,64}$/.test(key)) throw invalidField("Invalid metafield key.", [...at, "key"]);
    const qualified = namespace + "." + key;
    if (seen.has(qualified)) throw invalidField("Duplicate namespace and key.", [...at, "key"]);
    seen.add(qualified);
    const prior = merged.get(qualified);
    if (match && prior !== match) throw invalidField("Namespace and key must match the metafield ID.", [...at, "id"]);
    const type = item.type ?? prior?.type;
    if (typeof type !== "string" || !type) throw invalidField("A metafield type is required.", [...at, "type"]);
    try {
      const value = normalizeValue(type, item.value);
      if (Buffer.byteLength(value) > MAX_CONFIGURATION_BYTES) throw new WriteError(400, "Metafield exceeds the function configuration limit.");
      merged.set(qualified, { ...prior, namespace, key, type, value });
    } catch (error) {
      if (!(error instanceof WriteError)) throw error;
      throw invalidField(error.message, [...at, "value"]);
    }
  });
  if (merged.size > 250) throw invalidField("A registration can have at most 250 metafields.", path);
  // The saved timestamps belong to the store, never to a request or its idempotency parameters.
  return [...merged.values()].map(({ namespace, key, type, value, legacyId }) =>
    ({ namespace, key, type, value, ...(legacyId === undefined ? {} : { legacyId }) }));
}

export async function checkFunctionReferences(tx: Tx, orgId: string, fields: TransformMetafield[], path = ["metafields"]) {
  const references = fields.flatMap(({ type, value }) => referencedGids(type, value));
  if (!references.length) return;
  try { await assertReferencesExist(tx, orgId, references, path.join(".")); }
  catch (error) {
    if (!(error instanceof WriteError)) throw error;
    throw invalidField(error.message, path);
  }
}
