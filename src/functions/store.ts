// Storage writes and reads for Shopify-compatible Wasm functions and their execution run logs.
// Each write runs inside the caller's transaction, enforces org scoping and optimistic versioning,
// and queues an outbox event under topic "functions/update".
import { randomUUIDv7 } from "node:crypto";
import { and, asc, count, desc, eq, sql } from "drizzle-orm";
import { requireVersion } from "../admin/catalog.ts";
import { userError, WriteError } from "../admin/input.ts";
import type { Db, Tx } from "../db/client.ts";
import { functionRuns, outbox, shopFunctions } from "../db/schema.ts";
import type { InstallFunctionInput } from "./admin-input.ts";
import { MAX_ENABLED_DISCOUNT_FUNCTIONS } from "./limits.ts";
import { FUNCTION_TARGETS } from "./targets.ts";

type FunctionRow = typeof shopFunctions.$inferSelect;
type FunctionPublicRow = Omit<FunctionRow, "wasmBytes">;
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

async function queueFunctionUpdate(tx: Tx, orgId: string, row: FunctionPublicRow): Promise<void> {
  await tx.insert(outbox).values({
    orgId,
    id: randomUUIDv7(),
    topic: "functions/update",
    payload: functionEvent(row),
  });
}

export async function installFunction(tx: Tx, orgId: string, input: InstallFunctionInput) {
  const [existing] = await tx
    .select({ id: shopFunctions.id })
    .from(shopFunctions)
    .where(and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.handle, input.handle)));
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

  await queueFunctionUpdate(tx, orgId, row);
  return functionView(row);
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
  if (enabled) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`function-enable:${orgId}`}, 0))`);
  const [current] = await tx.select(FUNCTION_PUBLIC_COLUMNS).from(shopFunctions).where(key).for("no key update");
  if (!current) {
    throw userError(404, ["id"], "Function not found", "NOT_FOUND");
  }
  requireVersion(expectedVersion, current.version);
  if (enabled && !current.enabled) {
    const [{ n }] = await tx.select({ n: count() }).from(shopFunctions)
      .where(and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.enabled, true), eq(shopFunctions.target, current.target)));
    if (n >= MAX_ENABLED_DISCOUNT_FUNCTIONS) {
      const label = FUNCTION_TARGETS[current.target].label;
      throw userError(400, ["id"], `A shop can have at most ${MAX_ENABLED_DISCOUNT_FUNCTIONS} ${label} enabled. Disable one first.`, "MAXIMUM_EXCEEDED");
    }
  }

  const [row] = await tx
    .update(shopFunctions)
    .set({
      enabled,
      updatedAt: new Date(),
      version: current.version + 1,
    })
    .where(key)
    .returning(FUNCTION_PUBLIC_COLUMNS);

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
