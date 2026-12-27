// Checkout store credit tender: holds spendable store credit under the customer row lock when a verified signed-in
// buyer starts checkout, commits debit rows into cm__store_credit_entries and a payment transaction when the order
// settles, and releases the hold if checkout expires, fails, or is superseded.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Queryable, Tx } from "../db/client.ts";
import { customers, paymentTransactions, storeCreditEntries, storeCreditHolds } from "../db/schema.ts";
import { gid, money } from "../format.ts";
import { negateMinor, positiveMinor, subtractMinor, sumMinor } from "../money/money.ts";
import { queueCustomerEvent } from "./events.ts";
import { allocate, lotsOf } from "./store-credit.ts";
import type { Lot } from "./store-credit.ts";

/** Total pending checkout holds per credit lot for a customer and currency. */
export async function pendingStoreCreditByLot(
  db: Queryable,
  orgId: string,
  customerId: string,
  currency: string,
): Promise<Map<string, bigint>> {
  const holds = await db
    .select({ allocations: storeCreditHolds.allocations })
    .from(storeCreditHolds)
    .where(and(
      eq(storeCreditHolds.orgId, orgId),
      eq(storeCreditHolds.customerId, customerId),
      eq(storeCreditHolds.currency, currency),
      eq(storeCreditHolds.status, "pending"),
    ));
  const held = new Map<string, bigint>();
  for (const hold of holds) {
    for (const part of hold.allocations ?? []) {
      const amount = BigInt(part.amountMinor);
      if (amount > 0n) held.set(part.creditId, sumMinor([held.get(part.creditId) ?? 0n, amount]));
    }
  }
  return held;
}

/** Spendable store credit lots after subtracting active pending checkout holds. */
export async function availableStoreCreditLots(
  db: Queryable,
  orgId: string,
  customerId: string,
  currency: string,
  now = new Date(),
): Promise<{ lots: Lot[]; balanceMinor: bigint; heldMinor: bigint }> {
  const entries = await db
    .select()
    .from(storeCreditEntries)
    .where(and(
      eq(storeCreditEntries.orgId, orgId),
      eq(storeCreditEntries.customerId, customerId),
      eq(storeCreditEntries.currency, currency),
    ))
    .orderBy(asc(storeCreditEntries.createdAt), asc(storeCreditEntries.id));
  const { lots } = lotsOf(entries, now);
  const heldByLot = await pendingStoreCreditByLot(db, orgId, customerId, currency);
  let balanceMinor = 0n;
  let heldMinor = 0n;
  const adjusted = lots.map((lot) => {
    const held = heldByLot.get(lot.id) ?? 0n;
    const remainingMinor = positiveMinor(subtractMinor(lot.remainingMinor, held));
    if (!lot.expired) {
      balanceMinor = sumMinor([balanceMinor, remainingMinor]);
      heldMinor = sumMinor([heldMinor, held < lot.remainingMinor ? held : lot.remainingMinor]);
    }
    return { ...lot, remainingMinor };
  });
  return { lots: adjusted, balanceMinor, heldMinor };
}

/** Spendable balance for a verified, non-redacted customer in one currency. Returns 0n if redacted or missing. */
export async function availableStoreCreditMinor(
  db: Queryable,
  orgId: string,
  customerId: string,
  currency: string,
  now = new Date(),
): Promise<bigint> {
  const [customer] = await db
    .select({ id: customers.id })
    .from(customers)
    .where(and(eq(customers.orgId, orgId), eq(customers.id, customerId), isNull(customers.redactedAt)))
    .limit(1);
  if (!customer) return 0n;
  return (await availableStoreCreditLots(db, orgId, customerId, currency, now)).balanceMinor;
}

/**
 * Reserves `amountMinor` of non-expired store credit for `checkoutId` under the customer row lock.
 * Frozen lot allocations preserve the hold even if a credit expires before payment settles.
 */
export async function holdStoreCreditTender(
  tx: Tx,
  orgId: string,
  checkoutId: string,
  customerId: string,
  currency: string,
  amountMinor: bigint,
  now = new Date(),
): Promise<boolean> {
  if (amountMinor <= 0n) return true;
  const [customer] = await tx
    .select({ id: customers.id, redactedAt: customers.redactedAt })
    .from(customers)
    .where(and(eq(customers.orgId, orgId), eq(customers.id, customerId)))
    .for("update");
  if (!customer || customer.redactedAt) return false;

  const available = await availableStoreCreditLots(tx, orgId, customerId, currency, now);
  if (available.balanceMinor < amountMinor) return false;
  const parts = allocate(available.lots, amountMinor);
  if (sumMinor(parts.map((p) => p.amountMinor)) !== amountMinor) return false;

  await tx.insert(storeCreditHolds).values({
    orgId,
    id: randomUUIDv7(),
    checkoutId,
    customerId,
    currency,
    amountMinor,
    status: "pending",
    allocations: parts.map((p) => ({ creditId: p.creditId, amountMinor: p.amountMinor.toString() })),
    createdAt: now,
  });
  return true;
}

