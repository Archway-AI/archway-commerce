// A deployed validation module can have many settings and activation records. Only the
// installing app can manage them. Keep registration IDs on retired rows for run history.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, count, eq, getTableColumns, isNull, sql } from "drizzle-orm";
import { userError } from "../admin/input.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { appInstallations, outbox, cartValidations, shopFunctions, type TransformMetafield } from "../db/schema.ts";
import { assignRegistrationMetafields, preserveFieldDates, invalidateDeployments, lockFunctionActivation } from "./store.ts";
import { VALIDATION_TARGET } from "./targets.ts";

export type ValidationOwner = { appId: string; installationId: string };
export type ValidationRow = typeof cartValidations.$inferSelect;
export type ValidationWrite = {
  functionHandle?: string;
  functionId?: string;
  functionVersion?: number;
  title?: string;
  enabled?: boolean;
  blockOnFailure?: boolean;
  metafields?: TransformMetafield[];
  version?: number;
};

const notFound = () => userError(404, ["id"], "Validation not found.", "NOT_FOUND");
const changed = () => userError(409, ["id"], "Validation changed. Read it again before editing.", "INVALID");

function liveInstallation(orgId: string, owner: ValidationOwner) {
  return and(eq(appInstallations.orgId, orgId), eq(appInstallations.appId, owner.appId),
    eq(appInstallations.id, owner.installationId), isNull(appInstallations.uninstalledAt));
}

function owned(orgId: string, owner: ValidationOwner) {
  return and(eq(cartValidations.orgId, orgId), eq(cartValidations.appId, owner.appId),
    eq(cartValidations.installationId, owner.installationId), isNull(cartValidations.deletedAt));
}

function deployment(orgId: string, owner: ValidationOwner) {
  return and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.appId, owner.appId),
    eq(shopFunctions.validationInstallationId, owner.installationId), eq(shopFunctions.target, VALIDATION_TARGET));
}

export async function findValidationFunction(db: Queryable, orgId: string, owner: ValidationOwner, handle: string) {
  const [fn] = await db.select({ id: shopFunctions.id, version: shopFunctions.version }).from(shopFunctions)
    .innerJoin(appInstallations, liveInstallation(orgId, owner))
    .where(and(deployment(orgId, owner), eq(shopFunctions.handle, handle), sql`'write_validations' = any(${appInstallations.grantedScopes})`));
  return fn ?? null;
}

function readRegistrations(db: Queryable, orgId: string, owner: ValidationOwner, id?: string) {
  return db.select(getTableColumns(cartValidations)).from(cartValidations)
    .innerJoin(appInstallations, liveInstallation(orgId, owner))
    .where(and(owned(orgId, owner), id === undefined ? undefined : eq(cartValidations.id, id),
      sql`${appInstallations.grantedScopes} && array['read_validations', 'write_validations']`))
    .orderBy(asc(cartValidations.createdAt), asc(cartValidations.id));
}

export async function listValidations(db: Queryable, orgId: string, owner: ValidationOwner) {
  return readRegistrations(db, orgId, owner);
}

export async function getValidation(db: Queryable, orgId: string, owner: ValidationOwner, id: string) {
  const [row] = await readRegistrations(db, orgId, owner, id);
  return row ?? null;
}

async function lockInstallation(tx: Tx, orgId: string, owner: ValidationOwner) {
  const [live] = await tx.select({ scopes: appInstallations.grantedScopes }).from(appInstallations)
    .where(liveInstallation(orgId, owner)).for("update");
  if (!live?.scopes.includes("write_validations")) {
    throw userError(403, null, "The installation needs write_validations.", "APP_NOT_AUTHORIZED");
  }
}

async function notify(tx: Tx, rows: ValidationRow[], operation: "create" | "update" | "delete") {
  if (!rows.length) return;
  await tx.insert(outbox).values(rows.map(row => ({
    orgId: row.orgId, id: randomUUIDv7(), topic: "validations/update", audienceInstallationId: row.installationId,
    payload: { id: row.id, function_id: row.functionId, enabled: row.enabled, block_on_failure: row.blockOnFailure, version: row.version, operation },
  })));
}

function titleOf(title: string) {
  if (typeof title !== "string" || !title.trim()) throw userError(400, ["title"], "A title is required.", "BLANK");
  if (title.includes("\0")) throw userError(400, ["title"], "Invalid title.", "INVALID_VALUE");
  if ([...title.trim()].length > 255) throw userError(400, ["title"], "Supply a title of at most 255 characters.", "TOO_LONG");
  return title.trim();
}

const MAX_ACTIVE_VALIDATIONS = 25;

async function requireCapacity(tx: Tx, orgId: string) {
  await lockFunctionActivation(tx, orgId);
  const [{ active }] = await tx.select({ active: count() }).from(cartValidations)
    .where(and(eq(cartValidations.orgId, orgId), eq(cartValidations.enabled, true), isNull(cartValidations.deletedAt)));
  if (active >= MAX_ACTIVE_VALIDATIONS) {
    throw userError(409, ["enable"], `A shop may have at most ${MAX_ACTIVE_VALIDATIONS} active validations.`, "MAX_VALIDATIONS_ACTIVATED");
  }
}

