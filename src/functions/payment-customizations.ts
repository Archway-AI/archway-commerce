// A deployed payment module can have many settings and activation records. Only the
// installing app can manage them. Keep registration IDs on retired rows for run history.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, getTableColumns, inArray, isNull, sql } from "drizzle-orm";
import { allocateLegacyIds } from "../admin/catalog.ts";
import { userError } from "../admin/input.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { appInstallations, outbox, paymentCustomizations, shopFunctions, type TransformMetafield } from "../db/schema.ts";
import { MAX_CONFIGURATION_BYTES } from "./limits.ts";
import { assertPaymentCapacity, invalidatePaymentDeployments } from "./store.ts";
import { PAYMENT_METHODS_TRANSFORM_TARGET } from "./targets.ts";

export type PaymentOwner = { appId: string; installationId: string };
export type PaymentCustomizationRow = typeof paymentCustomizations.$inferSelect;
export type PaymentCustomizationWrite = {
  functionHandle?: string;
  functionId?: string;
  functionVersion?: number;
  title?: string;
  enabled?: boolean;
  metafields?: TransformMetafield[];
  version?: number;
};

const notFound = () => userError(404, ["id"], "Payment customization not found.", "PAYMENT_CUSTOMIZATION_NOT_FOUND");
const changed = () => userError(409, ["id"], "Payment customization changed. Read it again before editing.", "INVALID");

function liveInstallation(orgId: string, owner: PaymentOwner) {
  return and(eq(appInstallations.orgId, orgId), eq(appInstallations.appId, owner.appId),
    eq(appInstallations.id, owner.installationId), isNull(appInstallations.uninstalledAt));
}

function owned(orgId: string, owner: PaymentOwner) {
  return and(eq(paymentCustomizations.orgId, orgId), eq(paymentCustomizations.appId, owner.appId),
    eq(paymentCustomizations.installationId, owner.installationId), isNull(paymentCustomizations.deletedAt));
}

function deployment(orgId: string, owner: PaymentOwner) {
  return and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.appId, owner.appId),
    eq(shopFunctions.paymentInstallationId, owner.installationId), eq(shopFunctions.target, PAYMENT_METHODS_TRANSFORM_TARGET));
}

export async function findPaymentFunction(db: Queryable, orgId: string, owner: PaymentOwner, handle: string) {
  const [fn] = await db.select({ id: shopFunctions.id, version: shopFunctions.version }).from(shopFunctions)
    .innerJoin(appInstallations, liveInstallation(orgId, owner))
    .where(and(deployment(orgId, owner), eq(shopFunctions.handle, handle), sql`'write_payment_customizations' = any(${appInstallations.grantedScopes})`));
  return fn ?? null;
}

function readRegistrations(db: Queryable, orgId: string, owner: PaymentOwner, id?: string) {
  return db.select(getTableColumns(paymentCustomizations)).from(paymentCustomizations)
    .innerJoin(appInstallations, liveInstallation(orgId, owner))
    .where(and(owned(orgId, owner), id === undefined ? undefined : eq(paymentCustomizations.id, id),
      sql`${appInstallations.grantedScopes} && array['read_payment_customizations', 'write_payment_customizations']`))
    .orderBy(asc(paymentCustomizations.createdAt), asc(paymentCustomizations.id));
}

export async function listPaymentCustomizations(db: Queryable, orgId: string, owner: PaymentOwner) {
  return readRegistrations(db, orgId, owner);
}

export async function getPaymentCustomization(db: Queryable, orgId: string, owner: PaymentOwner, id: string) {
  const [row] = await readRegistrations(db, orgId, owner, id);
  return row ?? null;
}

async function lockInstallation(tx: Tx, orgId: string, owner: PaymentOwner) {
  const [live] = await tx.select({ scopes: appInstallations.grantedScopes }).from(appInstallations)
    .where(liveInstallation(orgId, owner)).for("update");
  if (!live?.scopes.includes("write_payment_customizations")) {
    throw userError(403, null, "The installation needs write_payment_customizations.", "INVALID");
  }
}

