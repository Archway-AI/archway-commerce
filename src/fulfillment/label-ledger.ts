// The label fee ledger (db/0870 cm__shipping_label_ledger): one `purchase` entry when a label is bought and one `void_refund` entry, its amounts
// negated, when it is voided. Both are written in the transaction that moves the label (src/fulfillment/labels.ts), so the ledger and the labels agree.
//   byok                   the shop's own provider account: no account and no fee.
//   merchant_wallet        Archway Shipping, where the provider charges the merchant's own wallet: nothing is billed on top.
//   platform_consolidated  Archway Shipping, where the platform is charged and bills the merchant the cost plus the account's markup.
// A carrier that reweighs or re-rates a parcel after the label was bought adds a `carrier_adjustment` entry (db/0896): the postage owed or credited,
// positive or negative, with the carrier's reference, its reason and the weights. One per label and reference, however often the carrier tells us.
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { withTx } from "../db/client.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { shippingAccounts, shippingLabelLedger, shippingLabels, shopSecrets } from "../db/schema.ts";
import { fromMinor, negateMinor, shareMinorRounded, sumMinor, toMinor } from "../money/money.ts";
import { CurrencyError } from "../money/currencies.ts";
import { UserError } from "../admin/input.ts";
import { obj, optStr, queueEvent, str } from "../orders/common.ts";
import { openSecret, UnreadableSecret } from "../shop/secrets.ts";
import { MANAGED_KEY_FIELD, shopDeksFor } from "../shop/shop-keys.ts";

export const MANAGED = "archway_shipping";
export type ShippingAccount = typeof shippingAccounts.$inferSelect;
type LabelRow = typeof shippingLabels.$inferSelect;

/** The sealed secret that holds one account's key for one mode. It outlives the account's connection, so its labels can still be voided. */
export const managedKeyName = (account: Pick<ShippingAccount, "externalAccountId" | "mode">) => `${MANAGED_KEY_FIELD}:${account.externalAccountId}:${account.mode}`;

/** The shop's managed account: the open one, else the last one disconnected. */
export async function managedAccount(db: Queryable, orgId: string): Promise<ShippingAccount | null> {
  const [row] = await db.select().from(shippingAccounts).where(eq(shippingAccounts.orgId, orgId))
    .orderBy(sql`(${shippingAccounts.status} <> 'disconnected') desc`, desc(shippingAccounts.updatedAt), desc(shippingAccounts.id)).limit(1);
  return row ?? null;
}

/** An account's sealed key, or null when it was never sealed or no longer opens. */
export async function managedKey(db: Queryable, orgId: string, account: Pick<ShippingAccount, "externalAccountId" | "mode">): Promise<string | null> {
  const [row] = await db.select().from(shopSecrets).where(and(eq(shopSecrets.orgId, orgId), eq(shopSecrets.name, managedKeyName(account))));
  if (!row) return null;
  try {
    return openSecret(orgId, row, await shopDeksFor(db, orgId, [row]));
  } catch (error) {
    if (error instanceof UnreadableSecret) return null;
    throw error;
  }
}

/** The key of the managed account a label was bought through, by its purchase entry. Null when the label has none. */
export function managedKeyOfLabel(db: Db, orgId: string, labelId: string): Promise<string | null> {
  return withTx(db, async (tx) => {
    const [bought] = await tx.select({ account: shippingAccounts }).from(shippingLabelLedger)
      .innerJoin(shippingAccounts, and(eq(shippingAccounts.orgId, shippingLabelLedger.orgId), eq(shippingAccounts.id, shippingLabelLedger.shippingAccountId)))
      .where(and(eq(shippingLabelLedger.orgId, orgId), eq(shippingLabelLedger.shippingLabelId, labelId), eq(shippingLabelLedger.entryType, "purchase")));
    return bought ? managedKey(tx, orgId, bought.account) : null;
  }, { orgId });
}

/** The platform's fee on a label: the account's markup, rounded half up, when the platform pays for the postage. */
export const platformFee = (carrierCostMinor: bigint, account: Pick<ShippingAccount, "billingMode" | "markupBps">): bigint =>
  account.billingMode === "platform_consolidated" && account.markupBps > 0 ? shareMinorRounded(carrierCostMinor, BigInt(account.markupBps), 10_000n) : 0n;

/** Records what a label cost. `account` is null for a label bought with the shop's own key. Asking again for the same label adds nothing. */
export async function recordPurchase(tx: Tx, label: LabelRow, account: ShippingAccount | null): Promise<void> {
  if (label.costMinor === null || label.currency === null) return;
  const platformFeeMinor = account ? platformFee(label.costMinor, account) : 0n;
  await tx.insert(shippingLabelLedger).values({
    orgId: label.orgId, shippingLabelId: label.id, shippingAccountId: account?.id ?? null, entryType: "purchase", currency: label.currency,
    carrierCostMinor: label.costMinor, platformFeeMinor, billedMinor: sumMinor([label.costMinor, platformFeeMinor]),
    billingMode: account?.billingMode ?? "byok", providerReference: label.providerLabelId,
  }).onConflictDoNothing();
}

