// Store credit, as a ledger. A customer's credit is the sum of signed rows in cm__store_credit_entries; no balance is stored or updated.
//   credit  a positive row, with an optional expiry
//   debit   one negative row for each credit it takes from (credit_id names that credit); it takes from the oldest credit that has not expired
// What is left of a credit is its amount plus the debit rows that name it, and the balance is what is left of the credits that have not expired now.
// Nothing depends on the order or the clock time of the rows, so a merge can move rows to another customer. A debit is allowed inside a transaction
// that holds the customer row lock, so two debits cannot both spend the same credit.
//
// Credit and debit move money, so they are governed money actions (a person approves large amounts). Checkout does NOT use store credit: see
// docs/customers-admin.md for what redeeming it at checkout needs.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { customers, shops, storeCreditEntries, storeCreditHolds } from "../db/schema.ts";
import { sumMinor } from "../money/money.ts";
import { availableStoreCreditLots } from "./store-credit-tender.ts";
import { UserError } from "../admin/input.ts";
import { gid, money } from "../format.ts";
import { parseAmount } from "../giftcards/store.ts";
import { STALE_CURRENCY } from "../governance/failure.ts";
import { queueCustomerEvent } from "./events.ts";

type Entry = typeof storeCreditEntries.$inferSelect;
export type Lot = { id: string; amountMinor: bigint; remainingMinor: bigint; expiresAt: Date | null; createdAt: Date; expired: boolean };

/** The credits of one currency with what is left of each: its amount plus the debit rows that name it. Pure; the order of the rows does not matter. */
export function lotsOf(entries: Pick<Entry, "id" | "kind" | "amountMinor" | "expiresAt" | "createdAt" | "creditId">[], now: Date): { lots: Lot[]; balanceMinor: bigint } {
  const lots = new Map<string, Lot>();
  for (const e of entries) if (e.kind === "credit") lots.set(e.id, { id: e.id, amountMinor: e.amountMinor, remainingMinor: e.amountMinor, expiresAt: e.expiresAt, createdAt: e.createdAt, expired: false });
  for (const e of entries) if (e.kind === "debit" && e.creditId) { const lot = lots.get(e.creditId); if (lot) lot.remainingMinor += e.amountMinor; }
  const ordered = [...lots.values()].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  let balanceMinor = 0n;
  for (const lot of ordered) {
    lot.expired = lot.expiresAt !== null && lot.expiresAt <= now;
    if (!lot.expired) balanceMinor += lot.remainingMinor;
  }
  return { lots: ordered, balanceMinor };
}

/** Which credits a debit of `amount` takes from, oldest first, skipping the expired and the used up. Pure. */
export function allocate(lots: Lot[], amount: bigint): { creditId: string; amountMinor: bigint }[] {
  const out: { creditId: string; amountMinor: bigint }[] = [];
  let need = amount;
  for (const lot of lots) {
    if (need === 0n) break;
    if (lot.expired || lot.remainingMinor <= 0n) continue;
    const take = lot.remainingMinor < need ? lot.remainingMinor : need;
    out.push({ creditId: lot.id, amountMinor: take });
    need -= take;
  }
  return out;
}

const MAX_BALANCE_MINOR = 100_000_000_000n;

/** `{ creditAmount|debitAmount: { amount: "12.50", currencyCode? }, expiresAt? }`: the shape of Shopify's StoreCreditAccountCreditInput and DebitInput. */
export function creditInput(body: unknown, key: "creditAmount" | "debitAmount", defaultCurrency: string | undefined, now = new Date()) {
  const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const raw = b[key];
  if (typeof raw !== "object" || raw === null) throw new UserError(400, `${key} is required`, { field: [key], code: "NEGATIVE_OR_ZERO_AMOUNT" });
  const a = raw as Record<string, unknown>;
  if (a.currencyCode !== undefined && (typeof a.currencyCode !== "string" || !/^[a-z]{3}$/i.test(a.currencyCode)))
    throw new UserError(400, "currencyCode must be a three-letter currency code", { field: [key, "currencyCode"], code: "MISMATCHING_CURRENCY" });
  const currency = typeof a.currencyCode === "string" ? a.currencyCode.toUpperCase() : defaultCurrency;
  if (currency === undefined) {
    throw new UserError(409, STALE_CURRENCY.error, { field: [key, "currencyCode"], code: STALE_CURRENCY.code });
  }
  let amountMinor: number;
  try { amountMinor = parseAmount(a.amount, currency, `${key}.amount`); } catch (error) {
    throw new UserError(400, (error as Error).message, { field: [key, "amount"], code: "NEGATIVE_OR_ZERO_AMOUNT" });
  }
  let expiresAt: Date | null = null;
  if (key === "creditAmount" && b.expiresAt !== undefined && b.expiresAt !== null) {
    expiresAt = typeof b.expiresAt === "string" ? new Date(b.expiresAt) : new Date(Number.NaN);
    if (Number.isNaN(expiresAt.getTime())) throw new UserError(400, "expiresAt must be an ISO 8601 date and time", { field: ["expiresAt"], code: "EXPIRES_AT_IN_PAST" });
    if (expiresAt <= now) throw new UserError(400, "expiresAt must be in the future", { field: ["expiresAt"], code: "EXPIRES_AT_IN_PAST" });
  }
  return { currency, amountMinor, expiresAt };
}