async function notify(tx: Tx, rows: PaymentCustomizationRow[], operation: "create" | "update" | "activate" | "delete") {
  if (!rows.length) return;
  await tx.insert(outbox).values(rows.map(row => ({
    orgId: row.orgId, id: randomUUIDv7(), topic: "payment_customizations/update", audienceInstallationId: row.installationId,
    payload: { id: row.id, function_id: row.functionId, enabled: row.enabled, version: row.version, operation },
  })));
}

function titleOf(title?: string) {
  if (typeof title !== "string" || !title.trim()) throw userError(400, ["title"], "A title is required.", "REQUIRED_INPUT_FIELD");
  if ([...title.trim()].length > 255 || title.includes("\0")) throw userError(400, ["title"], "Invalid title.", "INVALID");
  return title.trim();
}

async function assignMetafields(tx: Tx, orgId: string, input: TransformMetafield[], current: TransformMetafield[] = []) {
  const invalid = () => userError(400, ["metafields"], "Invalid payment customization metafields.", "INVALID_METAFIELDS");
  if (input.length > 250) throw invalid();
  const known = new Map(current.map(field => [`${field.namespace}.${field.key}`, field.legacyId]));
  const seen = new Set<string>();
  const fields = input.map(({ key, namespace, type, value, legacyId }) => {
    const ref = `${namespace}.${key}`;
    const retained = known.get(ref);
    if (!key || !namespace || !type || typeof value !== "string" || Buffer.byteLength(value) > MAX_CONFIGURATION_BYTES
      || seen.has(ref) || (legacyId !== undefined && legacyId !== retained)) throw invalid();
    seen.add(ref);
    return { key, namespace, type, value, legacyId: retained };
  });
  const missing = fields.filter(field => !field.legacyId);
  if (missing.length) {
    const ids = await allocateLegacyIds(tx, orgId, missing.length);
    missing.forEach((field, i) => { field.legacyId = String(ids[i]); });
  }
  return fields;
}

async function checkFunction(tx: Tx, orgId: string, owner: PaymentOwner, input: PaymentCustomizationWrite, current?: PaymentCustomizationRow) {
  if (!input.functionHandle && !current) throw userError(400, ["functionHandle"], "Supply a function handle.", "MISSING_FUNCTION_IDENTIFIER");
  const [fn] = await tx.select({ id: shopFunctions.id, handle: shopFunctions.handle, version: shopFunctions.version }).from(shopFunctions)
    .where(and(deployment(orgId, owner), current ? eq(shopFunctions.id, current.functionId) : eq(shopFunctions.handle, input.functionHandle!)))
    .for("share");
  if (!fn) throw userError(404, ["functionHandle"], "Payment function not found.", "FUNCTION_NOT_FOUND");
  if ((input.functionHandle !== undefined && input.functionHandle !== fn.handle) || (input.functionId !== undefined && input.functionId !== fn.id)) {
    throw userError(409, ["functionHandle"], "The payment function cannot be changed.", "FUNCTION_ID_CANNOT_BE_CHANGED");
  }
  if (input.functionVersion !== undefined && input.functionVersion !== fn.version) {
    throw userError(409, ["functionHandle"], "The deployed payment function changed.", "INVALID");
  }
  return fn.id;
}

export async function createPaymentCustomization(tx: Tx, orgId: string, owner: PaymentOwner, input: PaymentCustomizationWrite) {
  await lockInstallation(tx, orgId, owner);
  const title = titleOf(input.title);
  const enabled = input.enabled ?? false;
  if (enabled) await assertPaymentCapacity(tx, orgId, 1);
  const functionId = await checkFunction(tx, orgId, owner, input);
  const metafields = await assignMetafields(tx, orgId, input.metafields ?? []);
  const [row] = await tx.insert(paymentCustomizations).values({
    orgId, id: randomUUIDv7(), appId: owner.appId, installationId: owner.installationId, functionId, title, enabled, metafields,
  }).returning();
  await notify(tx, [row], "create");
  return row;
}

