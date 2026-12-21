// A shop's data encryption keys (db/0850): the keys its secrets are sealed under once it has one. Destroying them (destroyShopDeks) blanks every
// wrapped key of the shop in cm__shop_keys, so a cm__shop_secrets row a DEK sealed no longer opens (crypto-shredding) wherever it is copied to or
// restored from, as long as the restore does not also bring back the pre-destruction cm__shop_keys rows: a logical export, a dump or a table-level
// restore of cm__shop_secrets read against the current cm__shop_keys stays unreadable. A full-cluster point-in-time recovery (or a physical backup)
// taken before the destruction holds the wrapped DEKs too, and with the deployment key still opens those secrets until that backup or PITR
// retention expires. Erasure is complete only once every such backup has aged out.
// Destruction also deletes legacy shop secrets and scrubs live payment method and contract references. Those values use no shop DEK,
// so copies in backups remain recoverable with the deployment key. Required payment IDs become inert row-specific markers.
// Each DEK is wrapped under the deployment key (src/shop/secrets.ts wrapShopDek); the raw key never leaves this process and never reaches a
// response, a log or the ledger. Every write takes the shop's DEK lock, so provisioning, rotation and destruction of one shop's keys run one
// at a time.
import { randomBytes, randomUUIDv7 } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Queryable, Tx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { customerPaymentMethods, subscriptionContracts, shopKeys, shopSecretProposals, shopSecrets, shopSettingsRows } from "../db/schema.ts";
import { logger } from "../ops/log.ts";
import { activeKekId, openSecret, sealShopValue, sealSecret, sealSecretWithDek, isDekKeyId, UnreadableSecret, unwrapShopDek, wrapShopDek } from "./secrets.ts";

export type ShopDek = { keyId: string; key: Buffer };