async function shopCurrency(db: Db | Tx, orgId: string, forAdjustment = false): Promise<string> {
  const query = db.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
  const [shop] = await (forAdjustment ? query.for("share") : query);
  if (!shop) throw new UserError(404, "Shop not found");
  return shop.currency;
}

const entriesOf = (db: Db | Tx, orgId: string, customerId: string, currency: string) =>
  db.select().from(storeCreditEntries).where(and(eq(storeCreditEntries.orgId, orgId), eq(storeCreditEntries.customerId, customerId), eq(storeCreditEntries.currency, currency)))
    .orderBy(asc(storeCreditEntries.createdAt), asc(storeCreditEntries.id));

export async function accountInput(db: Db | Tx, orgId: string, customerId: string, kind: "credit" | "debit", body: unknown, execution?: { plannedCurrency?: string }) {
  const current = await shopCurrency(db, orgId, true);
  const key = kind === "credit" ? "creditAmount" : "debitAmount";
  const plannedCurrency = execution?.plannedCurrency;
  let defaultCurrency: string | undefined = plannedCurrency ?? current;
  // A request recorded before the currency was stored with it cannot say which currency it meant: the shop's may have changed
  // since (through Settings, an import or a reseed, not all of which leave a record). Unless its body names one, it ends
  // with STALE_CURRENCY and the requester submits it again.
  if (execution && plannedCurrency === undefined) defaultCurrency = undefined;
  const input = creditInput(body, key, defaultCurrency);
  if (plannedCurrency !== undefined && input.currency !== plannedCurrency) {
    throw new UserError(400, `The adjustment was confirmed in ${plannedCurrency}`, { field: [key, "currencyCode"], code: "MISMATCHING_CURRENCY" });
  }
  if (input.currency !== current) {
    const [entry] = await entriesOf(db, orgId, customerId, input.currency).limit(1);
    if (!entry) throw new UserError(400, `The customer has no store credit account in ${input.currency}`, { field: [key, "currencyCode"], code: "MISMATCHING_CURRENCY" });
  }
  return input;
}

/** A credit (one row) or a debit (one row per credit it takes from), written under the customer's row lock. `requestId` ties the rows to their governance request, so a replay finds them. */
export async function postEntryIn(tx: Tx, orgId: string, customerId: string, kind: "credit" | "debit", body: unknown, requestId: string, plannedCurrency?: string) {
  const now = new Date();
  // A retry finds the rows its request wrote, even when the customer was merged away or redacted since; it answers with the balance now.
  const seenRows = () => tx.select().from(storeCreditEntries).where(and(eq(storeCreditEntries.orgId, orgId), eq(storeCreditEntries.requestId, requestId))).orderBy(asc(storeCreditEntries.createdAt), asc(storeCreditEntries.id));
  const seen = await seenRows();
  const balanceOf = async (owner: string, currency: string) => (await availableStoreCreditLots(tx, orgId, owner, currency, now)).balanceMinor;
  const view = async (rows: Entry[]) => ({ entry: groupEntries(rows)[0], balance: money(await balanceOf(rows[0].customerId, rows[0].currency), rows[0].currency) });
  if (seen.length) return view(seen);
  const [customer] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId))).for("update");
  // A run of the same request that held the lock first has written its rows by now.
  const late = await seenRows();
  if (late.length) return view(late);
  if (!customer || customer.redactedAt) throw new UserError(404, "Customer not found", { field: ["customerId"], code: "ACCOUNT_NOT_FOUND" });
  const input = await accountInput(tx, orgId, customerId, kind, body, { plannedCurrency });
  const before = await availableStoreCreditLots(tx, orgId, customerId, input.currency, now);
  const amount = BigInt(input.amountMinor);
  if (kind === "debit" && amount > before.balanceMinor)
    throw new UserError(409, `The customer has ${money(before.balanceMinor, input.currency).amount} ${input.currency} of store credit, less than the debit`, { field: ["debitAmount", "amount"], code: "INSUFFICIENT_FUNDS" });
  if (kind === "credit" && sumMinor([before.balanceMinor, before.heldMinor, amount]) > MAX_BALANCE_MINOR) throw new UserError(409, "The credit would take the balance over the limit", { field: ["creditAmount", "amount"], code: "CREDIT_LIMIT_EXCEEDED" });
  const values = kind === "credit"
    ? [{ orgId, id: randomUUIDv7(), customerId, currency: input.currency, kind, amountMinor: amount, expiresAt: input.expiresAt, creditId: null, requestId, createdAt: now }]
    : allocate(before.lots, amount).map((a) => ({ orgId, id: randomUUIDv7(), customerId, currency: input.currency, kind, amountMinor: -a.amountMinor, expiresAt: null, creditId: a.creditId, creditKind: "credit" as const, requestId, createdAt: now }));
  const rows = await tx.insert(storeCreditEntries).values(values).returning();
  const out = await view(rows);
  await queueCustomerEvent(tx, orgId, kind === "credit" ? "store_credit/credit" : "store_credit/debit", {
    customer_id: Number(customer.legacyId), admin_graphql_api_id: gid("Customer", customer.legacyId), entry_id: rows[0].id, currency: input.currency,
    amount: out.entry.amount.amount, balance: out.balance.amount, expires_at: input.expiresAt?.toISOString() ?? null,
  });
  return out;
}

