// Loads enabled Shopify Discount Functions for a shop, executes them against a cart's priced
// snapshot (with full fault isolation), merges valid outputs through Shopify combination rules,
// and persists execution logs to base.cm__function_runs.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { emailHash } from "../customer/privacy.ts";
import type { CartPricing, PriceContext, PriceDiscount, PriceLine } from "../cart/pricing.ts";
import type { CartRow, Line, PricingVariant } from "../cart/store.ts";
import type { Db } from "../db/client.ts";
import { customers, functionRuns, redactedEmails } from "../db/schema.ts";
import type { FunctionDiscountClass, FunctionTarget } from "../db/schema.ts";
import { gid } from "../format.ts";
import { logger } from "../ops/log.ts";
import type { VerifiedCustomer } from "../pricing/load.ts";
import { executeFunction } from "./host.ts";
import { buildFunctionInput } from "./input.ts";
import type { FunctionInputContext, FunctionInputLine } from "./input.ts";
import { FUNCTION_RUN_RETENTION_MS, limitsForCart } from "./limits.ts";
import { priceCartWithFunctions } from "./merge.ts";
import type { ExecutedFunctionOutput, MergeLine } from "./merge.ts";
import { validateDiscountFunctionOutput } from "./output.ts";

export type EnabledDiscountFunction = {
  id: string;
  handle: string;
  title: string;
  target: FunctionTarget;
  exportName: string;
  inputQuery: string;
  wasmBytes: Buffer;
  discountClasses: FunctionDiscountClass[];
  combinesWith: { product: boolean; order: boolean; shipping: boolean };
  configuration: unknown | null;
};

export type PendingFunctionRun = {
  orgId: string;
  functionId: string;
  target: string;
  status: "success" | "failure";
  errorCode: string | null;
  errorMessage: string | null;
  fuelUsed: bigint;
  fuelLimit: bigint;
  memoryBytes: bigint;
  durationMs: number;
  inputJson: unknown | null;
  outputJson: unknown | null;
  logs: string;
  cartId: string | null;
  /** Who the run was for, so a payload written after their erasure is dropped. */
  buyerEmail?: string | null;
  buyerCustomerId?: string | null;
};

export type ApplyDiscountFunctionsParams = {
  orgId: string;
  cart: Pick<CartRow, "id" | "token" | "currency" | "buyerEmail" | "attributes" | "discountCodes">;
  entries: readonly { line: Line; variant: PricingVariant }[];
  priceLines: readonly PriceLine[];
  basePricing: CartPricing;
  discounts: readonly PriceDiscount[];
  priceContext: PriceContext;
  presentmentCurrencyRate: string;
  verifiedCustomer?: VerifiedCustomer | null;
  functions: readonly EnabledDiscountFunction[];
  /** The shop's IANA time zone (`shops.iana_timezone`); defaults to UTC. */
  shopTimeZone?: string | null;
};

export type ApplyDiscountFunctionsResult = {
  pricing: CartPricing;
  runs: PendingFunctionRun[];
};

const cartLineGid = (token: string, id: string) => `gid://shopify/CartLine/${id}?cart=${token}`;

const stripNullBytes = (value: string) => value.replaceAll("\0", "");