async function lockRow(tx: Tx, orgId: string, owner: PaymentOwner, id: string, version?: number) {
  await lockInstallation(tx, orgId, owner);
  const [current] = await tx.select().from(paymentCustomizations).where(and(owned(orgId, owner), eq(paymentCustomizations.id, id))).for("update");
  if (!current) throw notFound();
  if (current.version !== version) throw changed();
  return current;
}

const touch = () => ({ updatedAt: sql`now()`, version: sql`${paymentCustomizations.version} + 1` });

export async function updatePaymentCustomization(tx: Tx, orgId: string, owner: PaymentOwner, id: string, input: PaymentCustomizationWrite) {
  const current = await lockRow(tx, orgId, owner, id, input.version);
  if (input.enabled && !current.enabled) await assertPaymentCapacity(tx, orgId, 1);
  await checkFunction(tx, orgId, owner, input, current);
  const [row] = await tx.update(paymentCustomizations).set({
    ...touch(), title: input.title === undefined ? undefined : titleOf(input.title), enabled: input.enabled,
    metafields: input.metafields === undefined ? undefined : await assignMetafields(tx, orgId, input.metafields, current.metafields),
  }).where(and(owned(orgId, owner), eq(paymentCustomizations.id, id))).returning();
  await notify(tx, [row], "update");
  return row;
}

export async function deletePaymentCustomization(tx: Tx, orgId: string, owner: PaymentOwner, id: string, version: number) {
  await lockRow(tx, orgId, owner, id, version);
  // Retain only the identity needed by the run log, never deleted configuration.
  const [row] = await tx.update(paymentCustomizations).set({
    ...touch(), enabled: false, deletedAt: sql`now()`, metafields: [], title: "Deleted payment customization",
  })
    .where(and(owned(orgId, owner), eq(paymentCustomizations.id, id))).returning();
  await notify(tx, [row], "delete");
  return { id };
}

export async function activatePaymentCustomizations(
  tx: Tx, orgId: string, owner: PaymentOwner, ids: readonly string[], enabled: boolean, versions: Record<string, number>,
) {
  if (!ids.length || ids.length > 250 || new Set(ids).size !== ids.length) {
    throw userError(400, ["ids"], "Supply 1 to 250 distinct IDs.", "INVALID");
  }
  await lockInstallation(tx, orgId, owner);
  const selected = and(owned(orgId, owner), inArray(paymentCustomizations.id, [...ids]));
  const rows = await tx.select().from(paymentCustomizations).where(selected).orderBy(asc(paymentCustomizations.id)).for("update");
  if (rows.length !== ids.length) throw notFound();
  if (rows.some(row => row.version !== versions[row.id])) throw changed();
  if (enabled) await assertPaymentCapacity(tx, orgId, rows.filter(row => !row.enabled).length);
  const updates = await tx.update(paymentCustomizations).set({ ...touch(), enabled })
    .where(and(selected, eq(paymentCustomizations.enabled, !enabled))).returning();
  await notify(tx, updates, "activate");
  return { ids: [...ids] };
}

// Called after the installation has been locked. A narrower grant cannot leave
// an old approval ready to activate when the scope is restored.
export async function retirePaymentCustomizations(tx: Tx, orgId: string, owner: PaymentOwner, uninstall: boolean) {
  if (!uninstall) await invalidatePaymentDeployments(tx, orgId, owner.appId, owner.installationId);
  const rows = await tx.update(paymentCustomizations).set({
    ...touch(), enabled: false, deletedAt: uninstall ? sql`now()` : undefined,
  }).where(owned(orgId, owner)).returning();
  await notify(tx, rows, uninstall ? "delete" : "update");
}