/** Gives back exactly what the label's purchase entry recorded. A label with no purchase entry (bought before db/0870) gets none. */
export async function recordVoid(tx: Tx, label: LabelRow, providerReference: string | null = label.providerLabelId): Promise<void> {
  const [bought] = await tx.select().from(shippingLabelLedger).where(and(eq(shippingLabelLedger.orgId, label.orgId),
    eq(shippingLabelLedger.shippingLabelId, label.id), eq(shippingLabelLedger.entryType, "purchase")));
  if (!bought) return;
  const { id: _id, createdAt: _createdAt, ...entry } = bought;
  await tx.insert(shippingLabelLedger).values({
    ...entry, entryType: "void_refund", carrierCostMinor: negateMinor(bought.carrierCostMinor), platformFeeMinor: negateMinor(bought.platformFeeMinor),
    billedMinor: negateMinor(bought.billedMinor), providerReference,
  }).onConflictDoNothing();
}

export type LedgerEntry = typeof shippingLabelLedger.$inferSelect;
export type AdjustmentInput = {
  /** The postage the carrier now asks for (positive) or gives back (negative), in the label's currency. Never zero. */
  amountMinor: bigint;
  currency?: string | null;
  /** The carrier's id for the adjustment, or the governed request's: the label records it once. */
  providerReference: string;
  reason?: string | null;
  declaredWeightGrams?: number | null;
  actualWeightGrams?: number | null;
};

export const ledgerEntryView = (e: LedgerEntry) => ({
  id: e.id, shippingLabelId: e.shippingLabelId, entryType: e.entryType, currency: e.currency, carrierCostMinor: String(e.carrierCostMinor),
  platformFeeMinor: String(e.platformFeeMinor), billedMinor: String(e.billedMinor), billingMode: e.billingMode, providerReference: e.providerReference,
  adjustmentReason: e.adjustmentReason, declaredWeightGrams: e.declaredWeightGrams, actualWeightGrams: e.actualWeightGrams, createdAt: e.createdAt.toISOString(),
});

/**
 * Records a carrier's adjustment of a label's postage as one ledger entry: the amount (a surcharge, or a credit when negative), the platform's markup on it
 * when the platform pays for the postage (platform_consolidated, at the account's terms now, with the amount's sign), and what the merchant is billed.
 * Asking again with the same reference adds nothing and answers with the entry it has (`created: false`). A new entry queues `shipping_labels/carrier_adjustment`.
 */
export async function recordCarrierAdjustment(tx: Tx, label: LabelRow, input: AdjustmentInput): Promise<{ entry: LedgerEntry; created: boolean }> {
  if (input.amountMinor === 0n) throw new UserError(400, "an adjustment of nothing is not an adjustment", { field: "amount", code: "INVALID" });
  const currency = label.currency ?? input.currency ?? null;
  if (!currency) throw new UserError(422, "the label has no currency to adjust in", { field: "currency", code: "INVALID" });
  if (input.currency && label.currency && input.currency !== label.currency) {
    throw new UserError(422, `the label was bought in ${label.currency}, not ${input.currency}`, { field: "currency", code: "INVALID" });
  }
  const [bought] = await tx.select().from(shippingLabelLedger).where(and(eq(shippingLabelLedger.orgId, label.orgId),
    eq(shippingLabelLedger.shippingLabelId, label.id), eq(shippingLabelLedger.entryType, "purchase")));
  const [account] = bought?.shippingAccountId
    ? await tx.select().from(shippingAccounts).where(and(eq(shippingAccounts.orgId, label.orgId), eq(shippingAccounts.id, bought.shippingAccountId)))
    : [];
  const credit = input.amountMinor < 0n;
  const fee = account ? platformFee(credit ? negateMinor(input.amountMinor) : input.amountMinor, account) : 0n;
  const platformFeeMinor = credit ? negateMinor(fee) : fee;
  const [inserted] = await tx.insert(shippingLabelLedger).values({
    orgId: label.orgId, shippingLabelId: label.id, shippingAccountId: account?.id ?? null, entryType: "carrier_adjustment", currency,
    carrierCostMinor: input.amountMinor, platformFeeMinor, billedMinor: sumMinor([input.amountMinor, platformFeeMinor]),
    billingMode: account?.billingMode ?? "byok", providerReference: input.providerReference, adjustmentReason: input.reason ?? null,
    declaredWeightGrams: input.declaredWeightGrams ?? null, actualWeightGrams: input.actualWeightGrams ?? null,
  }).onConflictDoNothing().returning();
  if (!inserted) {
    const [existing] = await tx.select().from(shippingLabelLedger).where(and(eq(shippingLabelLedger.orgId, label.orgId), eq(shippingLabelLedger.shippingLabelId, label.id),
      eq(shippingLabelLedger.entryType, "carrier_adjustment"), eq(shippingLabelLedger.providerReference, input.providerReference)));
    return { entry: existing, created: false };
  }
  await queueEvent(tx, label.orgId, "shipping_labels/carrier_adjustment", {
    id: inserted.id, label_id: label.id, order_id: label.orderId, fulfillment_id: label.fulfillmentId, currency,
    carrier_cost: fromMinor(inserted.carrierCostMinor, currency), platform_fee: fromMinor(inserted.platformFeeMinor, currency), billed: fromMinor(inserted.billedMinor, currency),
    billing_mode: inserted.billingMode, provider_reference: inserted.providerReference, reason: inserted.adjustmentReason,
    declared_weight_grams: inserted.declaredWeightGrams, actual_weight_grams: inserted.actualWeightGrams,
  });
  return { entry: inserted, created: true };
}