/**
 * Closes a checkout's pending store credit hold.
 * With `orderId`, commits debit rows to cm__store_credit_entries and records a succeeded store_credit sale.
 * Without `orderId`, releases the hold so the balance becomes spendable again.
 */
export async function finishStoreCreditTender(
  tx: Tx,
  orgId: string,
  checkoutId: string,
  orderId?: string,
  now = new Date(),
): Promise<bigint> {
  const [initial] = await tx
    .select({ id: storeCreditHolds.id, customerId: storeCreditHolds.customerId, status: storeCreditHolds.status })
    .from(storeCreditHolds)
    .where(and(eq(storeCreditHolds.orgId, orgId), eq(storeCreditHolds.checkoutId, checkoutId)))
    .limit(1);
  if (!initial || initial.status !== "pending") return 0n;

  const [customer] = await tx
    .select({ id: customers.id, legacyId: customers.legacyId })
    .from(customers)
    .where(and(eq(customers.orgId, orgId), eq(customers.id, initial.customerId)))
    .for("update");
  const [hold] = await tx
    .select()
    .from(storeCreditHolds)
    .where(and(eq(storeCreditHolds.orgId, orgId), eq(storeCreditHolds.id, initial.id)))
    .for("update");
  if (!hold || hold.status !== "pending") return 0n;

  if (!orderId) {
    await tx
      .update(storeCreditHolds)
      .set({ status: "released", closedAt: now })
      .where(and(eq(storeCreditHolds.orgId, orgId), eq(storeCreditHolds.id, hold.id)));
    return 0n;
  }

  await tx
    .update(storeCreditHolds)
    .set({ status: "committed", orderId, closedAt: now })
    .where(and(eq(storeCreditHolds.orgId, orgId), eq(storeCreditHolds.id, hold.id)));

  const requestId = `checkout:${checkoutId}`;
  const debitRows = (hold.allocations ?? []).map((part) => ({
    orgId,
    id: randomUUIDv7(),
    customerId: hold.customerId,
    currency: hold.currency,
    kind: "debit" as const,
    amountMinor: negateMinor(BigInt(part.amountMinor)),
    expiresAt: null,
    creditId: part.creditId,
    creditKind: "credit" as const,
    requestId,
    createdAt: now,
  }));
  if (debitRows.length) {
    await tx.insert(storeCreditEntries).values(debitRows).onConflictDoNothing();
  }

  await tx.insert(paymentTransactions).values({
    orgId,
    id: randomUUIDv7(),
    orderId,
    kind: "sale",
    status: "succeeded",
    amountMinor: hold.amountMinor,
    currency: hold.currency,
    provider: "store_credit",
    stripeObjectId: hold.id,
    providerEventId: checkoutId,
    createdAt: now,
  });

  if (customer) {
    const remaining = await availableStoreCreditLots(tx, orgId, hold.customerId, hold.currency, now);
    await queueCustomerEvent(tx, orgId, "store_credit/debit", {
      customer_id: Number(customer.legacyId),
      admin_graphql_api_id: gid("Customer", customer.legacyId),
      entry_id: debitRows[0]?.id ?? hold.id,
      currency: hold.currency,
      amount: money(negateMinor(hold.amountMinor), hold.currency).amount,
      balance: money(remaining.balanceMinor, hold.currency).amount,
      expires_at: null,
      checkout_id: checkoutId,
      order_id: orderId,
    });
  }

  return hold.amountMinor;
}

function pendingCheckoutCredit(db: Queryable, orgId: string, checkoutId: string) {
  return db
    .select({ amountMinor: storeCreditHolds.amountMinor })
    .from(storeCreditHolds)
    .where(and(
      eq(storeCreditHolds.orgId, orgId),
      eq(storeCreditHolds.checkoutId, checkoutId),
      eq(storeCreditHolds.status, "pending"),
    ));
}

export async function heldStoreCreditTender(tx: Tx, orgId: string, checkoutId: string): Promise<bigint> {
  const [hold] = await pendingCheckoutCredit(tx, orgId, checkoutId).for("update");
  return hold?.amountMinor ?? 0n;
}

export async function readHeldStoreCreditTender(db: Queryable, orgId: string, checkoutId: string): Promise<bigint> {
  const [hold] = await pendingCheckoutCredit(db, orgId, checkoutId);
  return hold?.amountMinor ?? 0n;
}

/** Releases all pending store credit holds belonging to a customer being erased. */
export async function releaseCustomerStoreCreditHolds(tx: Tx, orgId: string, customerId: string, now = new Date()): Promise<void> {
  await tx
    .update(storeCreditHolds)
    .set({ status: "released", closedAt: now })
    .where(and(
      eq(storeCreditHolds.orgId, orgId),
      eq(storeCreditHolds.customerId, customerId),
      eq(storeCreditHolds.status, "pending"),
    ));
}