function safeParseJson(raw: string): unknown | null {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/**
 * Executes enabled Wasm discount functions against the cart's base pricing and merges valid
 * outputs with built-in discounts. Function failures are captured as run logs and skipped so
 * they never fail cart reads, cart mutations, or checkout.
 */
export async function applyDiscountFunctions(
  params: ApplyDiscountFunctionsParams,
): Promise<ApplyDiscountFunctionsResult> {
  const {
    orgId,
    cart,
    entries,
    priceLines,
    basePricing,
    discounts,
    priceContext,
    verifiedCustomer,
    functions,
  } = params;

  if (functions.length === 0) {
    return { pricing: basePricing, runs: [] };
  }

  const now = priceContext.now ?? new Date();

  const inputLines: FunctionInputLine[] = entries.map((entry, i) => {
    const priced = basePricing.lines[i];
    return {
      id: cartLineGid(cart.token, entry.line.id),
      quantity: entry.line.quantity,
      attributes: entry.line.attributes,
      unitMinor: priced.unitMinor,
      compareAtMinor: priced.compareAtMinor,
      subtotalMinor: priced.subtotalMinor,
      currency: cart.currency,
      variant: {
        id: gid("ProductVariant", entry.variant.legacyId),
        title: entry.variant.title,
        sku: entry.variant.sku,
        product: {
          id: entry.variant.product.id,
          title: entry.variant.product.title,
          handle: entry.variant.product.handle,
          vendor: entry.variant.product.vendor,
          productType: entry.variant.product.productType,
          collectionIds: [...entry.variant.collectionIds, ...(entry.variant.collectionGids ?? [])],
          tags: entry.variant.product.tags ?? [],
        },
      },
    };
  });

  const buyerIdentity: FunctionInputContext["buyerIdentity"] = {
    email: verifiedCustomer?.email ?? cart.buyerEmail ?? null,
    isAuthenticated: Boolean(verifiedCustomer),
    customer: verifiedCustomer
      ? {
          id: gid("Customer", verifiedCustomer.legacyId),
          email: verifiedCustomer.email,
          firstName: verifiedCustomer.firstName,
          lastName: verifiedCustomer.lastName,
          tags: verifiedCustomer.tags,
        }
      : null,
  };

  const withBuyer = (list: PendingFunctionRun[]) => {
    for (const run of list) {
      run.buyerEmail = buyerIdentity.email;
      run.buyerCustomerId = verifiedCustomer?.id ?? null;
    }
    return list;
  };
  const runs: PendingFunctionRun[] = [];
  const executedOutputs: ExecutedFunctionOutput[] = [];
  const limits = limitsForCart(entries.length);

  for (const fn of functions) {
    const inputCtx: FunctionInputContext = {
      currency: cart.currency,
      presentmentCurrencyRate: params.presentmentCurrencyRate,
      subtotalMinor: basePricing.subtotalMinor,
      lines: inputLines,
      attributes: cart.attributes,
      buyerIdentity,
      enteredDiscountCodes: basePricing.discountCodes.flatMap((c) =>
        c.applicable ? [{ code: c.code, rejectable: true }] : [],
      ),
      shopTimeZone: params.shopTimeZone || "UTC",
      discount: {
        discountClasses: fn.discountClasses,
        configuration: fn.configuration,
      },
      now,
    };

    const built = buildFunctionInput(fn.inputQuery, inputCtx);
    if (!built.ok) {
      runs.push({
        orgId,
        functionId: fn.id,
        target: fn.target,
        status: "failure",
        errorCode: "INPUT_QUERY_ERROR",
        errorMessage: stripNullBytes(built.message),
        fuelUsed: 0n,
        fuelLimit: BigInt(limits.instructionLimit),
        memoryBytes: 0n,
        durationMs: 0,
        inputJson: null,
        outputJson: null,
        logs: "",
        cartId: cart.id,
      });
      continue;
    }

    let exec;
    try {
      exec = await executeFunction(fn.wasmBytes, built.json, {
        exportName: fn.exportName,
        lineCount: entries.length,
        shopId: orgId,
      });
    } catch (error) {
      runs.push({
        orgId,
        functionId: fn.id,
        target: fn.target,
        status: "failure",
        errorCode: "RUNTIME_TRAP",
        errorMessage: stripNullBytes(error instanceof Error ? error.message : String(error)),
        fuelUsed: 0n,
        fuelLimit: BigInt(limits.instructionLimit),
        memoryBytes: 0n,
        durationMs: 0,
        inputJson: built.data,
        outputJson: null,
        logs: "",
        cartId: cart.id,
      });
      continue;
    }

    const fuelUsed = BigInt(Math.max(0, Math.trunc(exec.instructions)));
    const fuelLimit = BigInt(Math.max(1, Math.trunc(exec.fuelLimit)));
    const memoryBytes = BigInt(Math.max(0, Math.trunc(exec.memoryBytes)));
    const durationMs = Math.max(0, Math.trunc(exec.durationMs));
    const logs = stripNullBytes(exec.stderr);

    if (exec.status !== "success") {
      runs.push({
        orgId,
        functionId: fn.id,
        target: fn.target,
        status: "failure",
        errorCode: exec.errorCode,
        errorMessage: stripNullBytes(exec.message),
        fuelUsed,
        fuelLimit,
        memoryBytes,
        durationMs,
        inputJson: built.data,
        outputJson: null,
        logs,
        cartId: cart.id,
      });
      continue;
    }

    const validated = validateDiscountFunctionOutput(exec.output, fn.discountClasses);
    if (!validated.ok) {
      runs.push({
        orgId,
        functionId: fn.id,
        target: fn.target,
        status: "failure",
        errorCode: validated.errorCode,
        errorMessage: stripNullBytes(validated.message),
        fuelUsed,
        fuelLimit,
        memoryBytes,
        durationMs,
        inputJson: built.data,
        outputJson: safeParseJson(exec.output),
        logs,
        cartId: cart.id,
      });
      continue;
    }

    runs.push({
      orgId,
      functionId: fn.id,
      target: fn.target,
      status: "success",
      errorCode: null,
      errorMessage: null,
      fuelUsed,
      fuelLimit,
      memoryBytes,
      durationMs,
      inputJson: built.data,
      outputJson: validated.raw,
      logs,
      cartId: cart.id,
    });
    executedOutputs.push({ fn, output: validated.result });
  }

  if (executedOutputs.length === 0) {
    return { pricing: basePricing, runs: withBuyer(runs) };
  }

  const mergeLines: MergeLine[] = priceLines.map((line, i) => ({
    ...line,
    gid: inputLines[i].id,
  }));

  const pricing = priceCartWithFunctions(
    mergeLines,
    discounts,
    cart.currency,
    { ...priceContext, now },
    executedOutputs,
  );

  return { pricing, runs: withBuyer(runs) };
}

/** Batch-inserts function run logs outside any read-only or rolled-back transaction. */
export async function recordFunctionRuns(
  db: Db,
  runs: readonly PendingFunctionRun[],
): Promise<void> {
  if (runs.length === 0) return;
  try {
    // Input, output and logs can hold anything the query selected, so they are never kept for a buyer who has been erased.
    const erased = new Map<string, boolean>();
    const isErased = async (run: PendingFunctionRun) => {
      const key = `${run.orgId}|${run.buyerCustomerId ?? ""}|${run.buyerEmail ?? ""}`;
      const known = erased.get(key);
      if (known !== undefined) return known;
      let gone = false;
      if (run.buyerCustomerId) {
        const [c] = await db.select({ redactedAt: customers.redactedAt }).from(customers)
          .where(and(eq(customers.orgId, run.orgId), eq(customers.id, run.buyerCustomerId)));
        gone = Boolean(c?.redactedAt);
      }
      if (!gone && run.buyerEmail) {
        const [r] = await db.select({ h: redactedEmails.emailSha256 }).from(redactedEmails)
          .where(and(eq(redactedEmails.orgId, run.orgId), eq(redactedEmails.emailSha256, emailHash(run.buyerEmail))));
        gone = Boolean(r);
      }
      erased.set(key, gone);
      return gone;
    };
    const gone: boolean[] = [];
    for (const run of runs) gone.push(await isErased(run));
    await db.insert(functionRuns).values(
      runs.map((run, i) => gone[i] ? { ...run, errorMessage: null, inputJson: null, outputJson: null, logs: "" } : run).map((run) => ({
        id: randomUUIDv7(),
        orgId: run.orgId,
        functionId: run.functionId,
        target: run.target,
        status: run.status,
        errorCode: run.errorCode,
        errorMessage: run.errorMessage,
        fuelUsed: run.fuelUsed,
        fuelLimit: run.fuelLimit,
        memoryBytes: run.memoryBytes,
        durationMs: run.durationMs,
        inputJson: run.inputJson,
        outputJson: run.outputJson,
        logs: run.logs,
        cartId: run.cartId,
      })),
    );
    // Shopify keeps runs for 30 days. Each write drops up to 500 expired runs of each function it wrote, along cm__function_runs_fn_ix.
    const cutoff = new Date(Date.now() - FUNCTION_RUN_RETENTION_MS);
    for (const key of new Set(runs.map((run) => `${run.orgId}|${run.functionId}`))) {
      const [orgId, functionId] = key.split("|");
      await db.execute(sql`delete from base.cm__function_runs where (org_id, id) in (
        select org_id, id from base.cm__function_runs where org_id = ${orgId} and function_id = ${functionId} and created_at < ${cutoff} limit 500)`);
    }
  } catch (error) {
    logger.warn("functions.run_log_failed", { count: runs.length, error });
  }
}