/** The shop's DEK lock, held to commit. Every holder takes the shop row lock first (cm.shop.keys_destroy, src/shop/admin.ts lockSecretWrite). */
export const lockShopDeks = (tx: Tx, orgId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`cm.shop.dek:${orgId}`}, 0))`);
const usable = (orgId: string) => and(eq(shopKeys.orgId, orgId), isNull(shopKeys.destroyedAt));

async function createShopDek(tx: Tx, orgId: string): Promise<ShopDek & { kekId: string }> {
  const key = randomBytes(32);
  const wrapped = wrapShopDek(orgId, `dek:${randomUUIDv7()}`, key);
  await tx.insert(shopKeys).values({ orgId, ...wrapped, active: true });
  return { keyId: wrapped.keyId, kekId: wrapped.kekId, key };
}

/** The shop's active DEK, or undefined when it has none. A wrapped key that does not open throws UnreadableSecret: nothing is sealed under it. */
export async function activeShopDek(tx: Tx, orgId: string): Promise<ShopDek | undefined> {
  const [row] = await tx.select().from(shopKeys).where(and(usable(orgId), eq(shopKeys.active, true)));
  return row && { keyId: row.keyId, key: unwrapShopDek(orgId, row) };
}

/** The shop's active DEK, made (and wrapped under the deployment's active key) when it has none. */
export async function ensureActiveShopDek(tx: Tx, orgId: string): Promise<ShopDek> {
  await lockShopDeks(tx, orgId);
  const active = await activeShopDek(tx, orgId);
  if (active) return active;
  const { keyId, key } = await createShopDek(tx, orgId);
  return { keyId, key };
}

/**
 * Every DEK of the shop that is not destroyed, by key id, read bound to the shop. A row that does not open is left out (and logged) rather than
 * failing the read: the secrets of the shop's other keys still open, and a secret of that key reads as unreadable (openSecret).
 */
export async function loadShopDeks(db: Queryable, orgId: string): Promise<Map<string, Buffer>> {
  const rows = await withOrg(orgId, () => db.select().from(shopKeys).where(usable(orgId)));
  const deks = new Map<string, Buffer>();
  for (const row of rows) {
    try { deks.set(row.keyId, unwrapShopDek(orgId, row)); } catch (error) {
      if (!(error instanceof UnreadableSecret)) throw error;
      logger.warn("shop.dek_unreadable", { orgId, keyId: row.keyId });
    }
  }
  return deks;
}

/** loadShopDeks only when one of `sealed` names a DEK: a shop whose secrets are all sealed under the deployment key reads nothing more. */
export async function shopDeksFor(db: Queryable, orgId: string, sealed: readonly { keyId: string }[]): Promise<Map<string, Buffer> | undefined> {
  return sealed.some((row) => isDekKeyId(row.keyId)) ? loadShopDeks(db, orgId) : undefined;
}

/** Retires the active DEK (kept, so what it sealed still opens) and makes a new active one. Returns its ids only, never the key or its wrapping. */
export async function rotateShopDek(tx: Tx, orgId: string): Promise<{ keyId: string; kekId: string }> {
  await lockShopDeks(tx, orgId);
  await tx.update(shopKeys).set({ active: false }).where(and(usable(orgId), eq(shopKeys.active, true)));
  const { keyId, kekId } = await createShopDek(tx, orgId);
  return { keyId, kekId };
}

/** Rewrap active and retired keys without changing the DEKs or any secret ciphertext. */
export async function rewrapShopDeks(tx: Tx, orgId: string) {
  await lockShopDeks(tx, orgId);
  const kekId = activeKekId();
  const rows = await tx.select().from(shopKeys).where(usable(orgId));
  let rewrappedCount = 0;
  for (const row of rows) {
    if (row.kekId === kekId) continue;
    const { wrappedDek } = wrapShopDek(orgId, row.keyId, unwrapShopDek(orgId, row));
    await tx.update(shopKeys).set({ kekId, wrappedDek }).where(and(usable(orgId), eq(shopKeys.keyId, row.keyId)));
    rewrappedCount++;
  }
  return { rewrappedCount, skippedCount: rows.length - rewrappedCount, kekId };
}

/** Migrate stored values only. An unreadable source must abort the shop transaction. */
export async function resealShopSecrets(tx: Tx, orgId: string) {
  const active = await ensureActiveShopDek(tx, orgId); // takes the DEK lock through commit
  const deks = await loadShopDeks(tx, orgId);
  const rows = await tx.select().from(shopSecrets).where(eq(shopSecrets.orgId, orgId));
  let resealedCount = 0;
  for (const row of rows) {
    if (row.keyId === active.keyId) continue;
    const ciphertext = sealShopValue(orgId, row.name, openSecret(orgId, row, deks), active);
    await tx.update(shopSecrets).set({ keyId: active.keyId, ciphertext })
      .where(and(eq(shopSecrets.orgId, orgId), eq(shopSecrets.name, row.name)));
    resealedCount++;
  }
  return { resealedCount, skippedCount: rows.length - resealedCount, keyId: active.keyId };
}

/**
 * Destroys every DEK of the shop (the wrapped key is blanked; the row stays as a tombstone) and deletes its sealed secrets and pending proposals.
 * A copy of a secret sealed under one of these keys no longer opens against the current cm__shop_keys; a backup that also holds the pre-destruction
 * cm__shop_keys rows still does until it expires (see the file comment).
 */
export async function destroyShopDeks(tx: Tx, orgId: string): Promise<{ destroyedCount: number }> {
  await lockShopDeks(tx, orgId);
  const destroyed = await tx.update(shopKeys).set({ wrappedDek: "", active: false, destroyedAt: sql`clock_timestamp()` })
    .where(usable(orgId)).returning({ keyId: shopKeys.keyId });
  await tx.delete(shopSecrets).where(eq(shopSecrets.orgId, orgId));
  await tx.delete(shopSecretProposals).where(eq(shopSecretProposals.orgId, orgId));
  // 0841 and 0843 require one ID even after revocation. Keep only a unique, non-credential marker where NULL is forbidden.
  const providerRequired = sql`${customerPaymentMethods.paymentProvider} in ('braintree', 'adyen')`;
  const marker = sql`'destroyed:' || ${customerPaymentMethods.id}::text`;
  await tx.update(customerPaymentMethods).set({
    providerPaymentMethodId: sql`case when ${providerRequired} then ${marker} end`,
    stripePaymentMethodId: sql`case when ${providerRequired} then null else ${marker} end`,
    providerMandateRef: null, networkTxId: null, schemeRef: null, mitEligible: false,
    revokedAt: sql`coalesce(${customerPaymentMethods.revokedAt}, clock_timestamp())`,
    revokedReason: sql`coalesce(${customerPaymentMethods.revokedReason}, 'MANUALLY_REVOKED')`,
  }).where(eq(customerPaymentMethods.orgId, orgId));
  await tx.update(subscriptionContracts).set({
    providerPaymentMethodId: sql`case when ${subscriptionContracts.billingEngine} = 'archway_mit' then 'destroyed:' || ${subscriptionContracts.id}::text end`,
    stripePaymentMethodId: null,
  }).where(eq(subscriptionContracts.orgId, orgId));
  return { destroyedCount: destroyed.length };
}

/**
 * The managed shipping account's key in use (src/fulfillment/managed-shipping.ts). Each account's keys are also sealed as `<field>:<account>:<mode>`,
 * so a label bought in one mode is voided there after the shop changes mode or disconnects.
 */
export const MANAGED_KEY_FIELD = "shipping.archwayManagedApiKey";

export const webhookKeyField = { nmi: "nmi.webhookSigningKey", authorizenet: "authorizenet.signatureKey" } as const;

export async function retainWebhookKey(tx: Tx, orgId: string, provider: keyof typeof webhookKeyField, accountId: string, live: boolean) {
  const field = webhookKeyField[provider];
  const [row] = await tx.select({ secret: shopSecrets }).from(shopSecrets)
    .innerJoin(shopSettingsRows, eq(shopSettingsRows.orgId, shopSecrets.orgId))
    .where(and(eq(shopSecrets.orgId, orgId), eq(shopSecrets.name, field),
      sql`${shopSettingsRows.settings} ->> ${provider + ".environment"} = ${live ? "production" : "sandbox"}`));
  if (!row) return;
  await lockShopDeks(tx, orgId);
  const dek = process.env.ARCHWAY_SHOP_DEK_ENABLED === "true" ? await ensureActiveShopDek(tx, orgId) : await activeShopDek(tx, orgId);
  const key = openSecret(orgId, row.secret, await shopDeksFor(tx, orgId, [row.secret]));
  const name = field + ":" + accountId;
  const { keyId, ciphertext } = dek ? sealSecretWithDek(orgId, name, key, accountId, dek) : sealSecret(orgId, name, key, accountId);
  await tx.insert(shopSecrets).values({ orgId, name, keyId, ciphertext })
    .onConflictDoUpdate({ target: [shopSecrets.orgId, shopSecrets.name], set: { keyId, ciphertext } });
}