async function checkFunction(tx: Tx, orgId: string, owner: ValidationOwner, input: ValidationWrite, current?: ValidationRow) {
  if (!input.functionHandle && !current) throw userError(400, ["functionHandle"], "Supply a function handle.", "MISSING_FUNCTION_IDENTIFIER");
  const [fn] = await tx.select({ writtenAt: sql`now()`.mapWith(shopFunctions.createdAt), id: shopFunctions.id, handle: shopFunctions.handle, title: shopFunctions.title, version: shopFunctions.version }).from(shopFunctions)
    .where(and(deployment(orgId, owner), current ? eq(shopFunctions.id, current.functionId) : eq(shopFunctions.handle, input.functionHandle!)))
    .for("share");
  if (!fn) throw userError(404, ["functionHandle"], "Validation function not found.", "FUNCTION_NOT_FOUND");
  if ((input.functionHandle !== undefined && input.functionHandle !== fn.handle) || (input.functionId !== undefined && input.functionId !== fn.id)) {
    throw userError(409, ["functionHandle"], "The validation function cannot be changed.", "INVALID");
  }
  if (input.functionVersion !== undefined && input.functionVersion !== fn.version) {
    throw userError(409, ["functionHandle"], "The deployed validation function changed.", "INVALID");
  }
  return fn;
}

export async function createValidation(tx: Tx, orgId: string, owner: ValidationOwner, input: ValidationWrite) {
  await lockInstallation(tx, orgId, owner);
  const enabled = input.enabled ?? false;
  if (enabled) await requireCapacity(tx, orgId);
  const fn = await checkFunction(tx, orgId, owner, input);
  const title = titleOf(input.title ?? fn.title);
  const metafields = await assignRegistrationMetafields(tx, orgId, "validation", input.metafields ?? [], fn.writtenAt);
  const [row] = await tx.insert(cartValidations).values({
    orgId, id: randomUUIDv7(), appId: owner.appId, installationId: owner.installationId, functionId: fn.id,
    title, enabled, blockOnFailure: input.blockOnFailure ?? false, metafields,
  }).returning();
  await notify(tx, [row], "create");
  return row;
}

async function lockRow(tx: Tx, orgId: string, owner: ValidationOwner, id: string, version?: number) {
  await lockInstallation(tx, orgId, owner);
  const [current] = await tx.select().from(cartValidations).where(and(owned(orgId, owner), eq(cartValidations.id, id))).for("update");
  if (!current) throw notFound();
  if (current.version !== version) throw changed();
  return current;
}

const touch = () => ({ updatedAt: sql`now()`, version: sql`${cartValidations.version} + 1` });

export async function updateValidation(tx: Tx, orgId: string, owner: ValidationOwner, id: string, input: ValidationWrite) {
  const current = await lockRow(tx, orgId, owner, id, input.version);
  if (input.enabled && !current.enabled) await requireCapacity(tx, orgId);
  const fn = await checkFunction(tx, orgId, owner, input, current);
  const [row] = await tx.update(cartValidations).set({
    ...touch(), title: input.title === undefined ? undefined : titleOf(input.title),
    enabled: input.enabled, blockOnFailure: input.blockOnFailure,
    metafields: input.metafields === undefined ? preserveFieldDates(cartValidations)
      : await assignRegistrationMetafields(tx, orgId, "validation", input.metafields, fn.writtenAt, current),
  }).where(and(owned(orgId, owner), eq(cartValidations.id, id))).returning();
  await notify(tx, [row], "update");
  return row;
}

export async function deleteValidation(tx: Tx, orgId: string, owner: ValidationOwner, id: string, version: number) {
  await lockRow(tx, orgId, owner, id, version);
  // Retain only the identity needed by the run log, never deleted configuration.
  const [row] = await tx.update(cartValidations).set({
    ...touch(), enabled: false, deletedAt: sql`now()`, metafields: [], title: "Deleted validation",
  })
    .where(and(owned(orgId, owner), eq(cartValidations.id, id))).returning();
  await notify(tx, [row], "delete");
  return { id };
}

// Called after the installation has been locked. A narrower grant cannot leave
// an old approval ready to activate when the scope is restored.
export async function retireValidations(tx: Tx, orgId: string, owner: ValidationOwner, uninstall: boolean) {
  if (!uninstall) await invalidateDeployments(tx, orgId, owner.appId, owner.installationId, VALIDATION_TARGET);
  const rows = await tx.update(cartValidations).set({
    ...touch(), enabled: false, deletedAt: uninstall ? sql`now()` : undefined, metafields: preserveFieldDates(cartValidations),
  }).where(owned(orgId, owner)).returning();
  await notify(tx, rows, uninstall ? "delete" : "update");
}
