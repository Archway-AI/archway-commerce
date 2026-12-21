// The label fee ledger (db/0870 cm__shipping_label_ledger): one `purchase` entry when a label is bought and one `void_refund` entry, its amounts
// negated, when it is voided. Both are written in the transaction that moves the label (src/fulfillment/labels.ts), so the ledger and the labels agree.
//   byok                   the shop's own provider account: no account and no fee.
//   merchant_wallet        Archway Shipping, where the provider charges the merchant's own wallet: nothing is billed on top.
//   platform_consolidated  Archway Shipping, where the platform is charged and bills the merchant the cost plus the account's markup.
import { and, desc, eq, sql } from "drizzle-orm";
import { withTx } from "../db/client.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { shippingAccounts, shippingLabelLedger, shopSecrets } from "../db/schema.ts";
import type { shippingLabels } from "../db/schema.ts";
import { negateMinor, shareMinorRounded, sumMinor } from "../money/money.ts";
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
