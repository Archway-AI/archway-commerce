// A deployed delivery or payment module can have many settings and activation records. Only the
// installing app can manage them. Keep registration IDs on retired rows for run history.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, getTableColumns, inArray, isNull, sql } from "drizzle-orm";
import { userError } from "../admin/input.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { appInstallations, deliveryCustomizations, outbox, paymentCustomizations, shopFunctions, type TransformMetafield } from "../db/schema.ts";
import { assertCustomizationCapacity, assignRegistrationMetafields, preserveFieldDates, invalidateDeployments } from "./store.ts";
import { DELIVERY_CUSTOMIZATION_TARGET, DELIVERY_OPTIONS_TRANSFORM_TARGET, PAYMENT_CUSTOMIZATION_TARGET, PAYMENT_METHODS_TRANSFORM_TARGET } from "./targets.ts";

export type CustomizationOwner = { appId: string; installationId: string };
export type CustomizationRow = typeof paymentCustomizations.$inferSelect | typeof deliveryCustomizations.$inferSelect;
export type CustomizationWrite = {
  functionHandle?: string;
  functionId?: string;
  functionVersion?: number;
  title?: string;
  enabled?: boolean;
  metafields?: TransformMetafield[];
  version?: number;
};

export function customizationStore(kind: "payment" | "delivery") {
  const delivery = kind === "delivery";
  const table = delivery ? deliveryCustomizations : paymentCustomizations;
  const installationColumn = delivery ? shopFunctions.deliveryInstallationId : shopFunctions.paymentInstallationId;
  const target = delivery ? DELIVERY_OPTIONS_TRANSFORM_TARGET : PAYMENT_METHODS_TRANSFORM_TARGET;
  const legacyTarget = delivery ? DELIVERY_CUSTOMIZATION_TARGET : PAYMENT_CUSTOMIZATION_TARGET;
  const label = delivery ? "Delivery" : "Payment";
  const readScope = `read_${kind}_customizations`;
  const writeScope = `write_${kind}_customizations`;
  const notFound = () => userError(404, ["id"], `${label} customization not found.`, delivery ? "DELIVERY_CUSTOMIZATION_NOT_FOUND" : "PAYMENT_CUSTOMIZATION_NOT_FOUND");
  const changed = () => userError(409, ["id"], `${label} customization changed. Read it again before editing.`, "INVALID");

  function liveInstallation(orgId: string, owner: CustomizationOwner) {
    return and(eq(appInstallations.orgId, orgId), eq(appInstallations.appId, owner.appId),
      eq(appInstallations.id, owner.installationId), isNull(appInstallations.uninstalledAt));
  }

  function owned(orgId: string, owner: CustomizationOwner) {
    return and(eq(table.orgId, orgId), eq(table.appId, owner.appId),
      eq(table.installationId, owner.installationId), isNull(table.deletedAt));
  }

  function deployment(orgId: string, owner: CustomizationOwner) {
    return and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.appId, owner.appId),
      eq(installationColumn, owner.installationId), eq(shopFunctions.target, target));
  }

  async function findFunction(db: Queryable, orgId: string, owner: CustomizationOwner, handle: string) {
    const [fn] = await db.select({ id: shopFunctions.id, version: shopFunctions.version }).from(shopFunctions)
      .innerJoin(appInstallations, liveInstallation(orgId, owner))
      .where(and(deployment(orgId, owner), eq(shopFunctions.handle, handle), sql`${writeScope} = any(${appInstallations.grantedScopes})`));
    return fn ?? null;
  }

  function readRegistrations(db: Queryable, orgId: string, owner: CustomizationOwner, id?: string) {
    return db.select(getTableColumns(table)).from(table)
      .innerJoin(appInstallations, liveInstallation(orgId, owner))
      .where(and(owned(orgId, owner), id === undefined ? undefined : eq(table.id, id),
        sql`${appInstallations.grantedScopes} && array[${readScope}, ${writeScope}]::text[]`))
      .orderBy(asc(table.createdAt), asc(table.id));
  }

  async function list(db: Queryable, orgId: string, owner: CustomizationOwner) {
    return readRegistrations(db, orgId, owner);
  }

  async function get(db: Queryable, orgId: string, owner: CustomizationOwner, id: string) {
    const [row] = await readRegistrations(db, orgId, owner, id);
    return row ?? null;
  }

  async function lockInstallation(tx: Tx, orgId: string, owner: CustomizationOwner) {
    const [live] = await tx.select({ scopes: appInstallations.grantedScopes }).from(appInstallations)
      .where(liveInstallation(orgId, owner)).for("update");
    if (!live?.scopes.includes(writeScope)) {
      throw userError(403, null, `The installation needs ${writeScope}.`, delivery ? "UNAUTHORIZED_APP_SCOPE" : "INVALID");
    }
  }

  async function notify(tx: Tx, rows: CustomizationRow[], operation: "create" | "update" | "activate" | "delete") {
    if (!rows.length) return;
    await tx.insert(outbox).values(rows.map(row => ({
      orgId: row.orgId, id: randomUUIDv7(), topic: delivery ? "delivery_customizations/update" : "payment_customizations/update", audienceInstallationId: row.installationId,
      payload: { id: row.id, function_id: row.functionId, enabled: row.enabled, version: row.version, operation },
    })));
  }

  function titleOf(title?: string) {
    if (typeof title !== "string" || !title.trim()) throw userError(400, ["title"], "A title is required.", "REQUIRED_INPUT_FIELD");
    if ([...title.trim()].length > 255 || title.includes("\0")) throw userError(400, ["title"], "Invalid title.", "INVALID");
    return title.trim();
  }

  async function checkFunction(tx: Tx, orgId: string, owner: CustomizationOwner, input: CustomizationWrite, current?: CustomizationRow) {
    if (!input.functionHandle && !current) throw userError(400, ["functionHandle"], "Supply a function handle.", "MISSING_FUNCTION_IDENTIFIER");
    const [fn] = await tx.select({ writtenAt: sql`now()`.mapWith(shopFunctions.createdAt), id: shopFunctions.id, handle: shopFunctions.handle, version: shopFunctions.version }).from(shopFunctions)
      .where(and(deployment(orgId, owner), current ? eq(shopFunctions.id, current.functionId) : eq(shopFunctions.handle, input.functionHandle!)))
      .for("share");
    if (!fn) throw userError(404, ["functionHandle"], `${label} function not found.`, "FUNCTION_NOT_FOUND");
    if ((input.functionHandle !== undefined && input.functionHandle !== fn.handle) || (input.functionId !== undefined && input.functionId !== fn.id)) {
      throw userError(409, ["functionHandle"], `The ${kind} function cannot be changed.`, "FUNCTION_ID_CANNOT_BE_CHANGED");
    }
    if (input.functionVersion !== undefined && input.functionVersion !== fn.version) {
      throw userError(409, ["functionHandle"], `The deployed ${kind} function changed.`, "INVALID");
    }
    return fn;
  }

  async function create(tx: Tx, orgId: string, owner: CustomizationOwner, input: CustomizationWrite) {
    await lockInstallation(tx, orgId, owner);
    const title = titleOf(input.title);
    const enabled = input.enabled ?? false;
    if (enabled) await assertCustomizationCapacity(tx, orgId, legacyTarget, 1);
    const fn = await checkFunction(tx, orgId, owner, input);
    const metafields = await assignRegistrationMetafields(tx, orgId, `${kind} customization`, input.metafields ?? [], fn.writtenAt);
    const [row] = await tx.insert(table).values({
      orgId, id: randomUUIDv7(), appId: owner.appId, installationId: owner.installationId, functionId: fn.id, title, enabled, metafields,
    }).returning();
    await notify(tx, [row], "create");
    return row;
  }

  async function lockRow(tx: Tx, orgId: string, owner: CustomizationOwner, id: string, version?: number) {
    await lockInstallation(tx, orgId, owner);
    const [current] = await tx.select().from(table).where(and(owned(orgId, owner), eq(table.id, id))).for("update");
    if (!current) throw notFound();
    if (current.version !== version) throw changed();
    return current;
  }

  const touch = () => ({ updatedAt: sql`now()`, version: sql`${table.version} + 1` });

  async function update(tx: Tx, orgId: string, owner: CustomizationOwner, id: string, input: CustomizationWrite) {
    const current = await lockRow(tx, orgId, owner, id, input.version);
    if (input.enabled && !current.enabled) await assertCustomizationCapacity(tx, orgId, legacyTarget, 1);
    const fn = await checkFunction(tx, orgId, owner, input, current);
    const [row] = await tx.update(table).set({
      ...touch(), title: input.title === undefined ? undefined : titleOf(input.title), enabled: input.enabled,
      metafields: input.metafields === undefined ? preserveFieldDates(table)
        : await assignRegistrationMetafields(tx, orgId, `${kind} customization`, input.metafields, fn.writtenAt, current),
    }).where(and(owned(orgId, owner), eq(table.id, id))).returning();
    await notify(tx, [row], "update");
    return row;
  }

  async function remove(tx: Tx, orgId: string, owner: CustomizationOwner, id: string, version: number) {
    await lockRow(tx, orgId, owner, id, version);
    // Retain only the identity needed by the run log, never deleted configuration.
    const [row] = await tx.update(table).set({
      ...touch(), enabled: false, deletedAt: sql`now()`, metafields: [], title: `Deleted ${kind} customization`,
    })
      .where(and(owned(orgId, owner), eq(table.id, id))).returning();
    await notify(tx, [row], "delete");
    return { id };
  }

  async function activate(
    tx: Tx, orgId: string, owner: CustomizationOwner, ids: readonly string[], enabled: boolean, versions: Record<string, number>,
  ) {
    if (!ids.length || ids.length > 250 || new Set(ids).size !== ids.length) {
      throw userError(400, ["ids"], "Supply 1 to 250 distinct IDs.", "INVALID");
    }
    await lockInstallation(tx, orgId, owner);
    const selected = and(owned(orgId, owner), inArray(table.id, [...ids]));
    const rows = await tx.select().from(table).where(selected).orderBy(asc(table.id)).for("update");
    if (rows.length !== ids.length) throw notFound();
    if (rows.some(row => row.version !== versions[row.id])) throw changed();
    if (enabled) await assertCustomizationCapacity(tx, orgId, legacyTarget, rows.filter(row => !row.enabled).length);
    const updates = await tx.update(table).set({ ...touch(), enabled, metafields: preserveFieldDates(table) })
      .where(and(selected, eq(table.enabled, !enabled))).returning();
    await notify(tx, updates, "activate");
    return { ids: [...ids] };
  }

  // Called after the installation has been locked. A narrower grant cannot leave
  // an old approval ready to activate when the scope is restored.
  async function retire(tx: Tx, orgId: string, owner: CustomizationOwner, uninstall: boolean) {
    if (!uninstall) await invalidateDeployments(tx, orgId, owner.appId, owner.installationId, target);
    const rows = await tx.update(table).set({
      ...touch(), enabled: false, deletedAt: uninstall ? sql`now()` : undefined, metafields: preserveFieldDates(table),
    }).where(owned(orgId, owner)).returning();
    await notify(tx, rows, uninstall ? "delete" : "update");
  }

  return { findFunction, list, get, create, update, remove, activate, retire };
}
