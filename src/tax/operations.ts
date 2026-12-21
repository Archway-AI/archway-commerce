import { createHash } from "node:crypto";
import { and, eq, isNull, ne } from "drizzle-orm";
import { TaxReconciliationError, type StripePort } from "../checkout/stripe.ts";
import type { Queryable } from "../db/client.ts";
import { taxAccounts, taxOperations } from "../db/schema.ts";
import type { Result } from "../payments/port.ts";
import type { TaxProviderId, TaxProviderPort, TaxReceipt } from "./port.ts";
import type { TaxQuote } from "./quote.ts";

export type TaxClient = TaxProviderPort | StripePort;
// Legacy flat Stripe reversals and corrections need the original Stripe methods.
export const settlementTax = (stripe?: StripePort, tax?: TaxProviderPort) =>
  stripe && tax ? {
    ...tax,
    taxFor: (id: TaxProviderId) => id === "stripe_tax" ? stripe : tax.taxFor?.(id),
  } : tax ?? stripe;

/** Resolve after reading the sale. A missing historical engine leaves the work for recovery. */
export function clientForSale(current: TaxClient, provider: TaxProviderId | null) {
  const id = provider ?? "stripe_tax";
  if (!("commitSaleTax" in current)) return id === "stripe_tax" ? current : undefined;
  if (current.id === id && id !== "stripe_tax") return current;
  if (current.taxFor) return current.taxFor(id);
  if (current.id !== id) throw new TaxReconciliationError("Tax provider does not match the sale");
  return current;
}

export type TaxRoute = { taxProvider: TaxProviderId | null; taxAccountId: string | null };
export const taxColumns = ({ taxProvider, taxAccountId }: TaxRoute) => ({ taxProvider, taxAccountId });
export const engineOf = (client: TaxClient) => "commitSaleTax" in client ? client.id : "stripe_tax";

export async function activeTaxRoute(db: Queryable, orgId: string, provider: TaxProviderId, account?: string | null): Promise<TaxRoute> {
  const accounts = await db.select({ id: taxAccounts.id }).from(taxAccounts).where(and(
    eq(taxAccounts.orgId, orgId), eq(taxAccounts.taxProvider, provider), eq(taxAccounts.active, true), isNull(taxAccounts.retiredAt),
    account ? eq(taxAccounts.id, account) : undefined,
  )).limit(2);
  if (!accounts.length && !account && provider === "stripe_tax") return { taxProvider: null, taxAccountId: null };
  if (accounts.length !== 1) throw new Error("No unambiguous active tax account");
  return { taxProvider: provider, taxAccountId: accounts[0].id };
}

const encode = (value: unknown) => JSON.stringify(value, (_, v) => typeof v === "bigint" ? String(v) : v);
export const taxDigest = (value: unknown) => createHash("sha256").update(encode(value)).digest("hex");
export type TaxContext = TaxRoute & { db: Queryable; orgId: string };

function decode<T extends TaxQuote | TaxReceipt>(snapshot: unknown): T {
  return JSON.parse(JSON.stringify(snapshot), (key, value) => {
    if (key === "taxMinor") return BigInt(value);
    if (key === "lineTaxes") return Object.fromEntries(Object.entries(value as Record<string, string>).map(([id, amount]) => [id, BigInt(amount)]));
    return value;
  });
}

/** Only the digest and receipt are durable. Addresses stay out of the operation log.
 * Concurrent workers replay the same provider key. A late failure cannot demote a confirmed receipt. */
export async function taxOperation<T extends TaxQuote | TaxReceipt>(
  context: TaxContext | undefined, client: TaxClient, operation: "quote" | "commit" | "reverse",
  request: { key: string; [field: string]: unknown }, currency: string, send: (recovering: boolean) => Result<T>,
): Promise<T> {
  const { taxProvider, taxAccountId } = context ?? {};
  if (context && (taxProvider ?? "stripe_tax") !== engineOf(client)) throw new TaxReconciliationError("Tax provider does not match the sale");
  if (!context || !taxProvider || !taxAccountId) {
    if (taxProvider || taxAccountId) throw new Error("Incomplete tax route");
    const result = await send(false);
    if (!result.ok) throw new Error(`Tax ${operation} failed (${result.error.code})`);
    return result.value;
  }
  const { db, orgId } = context;
  if ("commitSaleTax" in client && (taxProvider === "avalara" || taxProvider === "anrok")) {
    if (client.orgId !== undefined && client.orgId !== orgId) throw new TaxReconciliationError("Tax account shop mismatch");
    // Retirement permits servicing. An environment change must never redirect old receipts.
    const [account] = await db.select({ live: taxAccounts.live, accountRef: taxAccounts.accountRef }).from(taxAccounts).where(and(
      eq(taxAccounts.orgId, orgId), eq(taxAccounts.id, taxAccountId), eq(taxAccounts.taxProvider, taxProvider),
    ));
    if (!account || account.live !== client.live) throw new TaxReconciliationError("Tax account environment mismatch");
    if (!client.accountRef || account.accountRef !== client.accountRef) throw new TaxReconciliationError("Tax account principal mismatch");
  }
  const operationKey = request.key;
  const requestDigest = taxDigest({ operation, request, currency });
  const where = and(eq(taxOperations.orgId, orgId), eq(taxOperations.taxProvider, taxProvider),
    eq(taxOperations.taxAccountId, taxAccountId), eq(taxOperations.operationKey, operationKey));
  await db.insert(taxOperations).values({ orgId, taxProvider, taxAccountId, operationKey, requestDigest, operation, currency, state: "sent" })
    .onConflictDoNothing();
  const [row] = await db.select().from(taxOperations).where(where);
  if (row.requestDigest !== requestDigest) throw new TaxReconciliationError("Tax operation key reused for a different request");
  if (row.state === "confirmed") return decode<T>(row.receiptSnapshot);
  if (row.state === "refused") throw new Error(`Tax ${operation} refused`);
  const update = (values: Partial<typeof taxOperations.$inferInsert>) => db.update(taxOperations)
    .set({ ...values, updatedAt: new Date() }).where(and(where, ne(taxOperations.state, "confirmed")));
  let result: Awaited<Result<T>>;
  try {
    result = await send(row.state === "unknown");
  } catch (error) {
    await update({ state: "unknown" });
    throw error;
  }
  if (!result.ok) {
    const failure = result.error;
    const retry = failure.kind === "retryable" || (failure.kind === "provider" ? failure.unknown : !failure.final);
    await update({ state: retry ? "unknown" : "refused", lastErrorCode: failure.code });
    if (!retry && failure.code === "conflict") throw new TaxReconciliationError("Tax document conflicts with the sale or refund");
    throw new Error(`Tax ${operation} failed (${failure.code})`);
  }
  const value = result.value;
  const remoteId = "transactionId" in value ? value.transactionId : value.calculationId;
  await update({ state: "confirmed", remoteId, taxMinor: value.taxMinor, receiptSnapshot: JSON.parse(encode(value)), lastErrorCode: null });
  return value;
}