/** The rows of one request as one entry for display: a debit that took from several credits is one line. */
export function groupEntries(rows: Entry[]) {
  const byRequest = new Map<string, Entry[]>();
  for (const r of rows) byRequest.set(r.requestId, [...(byRequest.get(r.requestId) ?? []), r]);
  return [...byRequest.values()].map((group) => ({
    id: group[0].id, kind: group[0].kind, amount: money(group.reduce((sum, r) => sum + r.amountMinor, 0n), group[0].currency),
    expiresAt: group[0].expiresAt?.toISOString() ?? null, createdAt: group[0].createdAt.toISOString(), requestId: group[0].requestId,
  }));
}

/** The customer's accounts (one per currency that has rows): balance, what is left of each credit, and the last rows. */
export async function storeCreditOf(db: Db, orgId: string, customerId: string, now = new Date(), recent = 50) {
  const [c] = await db.select({ id: customers.id }).from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId)));
  if (!c) throw new UserError(404, "Customer not found", { field: ["customerId"], code: "ACCOUNT_NOT_FOUND" });
  const shop = await shopCurrency(db, orgId);
  const currencies = await db.selectDistinct({ currency: storeCreditEntries.currency }).from(storeCreditEntries)
    .where(and(eq(storeCreditEntries.orgId, orgId), eq(storeCreditEntries.customerId, customerId))).orderBy(asc(storeCreditEntries.currency));
  const wanted = new Set([shop, ...currencies.map((r) => r.currency)]);
  const accounts = [];
  for (const currency of wanted) {
    const entries = await entriesOf(db, orgId, customerId, currency);
    const { lots, balanceMinor, heldMinor } = await availableStoreCreditLots(db, orgId, customerId, currency, now);
    accounts.push({
      currencyCode: currency, balance: money(balanceMinor, currency),
      ...(heldMinor > 0n ? { held: money(heldMinor, currency) } : {}),
      credits: lots.map((l) => ({ id: l.id, amount: money(l.amountMinor, currency), remaining: money(l.expired ? 0n : l.remainingMinor, currency), expiresAt: l.expiresAt?.toISOString() ?? null, expired: l.expired, createdAt: l.createdAt.toISOString() })),
      entries: groupEntries(entries).slice(-recent).reverse(),
    });
  }
  return { accounts };
}

/** A merge: the merged-away customer's rows become the kept customer's. The amounts and times stay as they were, so the balance is the sum of both. */
export async function moveCreditIn(tx: Tx, orgId: string, from: string, to: string, _now: Date): Promise<number> {
  const rows = await tx.update(storeCreditEntries).set({ customerId: to }).where(and(eq(storeCreditEntries.orgId, orgId), eq(storeCreditEntries.customerId, from))).returning({ id: storeCreditEntries.id });
  await tx.update(storeCreditHolds).set({ customerId: to }).where(and(eq(storeCreditHolds.orgId, orgId), eq(storeCreditHolds.customerId, from)));
  return rows.length;
}

export const creditRows = (db: Db | Tx, orgId: string, customerId: string) => db.select().from(storeCreditEntries).where(and(eq(storeCreditEntries.orgId, orgId), eq(storeCreditEntries.customerId, customerId))).orderBy(asc(storeCreditEntries.createdAt), asc(storeCreditEntries.id));
