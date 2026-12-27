// Storage writes and reads for Shopify-compatible Wasm functions and their execution run logs.
// Each write runs inside the caller's transaction, enforces org scoping and optimistic versioning,
// and queues an outbox event under topic "functions/update".
import { randomUUIDv7 } from "node:crypto";
import { and, asc, count, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { requireVersion } from "../admin/catalog.ts";
import { userError, WriteError } from "../admin/input.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { appInstallations, functionRuns, outbox, shopFunctions } from "../db/schema.ts";
import type { InstallFunctionInput } from "./admin-input.ts";
import { MAX_ENABLED_DISCOUNT_FUNCTIONS } from "./limits.ts";
import { CART_TRANSFORM_TARGET, FUNCTION_TARGETS, PAYMENT_CUSTOMIZATION_TARGET, PAYMENT_METHODS_TRANSFORM_TARGET } from "./targets.ts";

type FunctionRow = typeof shopFunctions.$inferSelect;
type FunctionPublicRow = Omit<FunctionRow, "wasmBytes" | "paymentInstallationId">;
type FunctionRunRow = typeof functionRuns.$inferSelect;

const FUNCTION_PUBLIC_COLUMNS = {
  orgId: shopFunctions.orgId,
  id: shopFunctions.id,
  handle: shopFunctions.handle,
  title: shopFunctions.title,
  apiType: shopFunctions.apiType,
  apiVersion: shopFunctions.apiVersion,
  target: shopFunctions.target,
  exportName: shopFunctions.exportName,
  inputQuery: shopFunctions.inputQuery,
  wasmSha256: shopFunctions.wasmSha256,
  wasmSizeBytes: shopFunctions.wasmSizeBytes,
  discountClasses: shopFunctions.discountClasses,
  combinesWithProduct: shopFunctions.combinesWithProduct,
  combinesWithOrder: shopFunctions.combinesWithOrder,
  combinesWithShipping: shopFunctions.combinesWithShipping,
  configuration: shopFunctions.configuration,
  enabled: shopFunctions.enabled,
  startsAt: shopFunctions.startsAt,
  endsAt: shopFunctions.endsAt,
  createdAt: shopFunctions.createdAt,
  updatedAt: shopFunctions.updatedAt,
  version: shopFunctions.version,
  appId: shopFunctions.appId,
} as const;

export const functionView = (row: FunctionPublicRow) => ({
  ...(row.appId ? { appId: row.appId } : {}),
  id: row.id,
  handle: row.handle,
  title: row.title,
  apiType: row.apiType,
  apiVersion: row.apiVersion,
  target: row.target,
  exportName: row.exportName,
  inputQuery: row.inputQuery,
  wasmSha256: row.wasmSha256,
  wasmSizeBytes: row.wasmSizeBytes,
  discountClasses: row.discountClasses,
  combinesWith: {
    productDiscounts: row.combinesWithProduct,
    orderDiscounts: row.combinesWithOrder,
    shippingDiscounts: row.combinesWithShipping,
  },
  configuration: row.configuration,
  enabled: row.enabled,
  startsAt: row.startsAt?.toISOString() ?? null,
  endsAt: row.endsAt?.toISOString() ?? null,
  version: row.version,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

/** `payloads: false` leaves execution metrics only: input, output, logs and error text can carry whatever the query selected, buyer data included. */
export const functionRunView = (row: FunctionRunRow, payloads = true) => ({
  id: row.id,
  functionId: row.functionId,
  target: row.target,
  status: row.status,
  errorCode: row.errorCode,
  errorMessage: payloads ? row.errorMessage : null,
  fuelUsed: Number(row.fuelUsed),
  fuelLimit: Number(row.fuelLimit),
  memoryBytes: Number(row.memoryBytes),
  durationMs: row.durationMs,
  inputJson: payloads ? row.inputJson : null,
  outputJson: payloads ? row.outputJson : null,
  logs: payloads ? row.logs : "",
  cartId: row.cartId,
  createdAt: row.createdAt.toISOString(),
});

export const functionEvent = (row: FunctionPublicRow) => ({
  id: row.id,
  handle: row.handle,
  title: row.title,
  apiType: row.apiType,
  apiVersion: row.apiVersion,
  target: row.target,
  wasmSha256: row.wasmSha256,
  wasmSizeBytes: row.wasmSizeBytes,
  discountClasses: row.discountClasses,
  enabled: row.enabled,
  startsAt: row.startsAt?.toISOString() ?? null,
  endsAt: row.endsAt?.toISOString() ?? null,
  version: row.version,
  updatedAt: row.updatedAt.toISOString(),
});

async function queueFunctionUpdate(tx: Tx, orgId: string, row: FunctionPublicRow, audienceInstallationId?: string | null): Promise<void> {
  await tx.insert(outbox).values({
    orgId,
    id: randomUUIDv7(),
    topic: "functions/update",
    audienceInstallationId,
    payload: functionEvent(row),
  });
}

// A held create pins the module version because it has no registration to pin yet.
// Its approval must expire when this installation loses its write grant.
export async function invalidatePaymentDeployments(tx: Tx, orgId: string, appId: string, installationId: string) {
  const modules = await tx.update(shopFunctions)
    .set({ updatedAt: sql`now()`, version: sql`${shopFunctions.version} + 1` })
    .where(and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.appId, appId),
      eq(shopFunctions.paymentInstallationId, installationId), eq(shopFunctions.target, PAYMENT_METHODS_TRANSFORM_TARGET)))
    .returning(FUNCTION_PUBLIC_COLUMNS);
  for (const fn of modules) await queueFunctionUpdate(tx, orgId, fn, installationId);
}

export async function deploymentInstallation(db: Queryable, orgId: string, appId: string, target: FunctionRow["target"], lock = false) {
  const scope = target === PAYMENT_METHODS_TRANSFORM_TARGET ? "write_payment_customizations" : "write_cart_transforms";
  const query = db.select({ id: appInstallations.id, scopes: appInstallations.grantedScopes }).from(appInstallations).where(and(
    eq(appInstallations.orgId, orgId), eq(appInstallations.appId, appId), isNull(appInstallations.uninstalledAt),
  ));
  const [installation] = await (lock ? query.for("update") : query);
  if (!installation || !installation.scopes.includes(scope)) {
    throw userError(403, ["appId"], `Install the app with ${scope} before deploying ${target}.`, "ACCESS_DENIED");
  }
  return installation.id;
}

export async function installFunction(tx: Tx, orgId: string, input: InstallFunctionInput, installationId?: string) {
  let paymentInstallationId: string | null = null;
  if (input.target === CART_TRANSFORM_TARGET || input.target === PAYMENT_METHODS_TRANSFORM_TARGET) {
    if (!input.appId) throw userError(400, ["appId"], "This function requires an app.", "INVALID");
    const live = await deploymentInstallation(tx, orgId, input.appId, input.target, true);
    if (input.target === PAYMENT_METHODS_TRANSFORM_TARGET) paymentInstallationId = live;
    if (installationId !== undefined && installationId !== live) throw userError(409, ["appId"], "The app installation changed.", "CONFLICT");
  } else if (input.appId !== undefined) {
    throw userError(400, ["appId"], "Only a cart transform or payment method transform may specify an appId.", "INVALID");
  }
  const [existing] = await tx
    .select({ id: shopFunctions.id })
    .from(shopFunctions)
    .where(and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.handle, input.handle),
      input.appId ? eq(shopFunctions.appId, input.appId) : and(ne(shopFunctions.target, CART_TRANSFORM_TARGET), isNull(shopFunctions.paymentInstallationId))));
  if (existing) {
    throw new WriteError(409, "A function with that handle already exists", [
      { field: ["handle"], message: "A function with that handle already exists", code: "TAKEN" },
    ]);
  }

  const [row] = await tx
    .insert(shopFunctions)
    .values({
      orgId,
      id: randomUUIDv7(),
      appId: input.appId ?? null,
      paymentInstallationId,
      handle: input.handle,
      title: input.title,
      apiType: input.apiType,
      apiVersion: input.apiVersion,
      target: input.target,
      exportName: input.exportName,
      inputQuery: input.inputQuery,
      wasmBytes: input.wasmBytes,
      wasmSha256: input.wasmSha256,
      wasmSizeBytes: input.wasmSizeBytes,
      discountClasses: input.discountClasses,
      combinesWithProduct: input.combinesWith.productDiscounts,
      combinesWithOrder: input.combinesWith.orderDiscounts,
      combinesWithShipping: input.combinesWith.shippingDiscounts,
      configuration: input.configuration,
      startsAt: input.startsAt ?? null,
      endsAt: input.endsAt ?? null,
      enabled: false,
      version: 1,
    })
    .returning(FUNCTION_PUBLIC_COLUMNS);

  await queueFunctionUpdate(tx, orgId, row, paymentInstallationId);
  return functionView(row);
}

