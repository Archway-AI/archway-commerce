// Storage writes and reads for Shopify-compatible Wasm functions and their execution run logs.
// Each write runs inside the caller's transaction, enforces org scoping and optimistic versioning,
// and queues an outbox event under topic "functions/update".
import { randomUUIDv7 } from "node:crypto";
import { and, asc, count, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { allocateLegacyIds, requireVersion } from "../admin/catalog.ts";
import { userError, WriteError } from "../admin/input.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { appInstallations, type cartValidations, deliveryCustomizations, functionRuns, outbox, paymentCustomizations, shopFunctions, type TransformMetafield } from "../db/schema.ts";
import type { InstallFunctionInput } from "./admin-input.ts";
import { MAX_CONFIGURATION_BYTES, MAX_ENABLED_DISCOUNT_FUNCTIONS } from "./limits.ts";
import { CART_TRANSFORM_TARGET, DELIVERY_CUSTOMIZATION_TARGET, DELIVERY_OPTIONS_TRANSFORM_TARGET, FUNCTION_TARGETS, PAYMENT_CUSTOMIZATION_TARGET, PAYMENT_METHODS_TRANSFORM_TARGET, VALIDATION_TARGET } from "./targets.ts";

type FunctionRow = typeof shopFunctions.$inferSelect;
type FunctionPublicRow = Omit<FunctionRow, "wasmBytes" | "deliveryInstallationId" | "paymentInstallationId" | "validationInstallationId">;
type FunctionRunRow = typeof functionRuns.$inferSelect;

export const FUNCTION_PUBLIC_COLUMNS = {
  orgId: shopFunctions.orgId,
  id: shopFunctions.id,
  handle: shopFunctions.handle,
  title: shopFunctions.title,
  description: shopFunctions.description,
  ui: shopFunctions.ui,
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
  description: row.description,
  ui: row.ui,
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

// A registration-only write changes updated_at. Preserve the original fallback for older fields
// before that happens, including bulk activation and scope changes.
export function preserveFieldDates(table: typeof cartValidations | typeof deliveryCustomizations | typeof paymentCustomizations) {
  return sql`case when jsonb_path_exists(${table.metafields}, '$[*] ? (!exists(@.createdAt) || !exists(@.updatedAt))')
    then (select jsonb_agg(jsonb_build_object('createdAt', ${table.createdAt}, 'updatedAt', ${table.updatedAt}) || field order by position)
      from jsonb_array_elements(${table.metafields}) with ordinality as fields(field, position))
    else ${table.metafields} end`;
}

export async function assignRegistrationMetafields(
  tx: Tx, orgId: string, kind: "validation" | "payment customization" | "delivery customization", input: TransformMetafield[],
  writtenAt: Date, current?: { metafields: TransformMetafield[]; createdAt: Date; updatedAt: Date },
) {
  const invalid = () => userError(400, ["metafields"], `Invalid ${kind} metafields.`,
    kind === "validation" ? "INVALID_VALUE" : "INVALID_METAFIELDS");
  if (input.length > 250) throw invalid();
  const now = writtenAt.toISOString();
  const known = new Map(current?.metafields.map(field => [`${field.namespace}.${field.key}`, field]));
  const seen = new Set<string>();
  const fields = input.map(({ key, namespace, type, value, legacyId }) => {
    const ref = `${namespace}.${key}`;
    const retained = known.get(ref);
    if (!key || !namespace || !type || typeof value !== "string" || Buffer.byteLength(value) > MAX_CONFIGURATION_BYTES
      || seen.has(ref) || (legacyId !== undefined && legacyId !== retained?.legacyId)) throw invalid();
    seen.add(ref);
    // Ignore dates supplied by callers. Only a value or type change advances a retained field's clock.
    const changed = !retained || retained.value !== value || retained.type !== type;
    const createdAt = retained ? retained.createdAt ?? current!.createdAt.toISOString() : now;
    const updatedAt = changed ? now : retained.updatedAt ?? current!.updatedAt.toISOString();
    return { key, namespace, type, value, legacyId: retained?.legacyId, createdAt, updatedAt };
  });
  const missing = fields.filter(field => !field.legacyId);
  if (missing.length) {
    const ids = await allocateLegacyIds(tx, orgId, missing.length);
    missing.forEach((field, i) => { field.legacyId = String(ids[i]); });
  }
  return fields;
}

// A held create pins the module version because it has no registration to pin yet.
// Its approval must expire when this installation loses its write grant.
export async function invalidateDeployments(
  tx: Tx, orgId: string, appId: string, installationId: string, target: typeof DELIVERY_OPTIONS_TRANSFORM_TARGET | typeof PAYMENT_METHODS_TRANSFORM_TARGET | typeof VALIDATION_TARGET,
) {
  const installation = {
    [DELIVERY_OPTIONS_TRANSFORM_TARGET]: shopFunctions.deliveryInstallationId,
    [PAYMENT_METHODS_TRANSFORM_TARGET]: shopFunctions.paymentInstallationId,
    [VALIDATION_TARGET]: shopFunctions.validationInstallationId,
  }[target];
  const modules = await tx.update(shopFunctions)
    .set({ updatedAt: sql`now()`, version: sql`${shopFunctions.version} + 1` })
    .where(and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.appId, appId),
      eq(installation, installationId), eq(shopFunctions.target, target)))
    .returning(FUNCTION_PUBLIC_COLUMNS);
  for (const fn of modules) await queueFunctionUpdate(tx, orgId, fn, installationId);
}

