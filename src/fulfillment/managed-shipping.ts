// Archway Shipping, managed mode: an owner turns on pre-negotiated carrier rates with no carrier or label account of their own.
//
//   GET  shipping/managed           whether the deployment offers it and what the shop has
//   POST shipping/managed/enable    cm.shipping.managed_enable   {rates?, tracking?}: opens (or reconnects) the shop's account and makes it the provider
//   POST shipping/managed/disable   cm.shipping.managed_disable  {}: disconnects it; its labels and ledger stay, and its labels can still be voided
//   POST shipping/managed/wallet    cm.shipping.managed_wallet_add {stripeCustomerId, paymentMethodReference, priority}: attaches a card or bank account the
//                                   merchant tokenized with Stripe to the account's EasyPost wallet. Only the time and the priority are kept (db/0885).
//
// The provider opens an EasyPost ReferralCustomer (src/fulfillment/easypost-referral.ts). Its keys are sealed at once under names of their own, because
// EasyPost never shows them again, and the mode in use is also sealed as shipping.archwayManagedApiKey, which src/fulfillment/shop-ports.ts reads.
// The mode is test unless ARCHWAY_ALLOW_LIVE_PAYMENTS is 1. One account is open at a time: enabling live disconnects test, and the reverse.
//
// A shop cannot choose who pays for postage: every account is opened as merchant_wallet, and an operator alone moves one to platform_consolidated
// (docs/archway-shipping.md), because the platform then carries the cost until it bills it.
import { AsyncLocalStorage } from "node:async_hooks";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { assertKnownKeys, WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { pgError } from "../checkout/db-errors.ts";
import { withTx } from "../db/client.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { shippingAccounts as accounts, shops, shopSecrets, shopSettingsRows } from "../db/schema.ts";
import { credentialOf, SHARED_TOKEN_ID } from "../governance/auth.ts";
import { personOnly } from "../governance/person-only.ts";
import { isOwnerPerson } from "../governance/port.ts";
import type { Params } from "../governance/port.ts";
import type { ExecCtx, Executors } from "../governance/run.ts";
import { applySettings, lockSecretWrite, lockSettings } from "../shop/admin.ts";
import { activeKekId, sealSecret, sealSecretWithDek } from "../shop/secrets.ts";
import { invalidateShopSettings, storedSettings } from "../shop/settings.ts";
import { activeShopDek, ensureActiveShopDek, MANAGED_KEY_FIELD } from "../shop/shop-keys.ts";
import { addReferralPaymentMethod, createReferralCustomer, ReferralError } from "./easypost-referral.ts";
import type { ReferralCustomer } from "./easypost-referral.ts";
import { MANAGED, managedAccount, managedKey, managedKeyName } from "./label-ledger.ts";
import type { ShippingAccount } from "./label-ledger.ts";
import { isFulfillmentForcedStub } from "./shop-ports.ts";

export type ManagedShippingOptions = { env?: NodeJS.ProcessEnv; fetch?: typeof fetch };
type Mode = ShippingAccount["mode"];
const PROVIDER = "easypost_managed";
const context = new AsyncLocalStorage<ManagedShippingOptions>();
const envOf = () => context.getStore()?.env ?? process.env;

/** The mode an account is opened in: live only where the deployment allows live payments. */
export const managedMode = (env: NodeJS.ProcessEnv): Mode => (env.ARCHWAY_ALLOW_LIVE_PAYMENTS === "1" ? "live" : "test");

/** The deployment's managed shipping, or null when it is off, has no platform key or names a provider this engine does not have. */
export function managedShippingConfig(env: NodeJS.ProcessEnv) {
  if (isFulfillmentForcedStub(env)) return null;
  const platformKey = env.ARCHWAY_SHIPPING_PLATFORM_KEY?.trim();
  if (env.ARCHWAY_SHIPPING_ENABLED !== "1" || !platformKey || (env.ARCHWAY_SHIPPING_PROVIDER?.trim() || "easypost") !== "easypost") return null;
  const markup = env.ARCHWAY_SHIPPING_MARKUP_BPS?.trim() || "0";
  if (!/^\d{1,4}$/.test(markup) || Number(markup) > 5000) throw new WriteError(503, "ARCHWAY_SHIPPING_MARKUP_BPS must be a whole number from 0 to 5000");
  return { platformKey, mode: managedMode(env), markupBps: Number(markup) };
}

const required = (ctx: ExecCtx) => {
  if (ctx.requester.id === SHARED_TOKEN_ID || !isOwnerPerson(ctx.requester) || ctx.requester.orgId !== ctx.orgId) {
    throw new WriteError(403, "Archway Shipping requires an owner's personal shop key");
  }
};
const suspended = () => new WriteError(409, "Archway Shipping is suspended for this shop. Contact your platform operator.");
const inUse = (settings: Record<string, unknown>) => ({ rates: settings["shipping.rateProvider"] === MANAGED, tracking: settings["shipping.trackingProvider"] === MANAGED });
const view = (row: ShippingAccount) => ({
  mode: row.mode, billingMode: row.billingMode, status: row.status, createdAt: row.createdAt.toISOString(), disconnectedAt: row.disconnectedAt?.toISOString() ?? null,
  walletFundedAt: row.walletFundedAt?.toISOString() ?? null, walletMethodPriority: row.walletMethodPriority,
});

/** What the Admin shows: never the account's id at the provider or a key. */
export async function managedShippingStatus(db: Queryable, orgId: string, env: NodeJS.ProcessEnv) {
  const account = await managedAccount(db, orgId);
  const [row] = await db.select({ settings: shopSettingsRows.settings }).from(shopSettingsRows).where(eq(shopSettingsRows.orgId, orgId));
  let config: ReturnType<typeof managedShippingConfig> = null;
  try { config = managedShippingConfig(env); } catch (error) { if (!(error instanceof WriteError)) throw error; }
  return { available: config !== null, mode: managedMode(env), account: account && view(account), ...inUse(storedSettings(row?.settings)) };
}

/** An account of the shop's whose key for `mode` still opens: it is used again instead of opening another. */
async function reusable(db: Queryable, orgId: string, mode: Mode): Promise<{ externalAccountId: string; key: string } | null> {
  const rows = await db.select().from(accounts).where(and(eq(accounts.orgId, orgId), eq(accounts.provider, PROVIDER))).orderBy(desc(accounts.createdAt), desc(accounts.id));
  if (rows.some((r) => r.status === "suspended")) throw suspended();
  const names = new Set(rows.map((r) => r.externalAccountId));
  for (const externalAccountId of names) {
    const key = await managedKey(db, orgId, { externalAccountId, mode });
    if (key) return { externalAccountId, key };
  }
  return null;
}

/** What EasyPost needs to open an account, read from the shop as it is now and never kept in the request. */
async function contactOf(db: Db, orgId: string) {
  const [shop] = await db.select({ name: shops.name, email: shops.email, contactEmail: shops.contactEmail, address: shops.address }).from(shops).where(eq(shops.orgId, orgId));
  const contact = { name: shop?.name.trim() ?? "", email: (shop?.contactEmail ?? shop?.email ?? "").trim(), phone: (shop?.address?.phone ?? "").trim() };
  const missing = Object.entries(contact).filter(([, value]) => !value).map(([field]) => field);
  if (missing.length) throw new WriteError(409, `Add the store's ${missing.join(" and ")} in Settings > General before you enable Archway Shipping`);
  return contact;
}

async function seal(tx: Tx, orgId: string, requestId: string, secrets: Record<string, string>) {
  // lockSecretWrite holds the shop's DEK lock.
  const dek = process.env.ARCHWAY_SHOP_DEK_ENABLED === "true" ? await ensureActiveShopDek(tx, orgId) : await activeShopDek(tx, orgId);
  for (const [name, value] of Object.entries(secrets)) {
    const { keyId, ciphertext } = dek ? sealSecretWithDek(orgId, name, value, requestId, dek) : sealSecret(orgId, name, value, requestId);
    await tx.insert(shopSecrets).values({ orgId, name, keyId, ciphertext }).onConflictDoUpdate({ target: [shopSecrets.orgId, shopSecrets.name], set: { keyId, ciphertext } });
  }
}

async function open(tx: Tx, orgId: string, externalAccountId: string, mode: Mode, markupBps: number): Promise<ShippingAccount> {
  const rows = await tx.select().from(accounts).where(and(eq(accounts.orgId, orgId), eq(accounts.provider, PROVIDER))).for("update");
  if (rows.some((r) => r.status === "suspended")) throw suspended();
  const live = rows.find((r) => r.status === "active" && r.mode === mode);
  if (live) {
    if (live.externalAccountId === externalAccountId) return live;
    throw new WriteError(409, "Archway Shipping was enabled by another request. Reload the page.");
  }
  await tx.update(accounts).set({ status: "disconnected", disconnectedAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(accounts.orgId, orgId), eq(accounts.provider, PROVIDER), eq(accounts.status, "active"), ne(accounts.mode, mode)));
  const past = rows.find((r) => r.externalAccountId === externalAccountId && r.mode === mode);
  // A reconnected account keeps the billing terms it had. clock_timestamp() orders it after the one disconnected above.
  const [row] = past
    ? await tx.update(accounts).set({ status: "active", disconnectedAt: null, updatedAt: sql`clock_timestamp()` }).where(and(eq(accounts.orgId, orgId), eq(accounts.id, past.id))).returning()
    : await tx.insert(accounts).values({ orgId, provider: PROVIDER, externalAccountId, mode, markupBps }).returning();
  return row;
}

export async function enableManagedShipping(ctx: ExecCtx, params: Params) {
  required(ctx);
  const { db, orgId, requestId } = ctx;
  const options = context.getStore() ?? {};
  const config = managedShippingConfig(envOf());
  if (!config) throw new WriteError(503, "Archway Shipping is not available on this deployment");
  const { mode } = config;
  // The keys can never be read again, so a deployment that cannot seal them opens no account.
  activeKekId();
  const known = await withTx(db, (tx) => reusable(tx, orgId, mode), { orgId });
  let made: ReferralCustomer | undefined;
  if (!known) {
    const contact = await contactOf(db, orgId);
    try {
      made = await createReferralCustomer(contact, { apiKey: config.platformKey, fetch: options.fetch });
    } catch (error) {
      if (!(error instanceof ReferralError)) throw error;
      if (error.code === "rejected") throw new WriteError(422, `The shipping provider refused the account: ${error.message}`);
      throw new WriteError(502, `The shipping provider did not confirm the account: ${error.message}`);
    }
  }
  const externalAccountId = known?.externalAccountId ?? made!.externalAccountId;
  const key = known?.key ?? (mode === "live" ? made!.productionApiKey : made!.testApiKey);
  try {
    const body = await withTx(db, async (tx) => {
      const before = await lockSettings(tx, orgId);
      await lockSecretWrite(tx, orgId);
      const secrets: Record<string, string> = {};
      if (made?.testApiKey) secrets[managedKeyName({ externalAccountId, mode: "test" })] = made.testApiKey;
      if (made?.productionApiKey) secrets[managedKeyName({ externalAccountId, mode: "live" })] = made.productionApiKey;
      if (!key) throw new WriteError(502, `The shipping provider gave the account no ${mode} key`);
      const account = await open(tx, orgId, externalAccountId, mode, config.markupBps);
      await seal(tx, orgId, requestId, { ...secrets, [MANAGED_KEY_FIELD]: key });
      const shipping: Record<string, string | null> = {};
      if (params.rates !== false) {
        shipping.rateProvider = MANAGED;
        // Carrier account ids belong to one provider account: another account's would leave this one with no rates.
        if (before["shipping.rateProvider"] !== MANAGED && before["shipping.rateCarrierIds"] !== undefined) shipping.rateCarrierIds = null;
      }
      if (params.tracking !== false) shipping.trackingProvider = MANAGED;
      if (Object.keys(shipping).length) await applySettings(tx, orgId, { shipping });
      const previous = (name: string) => (typeof before[name] === "string" && before[name] !== MANAGED ? before[name] : null);
      return {
        account: view(account), ...inUse({ ...before, ...Object.fromEntries(Object.entries(shipping).map(([k, v]) => ["shipping." + k, v])) }),
        replaced: {
          rateProvider: shipping.rateProvider ? previous("shipping.rateProvider") : null, trackingProvider: shipping.trackingProvider ? previous("shipping.trackingProvider") : null,
          rateCarrierIds: "rateCarrierIds" in shipping ? previous("shipping.rateCarrierIds") : null,
        },
      };
    }, { orgId });
    invalidateShopSettings(db, orgId);
    return { status: 200 as const, body };
  } catch (error) {
    if (pgError(error)?.code === "23505") throw new WriteError(409, "Archway Shipping was enabled by another request. Reload the page.");
    throw error;
  }
}

export async function disableManagedShipping(ctx: ExecCtx) {
  required(ctx);
  const { db, orgId } = ctx;
  const body = await withTx(db, async (tx) => {
    const settings = await lockSettings(tx, orgId);
    // A suspended account stays suspended, or turning it off and on again would lift the suspension.
    await tx.update(accounts).set({ status: "disconnected", disconnectedAt: sql`now()`, updatedAt: sql`now()` })
      .where(and(eq(accounts.orgId, orgId), eq(accounts.provider, PROVIDER), eq(accounts.status, "active")));
    const active = inUse(settings);
    const shipping: Record<string, string | null> = {
      ...(active.rates ? { rateProvider: "none", ...(settings["shipping.rateCarrierIds"] !== undefined ? { rateCarrierIds: null } : {}) } : {}),
      ...(active.tracking ? { trackingProvider: "none" } : {}),
    };
    if (Object.keys(shipping).length) await applySettings(tx, orgId, { shipping });
    const account = await managedAccount(tx, orgId);
    return { account: account && view(account), rates: false, tracking: false };
  }, { orgId });
  invalidateShopSettings(db, orgId);
  return { status: 200 as const, body };
}

/** A card number written out: digits, spaces and dashes only, 12 or more digits. A real reference has a prefix, so this never takes one. */
const looksLikeCardNumber = (value: string) => /^[\d\s.-]+$/.test(value) && value.replace(/\D/g, "").length >= 12;

/** The wallet request, checked in the route's planner so a card number never reaches the request ledger. */
export function walletInput(body: Record<string, unknown>) {
  assertKnownKeys(body, ["stripeCustomerId", "paymentMethodReference", "priority"]);
  for (const name of ["stripeCustomerId", "paymentMethodReference", "priority"]) {
    if (typeof body[name] !== "string") throw new WriteError(400, `${name} is required`);
    if (looksLikeCardNumber(body[name] as string)) throw new WriteError(400, "Send a Stripe reference (pm_..., card_... or ba_...), never a card number");
  }
  const { stripeCustomerId, paymentMethodReference, priority } = body as Record<string, string>;
  if (!/^cus_[A-Za-z0-9]{1,200}$/.test(stripeCustomerId)) throw new WriteError(400, "stripeCustomerId must be a Stripe customer id (cus_...)");
  if (!/^(?:pm|card|ba)_[A-Za-z0-9]{1,200}$/.test(paymentMethodReference)) throw new WriteError(400, "paymentMethodReference must be pm_..., card_... or ba_...");
  if (priority !== "primary" && priority !== "secondary") throw new WriteError(400, "priority must be primary or secondary");
  return { stripeCustomerId, paymentMethodReference, priority } as const;
}

export async function addManagedWallet(ctx: ExecCtx, params: Params) {
  required(ctx);
  const { db, orgId } = ctx;
  const options = context.getStore() ?? {};
  const input = walletInput(params);
  const found = await withTx(db, async (tx) => {
    const account = await managedAccount(tx, orgId);
    if (!account || account.status === "disconnected") throw new WriteError(409, "Enable Archway Shipping before you add a payment method");
    if (account.status === "suspended") throw suspended();
    return { account, key: await managedKey(tx, orgId, account) };
  }, { orgId });
  if (!found.key) throw new WriteError(409, `The shop's Archway Shipping ${found.account.mode} key is not available. Disable and enable Archway Shipping again`);
  // EasyPost is called with no transaction open. Its error text never quotes the key or the references (easypost-referral.ts).
  try {
    await addReferralPaymentMethod(input, { apiKey: found.key, fetch: options.fetch });
  } catch (error) {
    if (!(error instanceof ReferralError)) throw error;
    if (error.code === "rejected") throw new WriteError(422, `The shipping provider refused the payment method: ${error.message}`);
    throw new WriteError(502, `The shipping provider did not confirm the payment method: ${error.message}`);
  }
  const body = await withTx(db, async (tx) => {
    const [row] = await tx.update(accounts).set({ walletFundedAt: sql`now()`, walletMethodPriority: input.priority, updatedAt: sql`now()` })
      .where(and(eq(accounts.orgId, orgId), eq(accounts.id, found.account.id), eq(accounts.status, "active"))).returning();
    if (!row) throw new WriteError(409, "Archway Shipping changed while the payment method was added. Reload the page");
    return { walletConfigured: true as const, priority: input.priority, walletFundedAt: row.walletFundedAt!.toISOString() };
  }, { orgId });
  return { status: 200 as const, body };
}

export const managedShippingExecutors: Executors = {
  "cm.shipping.managed_wallet_add": personOnly("add a payment method to Archway Shipping", addManagedWallet),
  "cm.shipping.managed_enable": personOnly("enable Archway Shipping", enableManagedShipping),
  "cm.shipping.managed_disable": personOnly("disable Archway Shipping", disableManagedShipping),
};

export function registerManagedShippingRoutes(app: Hono, kit: AdminKit, options: ManagedShippingOptions = {}) {
  const path = `${kit.org}/shipping/managed`;
  app.get(path, kit.read((db, orgId) => managedShippingStatus(db, orgId, options.env ?? process.env)));
  app.use(`${path}/*`, async (c, next) => {
    const { actor, sharedToken } = credentialOf(c);
    if (sharedToken || !isOwnerPerson(actor)) return c.json({ error: "An owner's personal shop key is required" }, 403);
    if (!c.req.header("Idempotency-Key")) return c.json({ error: "Idempotency-Key is required" }, 400);
    return context.run(options, next);
  });
  app.post(`${path}/enable`, kit.write("cm.shipping.managed_enable", async (_orgId, body) => {
    assertKnownKeys(body, ["rates", "tracking"]);
    for (const name of ["rates", "tracking"]) if (body[name] !== undefined && typeof body[name] !== "boolean") throw new WriteError(400, `${name} must be a boolean`);
    return { rates: body.rates !== false, tracking: body.tracking !== false };
  }));
  app.post(`${path}/wallet`, kit.write("cm.shipping.managed_wallet_add", async (_orgId, body) => walletInput(body)));
  app.post(`${path}/disable`, kit.write("cm.shipping.managed_disable", async (_orgId, body) => {
    assertKnownKeys(body, []);
    return {};
  }));
}