/** A label's carrier adjustments, oldest first. */
export async function listLabelAdjustments(db: Queryable, orgId: string, labelIds: readonly string[]): Promise<Map<string, ReturnType<typeof ledgerEntryView>[]>> {
  const out = new Map<string, ReturnType<typeof ledgerEntryView>[]>();
  if (!labelIds.length) return out;
  const rows = await db.select().from(shippingLabelLedger).where(and(eq(shippingLabelLedger.orgId, orgId), eq(shippingLabelLedger.entryType, "carrier_adjustment"),
    inArray(shippingLabelLedger.shippingLabelId, [...labelIds])))
    .orderBy(asc(shippingLabelLedger.createdAt), asc(shippingLabelLedger.id));
  for (const row of rows) out.set(row.shippingLabelId, [...(out.get(row.shippingLabelId) ?? []), ledgerEntryView(row)]);
  return out;
}

/** Ledger entries newest first, optionally of one label or one kind. The platform's own bill of a shop's labels: purchases, voids and carrier adjustments. */
export async function readLedger(db: Queryable, orgId: string, filter: { labelId?: string; entryType?: LedgerEntry["entryType"]; limit: number }) {
  const rows = await db.select().from(shippingLabelLedger).where(and(eq(shippingLabelLedger.orgId, orgId),
    filter.labelId ? eq(shippingLabelLedger.shippingLabelId, filter.labelId) : undefined, filter.entryType ? eq(shippingLabelLedger.entryType, filter.entryType) : undefined))
    .orderBy(desc(shippingLabelLedger.createdAt), desc(shippingLabelLedger.id)).limit(Math.min(Math.max(filter.limit, 1), 250));
  return rows.map(ledgerEntryView);
}

/** The body of a manual adjustment: the signed amount as decimal text in the label's currency ("1.25", "-0.40"), why, and the weights if the carrier gave them. */
export function adjustmentBody(raw: unknown): { amount: string; reason: string | null; providerReference: string | null; declaredWeightGrams: number | null; actualWeightGrams: number | null } {
  const input = obj(raw, "body");
  const amount = str(input.amount, "amount", 40).trim();
  if (!/^-?\d+(\.\d+)?$/.test(amount)) throw new UserError(400, "amount must be a signed decimal such as 1.25 or -0.40", { field: "amount", code: "INVALID" });
  const grams = (value: unknown, field: string) => {
    if (value === undefined || value === null) return null;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new UserError(400, `${field} must be a whole number of grams`, { field, code: "INVALID" });
    return value;
  };
  return {
    amount, reason: optStr(input.reason, "reason", 500) ?? null, providerReference: optStr(input.providerReference, "providerReference", 200) ?? null,
    declaredWeightGrams: grams(input.declaredWeightGrams, "declaredWeightGrams"), actualWeightGrams: grams(input.actualWeightGrams, "actualWeightGrams"),
  };
}

/**
 * A person's (or an approved agent's) adjustment of a purchased label, for a carrier charge or credit that came on an invoice rather than a webhook. The label is
 * locked; the entry is keyed by `providerReference` or, when none is given, by the governed request, so the same request records it once.
 */
export async function recordManualAdjustment(tx: Tx, orgId: string, labelId: string, raw: unknown, requestId: string) {
  const body = adjustmentBody(raw);
  const [label] = await tx.select().from(shippingLabels).where(and(eq(shippingLabels.orgId, orgId), eq(shippingLabels.id, labelId))).for("update");
  if (!label) throw new UserError(404, "shipping label not found", { field: "id", code: "NOT_FOUND" });
  if ((label.status !== "purchased" && label.status !== "purchased_unreadable") || !label.currency) {
    throw new UserError(409, `a ${label.status} label has no postage to adjust`, { field: "id", code: "LABEL_NOT_ADJUSTABLE" });
  }
  let amountMinor: bigint;
  try { amountMinor = toMinor(body.amount, label.currency); }
  catch (error) {
    if (error instanceof CurrencyError) throw new UserError(400, error.message, { field: "amount", code: "INVALID" });
    throw error;
  }
  return recordCarrierAdjustment(tx, label, {
    amountMinor, providerReference: body.providerReference ?? `manual:${requestId}`, reason: body.reason,
    declaredWeightGrams: body.declaredWeightGrams, actualWeightGrams: body.actualWeightGrams,
  });
}