export function deploymentScope(target: FunctionRow["target"]) {
  switch (target) {
    case CART_TRANSFORM_TARGET: return "write_cart_transforms";
    case DELIVERY_OPTIONS_TRANSFORM_TARGET: return "write_delivery_customizations";
    case PAYMENT_METHODS_TRANSFORM_TARGET: return "write_payment_customizations";
    case VALIDATION_TARGET: return "write_validations";
  }
}

export async function deploymentInstallation(db: Queryable, orgId: string, appId: string, target: FunctionRow["target"], lock = false) {
  const scope = deploymentScope(target);
  if (!scope) throw userError(400, ["appId"], "This target does not support app deployments.", "INVALID");
  const query = db.select({ id: appInstallations.id, scopes: appInstallations.grantedScopes }).from(appInstallations).where(and(
    eq(appInstallations.orgId, orgId), eq(appInstallations.appId, appId), isNull(appInstallations.uninstalledAt),
  ));
  const [installation] = await (lock ? query.for("update") : query);
  if (!installation || !installation.scopes.includes(scope)) {
    throw userError(403, ["appId"], `Install the app with ${scope} before deploying ${target}.`, "ACCESS_DENIED");
  }
  return installation.id;
}

// Merchant modules and manifest-managed source functions share the shop handle index.
export function ordinaryFunction() {
  return and(ne(shopFunctions.target, CART_TRANSFORM_TARGET), isNull(shopFunctions.paymentInstallationId),
    isNull(shopFunctions.validationInstallationId), isNull(shopFunctions.deliveryInstallationId));
}

export async function installFunction(tx: Tx, orgId: string, input: InstallFunctionInput, installationId?: string) {
  let deliveryInstallationId: string | null = null;
  let paymentInstallationId: string | null = null;
  let validationInstallationId: string | null = null;
  if (deploymentScope(input.target)) {
    if (!input.appId) throw userError(400, ["appId"], "This function requires an app.", "INVALID");
    const live = await deploymentInstallation(tx, orgId, input.appId, input.target, true);
    if (input.target === DELIVERY_OPTIONS_TRANSFORM_TARGET) deliveryInstallationId = live;
    if (input.target === PAYMENT_METHODS_TRANSFORM_TARGET) paymentInstallationId = live;
    if (input.target === VALIDATION_TARGET) validationInstallationId = live;
    if (installationId !== undefined && installationId !== live) throw userError(409, ["appId"], "The app installation changed.", "CONFLICT");
  } else if (input.appId !== undefined) {
    throw userError(400, ["appId"], "Only cart transforms, validations, delivery option and payment method transforms may specify an appId.", "INVALID");
  }
  const [existing] = await tx
    .select({ id: shopFunctions.id })
    .from(shopFunctions)
    .where(and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.handle, input.handle),
      input.appId ? eq(shopFunctions.appId, input.appId) : ordinaryFunction()));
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
      deliveryInstallationId,
      paymentInstallationId,
      validationInstallationId,
      handle: input.handle,
      title: input.title,
      description: input.description,
      ui: input.ui,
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

  await queueFunctionUpdate(tx, orgId, row, deliveryInstallationId ?? paymentInstallationId ?? validationInstallationId);
  return functionView(row);
}

