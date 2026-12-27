// Deployed Wasm belongs to an app. A separate registration activates it for exactly one installation.
// Lock the installation before touching the function, as scope changes and uninstall do.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, getTableColumns, isNull, sql } from "drizzle-orm";
import { allocateLegacyIds } from "../admin/catalog.ts";
import { userError } from "../admin/input.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { appInstallations, cartTransforms, shopFunctions, type TransformMetafield } from "../db/schema.ts";
import { MAX_CONFIGURATION_BYTES } from "./limits.ts";
import { setTransformEnabled } from "./store.ts";
import { CART_TRANSFORM_TARGET } from "./targets.ts";

export type { TransformMetafield };
export type TransformOwner = { appId: string; installationId: string };
export type CartTransformRow = typeof cartTransforms.$inferSelect;
export type CartTransformInput = {
  functionHandle: string;
  functionId: string;
  functionVersion?: number;
  blockOnFailure: boolean;
  metafields: readonly TransformMetafield[];
};

function installation(orgId: string, owner: TransformOwner) {
  return and(eq(appInstallations.orgId, orgId), eq(appInstallations.appId, owner.appId),
    eq(appInstallations.id, owner.installationId), isNull(appInstallations.uninstalledAt));
}

async function lockInstallation(tx: Tx, orgId: string, owner: TransformOwner, deleting: boolean) {
  const [live] = await tx.select({ scopes: appInstallations.grantedScopes }).from(appInstallations)
    .where(installation(orgId, owner)).for("update");
  if (!live?.scopes.includes("write_cart_transforms")) {
    throw userError(403, null, "The installation needs write_cart_transforms.", deleting ? "UNAUTHORIZED_APP_SCOPE" : "INPUT_INVALID");
  }
}

function ownedFunction(orgId: string, appId: string, handle: string) {
  return and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.appId, appId), eq(shopFunctions.handle, handle),
    eq(shopFunctions.target, CART_TRANSFORM_TARGET));
}

export async function findCartTransformFunction(db: Queryable, orgId: string, owner: TransformOwner, handle: string) {
  const [fn] = await db.select({ id: shopFunctions.id, version: shopFunctions.version }).from(shopFunctions)
    .innerJoin(appInstallations, installation(orgId, owner))
    .where(and(ownedFunction(orgId, owner.appId, handle), sql`'write_cart_transforms' = any(${appInstallations.grantedScopes})`));
  return fn ?? null;
}

function ownedTransform(orgId: string, owner: TransformOwner) {
  return and(eq(cartTransforms.orgId, orgId), eq(cartTransforms.appId, owner.appId), eq(cartTransforms.installationId, owner.installationId));
}

export async function listCartTransforms(db: Queryable, orgId: string, owner: TransformOwner): Promise<CartTransformRow[]> {
  return db.select(getTableColumns(cartTransforms)).from(cartTransforms)
    .innerJoin(appInstallations, installation(orgId, owner))
    .where(and(ownedTransform(orgId, owner), sql`${appInstallations.grantedScopes} && array['read_cart_transforms','write_cart_transforms']`))
    .orderBy(asc(cartTransforms.createdAt), asc(cartTransforms.id));
}

export async function getCartTransform(db: Queryable, orgId: string, owner: TransformOwner, id: string) {
  const [row] = await listCartTransforms(db, orgId, owner);
  return row?.id === id ? row : null;
}

export async function createCartTransform(tx: Tx, orgId: string, owner: TransformOwner, input: CartTransformInput): Promise<CartTransformRow> {
  await lockInstallation(tx, orgId, owner, false);
  const [fn] = await tx.select({ id: shopFunctions.id, version: shopFunctions.version }).from(shopFunctions)
    .where(ownedFunction(orgId, owner.appId, input.functionHandle)).for("update");
  if (!fn || fn.id !== input.functionId) {
    throw userError(404, ["functionHandle"], "No deployed cart transform has this handle.", "FUNCTION_NOT_FOUND");
  }
  const [current] = await tx.select({ functionId: cartTransforms.functionId }).from(cartTransforms).where(ownedTransform(orgId, owner));
  if (current) {
    const same = current.functionId === fn.id;
    throw userError(409, ["functionHandle"], same ? "Function already registered." : "An app may register only one cart transform per shop.",
      same ? "FUNCTION_ALREADY_REGISTERED" : "MAXIMUM_CART_TRANSFORMS");
  }
  if (input.functionVersion !== undefined && input.functionVersion !== fn.version) {
    throw userError(409, ["functionHandle"], "The deployed function changed after submission.", "INPUT_INVALID");
  }
  if (typeof input.blockOnFailure !== "boolean") throw userError(400, ["blockOnFailure"], "Expected a boolean.", "INPUT_INVALID");
  if (!Array.isArray(input.metafields) || input.metafields.length > 250 || input.metafields.some(field =>
    !field?.namespace || !field.key || !field.type || typeof field.value !== "string" || Buffer.byteLength(field.value) > MAX_CONFIGURATION_BYTES)) {
    throw userError(400, ["metafields"], "Invalid cart transform metafields.", "INVALID_METAFIELDS");
  }
  const ids = input.metafields.length ? await allocateLegacyIds(tx, orgId, input.metafields.length) : [];
  const metafields = input.metafields.map(({ namespace, key, type, value }, i) => ({
    namespace, key, type, value, legacyId: String(ids[i]),
  }));
  const [row] = await tx.insert(cartTransforms).values({
    orgId, id: randomUUIDv7(), appId: owner.appId, installationId: owner.installationId, functionId: fn.id,
    blockOnFailure: input.blockOnFailure, metafields,
  }).returning();
  await setTransformEnabled(tx, orgId, owner.appId, fn.id, true);
  return row;
}

export async function deleteCartTransform(tx: Tx, orgId: string, owner: TransformOwner, id: string) {
  await lockInstallation(tx, orgId, owner, true);
  const [row] = await tx.delete(cartTransforms).where(and(ownedTransform(orgId, owner), eq(cartTransforms.id, id))).returning();
  if (!row) throw userError(404, ["id"], "Cart transform not found.", "NOT_FOUND");
  await setTransformEnabled(tx, orgId, owner.appId, row.functionId, false);
  return { id: row.id };
}

/** The caller has locked and narrowed this installation. Regranting access must not reactivate old registrations. */
export async function revokeCartTransform(tx: Tx, orgId: string, owner: TransformOwner) {
  const [row] = await tx.delete(cartTransforms).where(ownedTransform(orgId, owner)).returning({ functionId: cartTransforms.functionId });
  if (row) await setTransformEnabled(tx, orgId, owner.appId, row.functionId, false);
}