export async function lockFunctionActivation(tx: Tx, orgId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`function-enable:${orgId}`}, 0))`);
}

const MAX_ACTIVE_PAYMENTS = 25;

// Count both kinds of payment execution under the same shop lock as ordinary /functions enable.
export async function assertPaymentCapacity(tx: Tx, orgId: string, additional: number) {
  if (additional <= 0) return;
  await lockFunctionActivation(tx, orgId);
  const { rows: [usage] } = await tx.execute<{ active: number }>(sql`
    select ((select count(*) from base.cm__functions where org_id = ${orgId} and enabled and target = ${PAYMENT_CUSTOMIZATION_TARGET})
      + (select count(*) from base.cm__payment_customizations where org_id = ${orgId} and enabled and deleted_at is null))::int as active`);
  if (usage.active + additional > MAX_ACTIVE_PAYMENTS) {
    throw userError(409, ["enabled"], `A shop may have at most ${MAX_ACTIVE_PAYMENTS} active payment customizations.`, "MAXIMUM_ACTIVE_PAYMENT_CUSTOMIZATIONS");
  }
}

export async function setFunctionEnabled(
  tx: Tx,
  orgId: string,
  id: string,
  expectedVersion: number,
  enabled: boolean,
) {
  const key = and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.id, id));
  // One enable at a time per shop, so two cannot both pass the count below.
  if (enabled) await lockFunctionActivation(tx, orgId);
  const [current] = await tx.select(FUNCTION_PUBLIC_COLUMNS).from(shopFunctions).where(key).for("no key update");
  if (!current) {
    throw userError(404, ["id"], "Function not found", "NOT_FOUND");
  }
  if (current.target === CART_TRANSFORM_TARGET) {
    throw userError(409, ["id"], "Use cartTransformCreate or cartTransformDelete to manage a cart transform.", "INVALID");
  }
  if (current.target === PAYMENT_METHODS_TRANSFORM_TARGET) {
    throw userError(409, ["id"], "Use paymentCustomizationCreate and paymentCustomizationActivation to manage this payment function.", "INVALID");
  }
  requireVersion(expectedVersion, current.version);
  if (enabled && !current.enabled && current.target === PAYMENT_CUSTOMIZATION_TARGET) {
    await assertPaymentCapacity(tx, orgId, 1);
  } else if (enabled && !current.enabled) {
    const [{ n }] = await tx.select({ n: count() }).from(shopFunctions)
      .where(and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.enabled, true), eq(shopFunctions.target, current.target)));
    if (n >= MAX_ENABLED_DISCOUNT_FUNCTIONS) {
      const label = FUNCTION_TARGETS[current.target].label;
      throw userError(400, ["id"], `A shop can have at most ${MAX_ENABLED_DISCOUNT_FUNCTIONS} ${label} enabled. Disable one first.`, "MAXIMUM_EXCEEDED");
    }
  }

  return changeEnabled(tx, orgId, id, enabled);
}

export async function setTransformEnabled(tx: Tx, orgId: string, appId: string, id: string, enabled: boolean) {
  return changeEnabled(tx, orgId, id, enabled, appId);
}

async function changeEnabled(tx: Tx, orgId: string, id: string, enabled: boolean, appId?: string) {
  const key = and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.id, id),
    appId ? and(eq(shopFunctions.appId, appId), eq(shopFunctions.target, CART_TRANSFORM_TARGET)) : and(ne(shopFunctions.target, CART_TRANSFORM_TARGET), isNull(shopFunctions.paymentInstallationId)));
  const [row] = await tx
    .update(shopFunctions)
    .set({
      enabled,
      updatedAt: new Date(),
      version: sql`${shopFunctions.version} + 1`,
    })
    .where(key)
    .returning(FUNCTION_PUBLIC_COLUMNS);
  if (!row) throw userError(404, ["functionHandle"], "Function not found.", "FUNCTION_NOT_FOUND");

  await queueFunctionUpdate(tx, orgId, row);
  return functionView(row);
}

export async function listFunctions(db: Db, orgId: string) {
  const rows = await db
    .select(FUNCTION_PUBLIC_COLUMNS)
    .from(shopFunctions)
    .where(eq(shopFunctions.orgId, orgId))
    .orderBy(asc(shopFunctions.createdAt), asc(shopFunctions.id));
  return { functions: rows.map(functionView) };
}

export async function getFunction(db: Db, orgId: string, id: string) {
  const [row] = await db
    .select(FUNCTION_PUBLIC_COLUMNS)
    .from(shopFunctions)
    .where(and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.id, id)));
  if (!row) {
    throw userError(404, ["id"], "Function not found", "NOT_FOUND");
  }
  return functionView(row);
}

export async function listFunctionRuns(db: Db, orgId: string, functionId: string, limit = 50, payloads = true) {
  const [fn] = await db
    .select({ id: shopFunctions.id })
    .from(shopFunctions)
    .where(and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.id, functionId)));
  if (!fn) {
    throw userError(404, ["functionId"], "Function not found", "NOT_FOUND");
  }

  const clamped = Math.min(100, Math.max(1, Math.trunc(limit)));
  const rows = await db
    .select()
    .from(functionRuns)
    .where(and(eq(functionRuns.orgId, orgId), eq(functionRuns.functionId, functionId)))
    .orderBy(desc(functionRuns.createdAt), desc(functionRuns.id))
    .limit(clamped);
  return { runs: rows.map((row) => functionRunView(row, payloads)) };
}