export async function lockFunctionActivation(tx: Tx, orgId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`function-enable:${orgId}`}, 0))`);
}

const MAX_ACTIVE_CUSTOMIZATIONS = 25;

// Merchant/source modules and explicit registrations consume the same shop quota per API.
type CustomizationTarget = typeof DELIVERY_CUSTOMIZATION_TARGET | typeof PAYMENT_CUSTOMIZATION_TARGET;

async function activeCustomizations(tx: Tx, orgId: string, target: CustomizationTarget) {
  const table = target === DELIVERY_CUSTOMIZATION_TARGET ? deliveryCustomizations : paymentCustomizations;
  const { rows: [usage] } = await tx.execute<{ active: number }>(sql`
    select ((select count(*) from base.cm__functions where org_id = ${orgId} and enabled and target = ${target})
      + (select count(*) from ${table} where org_id = ${orgId} and enabled and deleted_at is null))::int as active`);
  return usage.active;
}

export async function assertCustomizationCapacity(tx: Tx, orgId: string, target: CustomizationTarget, additional: number) {
  if (additional <= 0) return;
  await lockFunctionActivation(tx, orgId);
  const active = await activeCustomizations(tx, orgId, target);
  if (active + additional > MAX_ACTIVE_CUSTOMIZATIONS) {
    const code = target === DELIVERY_CUSTOMIZATION_TARGET ? "MAXIMUM_ACTIVE_DELIVERY_CUSTOMIZATIONS" : "MAXIMUM_ACTIVE_PAYMENT_CUSTOMIZATIONS";
    throw userError(409, ["enabled"], `A shop may have at most ${MAX_ACTIVE_CUSTOMIZATIONS} active ${FUNCTION_TARGETS[target].label}.`, code);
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
  if (current.target === VALIDATION_TARGET) {
    throw userError(409, ["id"], "Use validationCreate and validationUpdate to manage this validation function.", "INVALID");
  }
  if (current.target === DELIVERY_OPTIONS_TRANSFORM_TARGET) {
    throw userError(409, ["id"], "Use deliveryCustomizationCreate and deliveryCustomizationActivation to manage this delivery function.", "INVALID");
  }
  if (current.target === PAYMENT_METHODS_TRANSFORM_TARGET) {
    throw userError(409, ["id"], "Use paymentCustomizationCreate and paymentCustomizationActivation to manage this payment function.", "INVALID");
  }
  requireVersion(expectedVersion, current.version);
  if (enabled && !current.enabled && current.target === PAYMENT_CUSTOMIZATION_TARGET) {
    await assertCustomizationCapacity(tx, orgId, current.target, 1);
  } else if (enabled && !current.enabled) {
    // Keep the original /functions/enable error contract for standalone delivery modules.
    const delivery = current.target === DELIVERY_CUSTOMIZATION_TARGET;
    const limit = delivery ? MAX_ACTIVE_CUSTOMIZATIONS : MAX_ENABLED_DISCOUNT_FUNCTIONS;
    const n = delivery
      ? await activeCustomizations(tx, orgId, DELIVERY_CUSTOMIZATION_TARGET)
      : (await tx.select({ n: count() }).from(shopFunctions)
        .where(and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.enabled, true), eq(shopFunctions.target, current.target))))[0].n;
    if (n >= limit) {
      const label = FUNCTION_TARGETS[current.target].label;
      throw userError(400, ["id"], `A shop can have at most ${limit} ${label} enabled. Disable one first.`, "MAXIMUM_EXCEEDED");
    }
  }

  return changeEnabled(tx, orgId, id, enabled);
}

export async function setTransformEnabled(tx: Tx, orgId: string, appId: string, id: string, enabled: boolean) {
  return changeEnabled(tx, orgId, id, enabled, appId);
}

async function changeEnabled(tx: Tx, orgId: string, id: string, enabled: boolean, appId?: string) {
  const key = and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.id, id),
    appId ? and(eq(shopFunctions.appId, appId), eq(shopFunctions.target, CART_TRANSFORM_TARGET)) : ordinaryFunction());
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

export async function deleteFunction(tx: Tx, orgId: string, id: string, expectedVersion?: number) {
  const key = and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.id, id));
  const [current] = await tx.select(FUNCTION_PUBLIC_COLUMNS).from(shopFunctions).where(key).for("no key update");
  if (!current) {
    throw userError(404, ["id"], "Function not found", "NOT_FOUND");
  }
  if (current.appId !== null) {
    throw userError(
      409,
      ["id"],
      "App-owned functions cannot be deleted directly. Uninstall or upgrade the owning app instead.",
      "APP_OWNED_FUNCTION",
    );
  }
  if (expectedVersion !== undefined) {
    requireVersion(expectedVersion, current.version);
  }
  await tx.delete(shopFunctions).where(key);
  await queueFunctionUpdate(tx, orgId, { ...current, enabled: false, updatedAt: new Date() });
  return { deletedFunctionId: current.id, userErrors: [] };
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
