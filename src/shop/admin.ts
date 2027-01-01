import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { object, UserError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { smtpHostname } from "../email/transport.ts";
import { isPublicHost } from "../events/egress.ts";
import type { Db, Tx } from "../db/client.ts";
import { govRequests, shippingAccounts, shops, shopSecrets, shopSecretProposals, shopSettingsRows, taxAccounts } from "../db/schema.ts";
import type { Params } from "../governance/port.ts";
import { PENDING_TTL_MS } from "../governance/ledger.ts";
import { idempotencyKeyOf } from "../governance/http.ts";
import { shopCurrency } from "./currency.ts";
import { bindFraudAccount } from "../fraud/accounts.ts";
import { bindLandedCostAccount } from "../landed-cost/accounts.ts";
import { registerTaxAccount } from "../payments/accounts.ts";
import { assertExperimentalSecretAllowed, assertExperimentalSettingsAllowed, withExperimentalEnv } from "../payments/experimental.ts";
import { anrokAccountRef } from "../tax/anrok-adapter.ts";
import { avalaraAccountRef } from "../tax/avalara-adapter.ts";
import { openSecret, proposalReferences, sealSecret, sealSecretWithDek } from "./secrets.ts";
import { activeShopDek, ensureActiveShopDek, lockShopDeks, MANAGED_KEY_FIELD, shopDeksFor } from "./shop-keys.ts";
import { CAPTURE_METHODS, ARCHWAY_SETTING_GROUPS, ignoredInRow, ignoredReason, ignoredSecrets, isAdyenLivePrefix, isStripePublishableKey, parseExpressWallets, parseNonRecurringLineAttributeKeys, parseTippingPresets, checkoutBoolean, PAYMENT_SETTING_VALUES, publicSettingsFields, SECRET_FIELDS, SETTING_FIELDS, storedSettings } from "./settings.ts";
import { registerStorefrontTokenRoutes } from "./storefront-token.ts";

const MEDIA_URLS = new Set(["media.s3Endpoint", "media.s3PublicUrl", "media.cloudflareZoneUrl", "media.imgproxyUrl", "onlineStore.socialSharingImageUrl"]);

/** Provider identifiers a merchant copies from the provider's dashboard: letters, digits, underscores and hyphens, nothing a URL could carry. */
const PROVIDER_IDS = new Set(["paypal.merchantId", "paypal.webhookId", "braintree.merchantId", "braintree.merchantAccountId", "braintree.publicKey", "adyen.merchantAccount", "authorizenet.apiLoginId", "zonos.accountNumber"]);
const isProviderId = (value: string) => /^[A-Za-z0-9_-]{1,80}$/.test(value);

/** S3's bucket naming rules: 3 to 63 characters of lowercase letters, digits, dots and hyphens, first and last a letter or digit, no two dots in a row, not an IP address. */
const isBucketName = (value: string) => /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(value) && !value.includes("..") && !/^\d+\.\d+\.\d+\.\d+$/.test(value);

function validateValue(field: string, input: unknown): string {
  if (typeof input !== "string" || !input.trim() || input.includes("\0") || input.length > 32_768) throw new UserError(400, "Expected nonempty text up to 32768 characters", { field });
  // Adyen shows the live prefix with capitals; a hostname label is the same in any case, so it is kept in the one form the rule below takes.
  const value = field === "adyen.livePrefix" ? input.trim().toLowerCase() : input;
  if ((field === "urls.shopDomain" || field === "webhooks.storefrontProtectionBypass") && !/^[\x20-\x7e]+$/.test(value)) {
    throw new UserError(400, "Expected printable ASCII for a webhook header", { field });
  }
  if (field === "commerce.currency") shopCurrency(value, field);
  if (field === "stripe.settlementCurrency" && !/^[a-zA-Z]{3}$/.test(value)) throw new UserError(400, "Expected a three-letter currency code", { field });
  if (field === "landedCost.commitDeadlineHours" && ignoredReason(field, value)) throw new UserError(400, "Expected a positive whole number of hours", { field });
  if (field === "landedCost.ddpCountries" && ignoredReason(field, value)) throw new UserError(400, "Expected comma-separated two-letter country codes", { field });
  if (field === "braintree.fastlaneDomains" && ignoredReason(field, value)) throw new UserError(400, "Expected comma-separated lowercase registrable root domains", { field });
  if (field === "braintree.venmoProfileId" && ignoredReason(field, value)) throw new UserError(400, "Expected Braintree's Venmo profile id: up to 64 letters, digits, underscores or hyphens", { field });
  if (field === "stripe.paymentMethodConfiguration" && ignoredReason(field, value)) throw new UserError(400, "Expected a payment method configuration id starting with pmc_", { field });
  if (field === "stripe.publishableKey" && !isStripePublishableKey(value)) throw new UserError(400, "Expected a publishable key starting with pk_", { field });
  if (field === "commerce.taxMode" && !["stripe_tax", "none"].includes(value)) throw new UserError(400, "Expected stripe_tax or none", { field });
  if (field.startsWith("email.") && /[\r\n]/.test(value)) throw new UserError(400, "Invalid mail setting", { field });
  if (field === "email.senderAddress" && !/^[^\s<>@]+@[^\s<>@]+$/.test(value)) throw new UserError(400, "Expected a sender email address", { field });
  if (field === "email.smtpHost" && !smtpHostname(value)) throw new UserError(400, "Expected an SMTP DNS hostname", { field });
  if (field === "email.smtpSecurity" && !["tls", "starttls"].includes(value)) throw new UserError(400, "SMTP requires TLS or STARTTLS", { field });
  if (field === "email.smtpPort" && (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535)) throw new UserError(400, "Invalid SMTP port", { field });
  if (field === "webhooks.storefrontUrl" && URL.parse(value)?.protocol !== "https:") throw new UserError(400, "Expected an HTTPS webhook URL", { field });
  if (field === "webhooks.includeOrderStatusUrl" && ignoredReason(field, value)) throw new UserError(400, "Expected true or false", { field });
  if (field === "privacy.defaultConsentMode" && ignoredReason(field, value)) throw new UserError(400, "Expected opt_in or opt_out", { field });
  if (field === "agentic.acpEnabled" && ignoredReason(field, value)) throw new UserError(400, "Expected true or false", { field });
  if (field === "agentic.maxOrderMinor" && ignoredReason(field, value)) throw new UserError(400, "Expected a positive whole number in the shop's minor units, such as 50000 for 500.00", { field });
  if (field === "subscriptions.portalUrl" && ignoredReason(field, value)) {
    throw new UserError(400, "Expected an HTTPS URL without credentials or a fragment", { field });
  }
  if (field === "subscriptions.nonRecurringLineAttributeKeys" && ignoredReason(field, value)) {
    throw new UserError(400, "Expected up to 50 comma-separated line attribute keys without control characters", { field });
  }
  if (Object.hasOwn(PAYMENT_SETTING_VALUES, field) && !PAYMENT_SETTING_VALUES[field].includes(value)) throw new UserError(400, `Expected ${PAYMENT_SETTING_VALUES[field].join(", ")}`, { field });
  if (field === "paypal.clientId" && !/^[A-Za-z0-9_-]{1,256}$/.test(value)) throw new UserError(400, "Enter a valid PayPal client ID", { field });
  if (PROVIDER_IDS.has(field) && !isProviderId(value)) throw new UserError(400, "Expected the identifier from the provider's dashboard: letters, digits, underscores and hyphens", { field });
  // The live prefix is one hostname label: the engine puts it between adapter constants, so it can never name another host (no SSRF).
  if (field === "adyen.livePrefix" && !isAdyenLivePrefix(value)) throw new UserError(400, "Expected Adyen's live endpoint prefix: one lowercase label of letters, digits and hyphens", { field });
  if (field === "adyen.clientKey" && !/^(test|live)_[A-Za-z0-9]{8,64}$/.test(value)) throw new UserError(400, "Expected an Adyen client key starting with test_ or live_", { field });
  if (field === "authorizenet.signatureKey" && ignoredReason(field, value)) throw new UserError(400, "Expected a 128-character hexadecimal signature key", { field });
  if ((field.startsWith("nmi.") || field.startsWith("authorizenet.")) && /\s/.test(value)) throw new UserError(400, "Expected credentials without spaces or line breaks", { field });
  if ((field === "signifyd.apiKey" && /[\r\n:]/.test(value)) || (field === "nofraud.apiKey" && /[\r\n/]/.test(value))) {
    throw new UserError(400, "Enter a valid fraud API key.", { field });
  }
  if (field === "adyen.hmacKey" && !/^(?:[0-9a-fA-F]{2}){16,64}$/.test(value)) throw new UserError(400, "Expected Adyen's HMAC key in hex", { field });
  if ((field === "paypal.clientSecret" || field === "braintree.privateKey" || field === "adyen.apiKey" || field === "zonos.apiToken") && /\s/.test(value)) throw new UserError(400, "Expected the key without spaces or line breaks", { field });
  if (field === "shipping.trackingProvider" && ignoredReason(field, value)) throw new UserError(400, "Expected none, shipengine, easypost or archway_shipping", { field });
  if (field === "shipping.shipbobChannelId" && ignoredReason(field, value)) throw new UserError(400, "Expected ShipBob's channel id: up to 64 letters, digits, hyphens or underscores", { field });
  if (field === "shipping.shipbobShippingMethod" && ignoredReason(field, value)) throw new UserError(400, "Expected a ShipBob shipping method of up to 100 characters", { field });
  if (field === "shipping.rateProvider" && ignoredReason(field, value)) throw new UserError(400, "Expected none, shipengine, easypost or archway_shipping", { field });
  if (field === "shipping.rateCarrierIds" && ignoredReason(field, value)) throw new UserError(400, "Expected up to 20 carrier account ids, comma separated: letters, digits, underscores and hyphens", { field });
  if (field === "shipping.liveRateTimeoutMs" && ignoredReason(field, value)) throw new UserError(400, "Expected a whole number of milliseconds (200 to 3000 is used)", { field });
  if (field === "media.storage" && !["local", "vercel_blob", "s3", "cloudinary"].includes(value)) throw new UserError(400, "Expected local, vercel_blob, s3 or cloudinary", { field });
  if (field === "media.transform" && !["none", "cloudflare", "cloudinary", "imgproxy"].includes(value)) throw new UserError(400, "Expected none, cloudflare, cloudinary or imgproxy", { field });
  if (field === "media.s3Region" && !/^[a-z0-9-]{1,63}$/.test(value)) throw new UserError(400, "Expected a region such as us-east-1, or auto: lowercase letters, digits and hyphens", { field });
  if (field === "media.s3Bucket" && !isBucketName(value)) throw new UserError(400, "Expected an S3 bucket name: 3 to 63 lowercase letters, digits, dots and hyphens, starting and ending with a letter or digit", { field });
  if ((field === "media.s3ForcePathStyle" || field === "checkout.addressAutocomplete") && !["true", "false"].includes(value)) throw new UserError(400, "Expected true or false", { field });
  if ((field === "media.imgproxyKey" || field === "media.imgproxySalt") && !/^(?:[0-9a-fA-F]{2})+$/.test(value)) throw new UserError(400, "Expected hex, as imgproxy's IMGPROXY_KEY and IMGPROXY_SALT", { field });
  if (field.startsWith("urls.") && field !== "urls.shopDomain" || field === "webhooks.storefrontUrl" || MEDIA_URLS.has(field)) {
    const url = URL.parse(value);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new UserError(400, "Expected an HTTP or HTTPS URL without credentials", { field });
    if (field === "media.s3Endpoint" && !isPublicHost(url.hostname)) throw new UserError(400, "S3 storage endpoint must be public", { field });
    // The checkout address is an origin: checkout links are built as <origin>/checkouts/cn/<token>, so a path, a query or a fragment would end up
    // in the middle of the link (VSETCUT2). A trailing slash is the origin itself.
    if (field === "urls.cartUrl" && url.protocol !== "https:") throw new UserError(400, "Expected an HTTPS URL without credentials", { field });
    if (field === "urls.checkoutUrl" && (url.pathname !== "/" || /[?#]/.test(value))) throw new UserError(400, "Expected an origin only (for example https://pay.example.com), with no path, query or fragment", { field });
  }
  return value;
}

// Kept on the shop row, so they always have a value; every other setting can be cleared back to its default with null.
const REQUIRED = new Set(["commerce.currency", "commerce.taxMode"]);

/** A setting's new value, or null to remove it. An empty field restores the default. */
export function settingsPatch(body: Record<string, unknown>): Record<string, string | null> {
  const patch: Record<string, string | null> = {};
  for (const [group, fields] of Object.entries(body)) {
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new UserError(400, "Expected a group of settings", { field: group });
    for (const [key, value] of Object.entries(fields)) {
      const name = group + "." + key;
      if (!SETTING_FIELDS.has(name)) throw new UserError(400, "Unknown public setting", { field: name });
      if (name === "checkout.expressWallets" && value !== null) {
        const wallets = parseExpressWallets(value);
        if (!wallets) throw new UserError(400, "Expected a list of supported express wallets", { field: name });
        patch[name] = wallets.join(",") || null;
      } else if (name === "checkout.tippingPresets" && value !== null) {
        const presets = Array.isArray(value) && parseTippingPresets(value);
        if (!presets) throw new UserError(400, "Expected one to four distinct percentages from 0.01% to 50% (1 to 5000 whole basis points)", { field: name });
        patch[name] = presets.join(",");
      } else if (name === "checkout.tippingMaxBps" && value !== null) {
        if (ignoredReason(name, value)) throw new UserError(400, "Expected a percentage from 0.01% to 50% (1 to 5000 whole basis points)", { field: name });
        patch[name] = String(value);
      } else if (name === "checkout.tippingLabel" && value !== null) {
        if (typeof value !== "string" || ignoredReason(name, value)) throw new UserError(400, "Expected a single line of up to 80 characters", { field: name });
        patch[name] = value.trim();
      } else if (name === "subscriptions.nonRecurringLineAttributeKeys" && value !== null) {
        patch[name] = parseNonRecurringLineAttributeKeys(validateValue(name, value)).join(",");
      } else if (checkoutBoolean(name) && typeof value === "boolean") patch[name] = String(value);
      else patch[name] = value === null && !REQUIRED.has(name) ? null : validateValue(name, value);
    }
  }
  if (!Object.keys(patch).length) throw new UserError(400, "Supply at least one setting");
  return patch;
}

/** The stored secrets of a shop, sealed: names and ciphertext only, for the reads that say which secrets are set and which cannot be opened. */
const sealedSecrets = (db: Db, orgId: string) => db.select({ name: shopSecrets.name, keyId: shopSecrets.keyId, ciphertext: shopSecrets.ciphertext }).from(shopSecrets).where(eq(shopSecrets.orgId, orgId));

async function publicSettings(db: Db, orgId: string) {
  const [row] = await db.select({ settings: shopSettingsRows.settings, currency: shops.currency, taxMode: shops.taxMode })
    .from(shops).leftJoin(shopSettingsRows, eq(shops.orgId, shopSettingsRows.orgId)).where(eq(shops.orgId, orgId));
  if (!row) throw new UserError(404, "Shop not found");
  const fields = publicSettingsFields(row);
  const settings: Record<string, Record<string, string>> = {};
  for (const [name, value] of Object.entries(fields)) {
    const [group, field] = name.split(".");
    (settings[group] ??= {})[field] = value;
  }
  const sealed = await sealedSecrets(db, orgId);
  const set = new Set(sealed.map(s => s.name));
  // `ignored`: the stored names the engine does not use, and why (invalid, unknown, unreadable). The admin shows "not in use: <reason>" beside them.
  return { settings, secrets: Object.fromEntries(Array.from(SECRET_FIELDS, name => [name, set.has(name)])), archwayGroups: ARCHWAY_SETTING_GROUPS,
    ignored: { ...ignoredInRow(row.settings), ...ignoredSecrets(orgId, sealed, await shopDeksFor(db, orgId, sealed).catch(() => undefined)) } };
}

export const DESTINATION_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "email.smtpPassword": ["email.smtpHost", "email.smtpUser", "email.smtpSecurity", "email.smtpPort"],
  "webhooks.storefrontProtectionBypass": ["webhooks.storefrontUrl"],
};

/** What a bound secret is tied to (the SMTP host and user, the webhook URL): null while incomplete, undefined for a secret that is not bound. */
export function secretDestination(name: string, settings: Record<string, string>) {
  if (name === "email.smtpPassword") {
    const host = settings["email.smtpHost"];
    const user = settings["email.smtpUser"];
    const security = settings["email.smtpSecurity"] ?? "starttls";
    if (!host || !user || !["tls", "starttls"].includes(security)) return null;
    return { host: smtpHostname(host), user, security, port: Number(settings["email.smtpPort"] ?? (security === "tls" ? 465 : 587)) };
  }
  if (name === "webhooks.storefrontProtectionBypass") {
    const url = URL.parse(settings["webhooks.storefrontUrl"] ?? "");
    return url?.protocol === "https:" && !url.username && !url.password ? url.href : null;
  }
  return undefined;
}

function proposedDestination(name: string, body: unknown) {
  const fields = DESTINATION_FIELDS[name];
  const patch = settingsPatch(object(body, "destinationSettings"));
  if (!fields || fields.length !== Object.keys(patch).length || !fields.every(field => Object.hasOwn(patch, field))) {
    throw new UserError(400, "Supply only the complete destination for this credential", { field: "destinationSettings" });
  }
  const settings = Object.fromEntries(Object.entries(patch).filter((pair): pair is [string, string] => pair[1] !== null));
  const destination = secretDestination(name, settings);
  if (!destination) throw new UserError(400, "Complete the destination for this credential", { field: "destinationSettings" });
  return destination;
}

function checkDestination(name: string, supplied: unknown, settings: Record<string, string>) {
  const required = secretDestination(name, settings);
  if (required === undefined) return;
  if (supplied == null) throw new UserError(400, "Confirm the destination for this credential", { field: "destination" });
  if (!isDeepStrictEqual(supplied, required)) throw new UserError(409, "Credential destination does not match the current shop setting", { field: "destination" });
}

/** Serialize destination changes, secret proposals and approval against the same shop, including a shop with no settings row yet. */
export async function lockSettings(tx: Tx, orgId: string) {
  await tx.select({ orgId: shops.orgId }).from(shops).where(eq(shops.orgId, orgId)).for("no key update");
  const [row] = await tx.select({ settings: shopSettingsRows.settings }).from(shopSettingsRows).where(eq(shopSettingsRows.orgId, orgId));
  return storedSettings(row?.settings);
}

/**
 * Called after lockSettings, before a secret is sealed or stored: the shop must exist and be enabled, read under a lock on its row, and the shop's DEK
 * lock is then held to commit (the order cm.shop.keys_destroy takes them in). A secret is never sealed, under a new DEK or the deployment key, or
 * stored for a shop that is disabled, so none outlives cm.shop.keys_destroy.
 */
export async function lockSecretWrite(tx: Tx, orgId: string) {
  const [shop] = await tx.select({ disabledAt: shops.disabledAt }).from(shops).where(eq(shops.orgId, orgId)).for("share");
  if (!shop) throw new UserError(404, "Shop not found");
  if (shop.disabledAt) throw new UserError(409, "Shop is disabled", { code: "SHOP_DISABLED" });
  await lockShopDeks(tx, orgId);
}

/** The text values of a stored row, for the readers that need text (an address, a host): a value that is not text is not one. */
const textOnly = (settings: Record<string, unknown>) => Object.fromEntries(Object.entries(settings).filter((pair): pair is [string, string] => typeof pair[1] === "string"));

export function registerShopAdminRoutes(app: Hono, kit: AdminKit) {
  registerStorefrontTokenRoutes(app, kit);
  const path = kit.org + "/settings";
  const withEnv = (_c: unknown, next: () => Promise<void>) => withExperimentalEnv(kit.connectEnv, next);
  app.get(path, kit.read(publicSettings));
  app.patch(path, withEnv, kit.write("cm.shop.settings_update", async (_org, body) => {
    assertExperimentalSettingsAllowed(settingsPatch(body), kit.connectEnv);
    return { settings: body };
  }));
  app.post(path + "/secrets", withEnv, kit.write("cm.shop.secret_set", async (orgId, body, c) => {
    if (typeof body.name !== "string" || !SECRET_FIELDS.has(body.name)) throw new UserError(400, "Unknown secret name", { field: "name" });
    const name = body.name;
    refuseManagedKey(name);
    assertExperimentalSecretAllowed(name, kit.connectEnv);
    const moving = body.destinationSettings !== undefined;
    const confirmed = moving ? proposedDestination(name, body.destinationSettings) : body.destination;
    const value = validateValue(name, body.value);
    const key = idempotencyKeyOf(c);
    const ref = await kit.db.transaction(async tx => {
      const current = await lockSettings(tx, orgId);
      await lockSecretWrite(tx, orgId);
      const refs = proposalReferences(orgId, name, key, value);
      const [submitted] = await tx.select({ params: govRequests.params, action: govRequests.action }).from(govRequests)
        .where(and(eq(govRequests.orgId, orgId), eq(govRequests.idempotencyKey, key)));
      if (submitted) {
        const stored = (submitted.params as Params).ref;
        if (submitted.action !== "cm.shop.secret_set" || typeof stored !== "string" || !refs.includes(stored)) {
          throw new UserError(409, "Idempotency key already used for different parameters", { code: "IDEMPOTENCY_CONFLICT" });
        }
        return stored;
      }
      if (moving) {
        if (!isDeepStrictEqual(body.destination, secretDestination(name, textOnly(current)))) throw new UserError(409, "Credential destination changed. Reload before saving.", { field: "destination" });
      } else checkDestination(name, confirmed, textOnly(current));
      await tx.delete(shopSecretProposals).where(and(eq(shopSecretProposals.orgId, orgId), lt(shopSecretProposals.createdAt, new Date(Date.now() - PENDING_TTL_MS))));
      const [existing] = await tx.select({ ref: shopSecretProposals.ref }).from(shopSecretProposals)
        .where(and(eq(shopSecretProposals.orgId, orgId), inArray(shopSecretProposals.ref, refs)));
      if (existing) return existing.ref;
      // Sealed under the shop's DEK once it has one (cm.shop.key_rotate), or always when ARCHWAY_SHOP_DEK_ENABLED is "true"; otherwise, the default,
      // under the deployment key as before.
      const dek = process.env.ARCHWAY_SHOP_DEK_ENABLED === "true" ? await ensureActiveShopDek(tx, orgId) : await activeShopDek(tx, orgId);
      const sealed = dek ? sealSecretWithDek(orgId, name, value, key, dek) : sealSecret(orgId, name, value, key);
      await tx.insert(shopSecretProposals).values({ orgId, ...sealed });
      return sealed.ref;
    });
    const params: Params = { name, ref };
    if (DESTINATION_FIELDS[name]) params.destination = confirmed;
    if (moving) { params.previousDestination = body.destination; params.destinationSettings = body.destinationSettings; }
    return params;
  }));
}

/** Called under lockSettings. A credential change selects a principal, never
 * rewrites one that a pending invoice or refund already references. */
async function bindTaxAccount(tx: Tx, orgId: string, settings: Record<string, string>) {
  const taxProvider = settings["tax.provider"];
  const [shop] = await tx.select({ mode: shops.taxMode, provider: shops.taxProvider }).from(shops).where(eq(shops.orgId, orgId));
  const bound = shop.provider === "avalara" || shop.provider === "anrok";
  if (taxProvider !== "avalara" && taxProvider !== "anrok") {
    if (bound) await tx.update(shops).set({ taxProvider: null, taxAccountId: null }).where(eq(shops.orgId, orgId));
    return;
  }
  const environment = settings[taxProvider + ".environment"];
  if (environment !== "production" && environment !== "sandbox") return;
  const name = taxProvider === "avalara" ? "avalara.licenseKey" : "anrok.apiKey";
  const [sealed] = await tx.select().from(shopSecrets).where(and(eq(shopSecrets.orgId, orgId), eq(shopSecrets.name, name)));
  if (!sealed) return;
  const accountId = settings["avalara.accountId"], companyCode = settings["avalara.companyCode"];
  if (taxProvider === "avalara" && (!accountId?.trim() || !companyCode?.trim() || accountId.includes(":"))) return;
  const accountRef = taxProvider === "avalara" ? avalaraAccountRef(accountId, companyCode) : anrokAccountRef(openSecret(orgId, sealed, await shopDeksFor(tx, orgId, [sealed])));
  const live = environment === "production";
  const matches = await tx.select().from(taxAccounts).where(and(eq(taxAccounts.orgId, orgId),
    eq(taxAccounts.taxProvider, taxProvider), eq(taxAccounts.accountRef, accountRef), eq(taxAccounts.live, live))).limit(2);
  if (matches.length > 1) throw new UserError(409, "Tax account identity is ambiguous");
  const account = matches[0] ?? await registerTaxAccount(tx, orgId, { taxProvider, accountRef, live });
  // Provisioning credentials alone never enables a shop that has tax turned off.
  if (shop.mode !== "none" || bound) {
    await tx.update(shops).set({ taxProvider, taxAccountId: account.id }).where(eq(shops.orgId, orgId));
  }
}

/** The managed shipping key belongs to the account the platform opened: only enabling Archway Shipping seals it. */
function refuseManagedKey(name: string) {
  if (name === MANAGED_KEY_FIELD) throw new UserError(400, "This key is set when you enable Archway Shipping", { field: "name" });
}

/** A shop moves to managed shipping only with an active managed account (src/fulfillment/managed-shipping.ts opens it first, in the same transaction). */
async function requireManagedAccount(tx: Tx, orgId: string, current: Record<string, unknown>, next: Record<string, unknown>) {
  const field = ["shipping.rateProvider", "shipping.trackingProvider"].find(name => next[name] === "archway_shipping" && current[name] !== "archway_shipping");
  if (!field) return;
  const [account] = await tx.select({ id: shippingAccounts.id }).from(shippingAccounts)
    .where(and(eq(shippingAccounts.orgId, orgId), eq(shippingAccounts.status, "active"))).limit(1);
  if (!account) throw new UserError(409, "Enable Archway Shipping in Settings > Shipping and delivery first", { field, code: "ARCHWAY_SHIPPING_NOT_ENABLED" });
}

export async function applySettings(tx: Tx, orgId: string, body: Record<string, unknown>, env?: NodeJS.ProcessEnv) {
  const settings = settingsPatch(body);
  assertExperimentalSettingsAllowed(settings, env);
  const current = await lockSettings(tx, orgId);
  // The whole stored row is written back, entries that are not text included: a PATCH changes what it names and nothing else.
  const next = { ...current } as Record<string, string>;
  for (const [name, value] of Object.entries(settings)) if (value === null) delete next[name]; else next[name] = value;
  await requireManagedAccount(tx, orgId, current, next);
  for (const name of Object.keys(DESTINATION_FIELDS)) {
    if (isDeepStrictEqual(secretDestination(name, textOnly(current)), secretDestination(name, textOnly(next)))) continue;
    await tx.delete(shopSecrets).where(and(eq(shopSecrets.orgId, orgId), eq(shopSecrets.name, name)));
    await tx.delete(shopSecretProposals).where(and(eq(shopSecretProposals.orgId, orgId), eq(shopSecretProposals.name, name)));
  }
  const currency = settings["commerce.currency"] ?? undefined;
  const taxMode = (settings["commerce.taxMode"] ?? undefined) as "none" | "stripe_tax" | undefined;
  const captureMethod = "payments.captureMethod" in settings
    ? CAPTURE_METHODS.find(method => method === settings["payments.captureMethod"]) ?? "automatic" : undefined;
  if (currency || taxMode || captureMethod) {
    await tx.update(shops).set({ currency, taxMode, captureMethod, version: sql`${shops.version} + 1` }).where(eq(shops.orgId, orgId));
  }
  // The row is locked above, so writing the whole next value is safe; it is how a cleared setting goes away.
  await tx.insert(shopSettingsRows).values({ orgId, settings: next }).onConflictDoUpdate({
    target: shopSettingsRows.orgId, set: { settings: next },
  });
  const provider = next["tax.provider"];
  if (taxMode === "none") {
    await tx.update(shops).set({ taxProvider: null, taxAccountId: null }).where(and(
      eq(shops.orgId, orgId), inArray(shops.taxProvider, ["avalara", "anrok"])));
  }
  if ("tax.provider" in settings || ((provider === "avalara" || provider === "anrok") &&
      (taxMode || Object.keys(settings).some(key => key.startsWith(provider + "."))))) {
    await bindTaxAccount(tx, orgId, next);
  }
  if ("landedCost.provider" in settings || (next["landedCost.provider"] === "zonos" &&
      ("landedCost.ddpCountries" in settings || "zonos.accountNumber" in settings || "zonos.environment" in settings))) {
    await bindLandedCostAccount(tx, orgId, textOnly(next));
  }
  if ("fraud.provider" in settings && (!next["fraud.provider"] || next["fraud.provider"] === "none")) {
    await tx.update(shops).set({ fraudProvider: null, fraudAccountId: null }).where(eq(shops.orgId, orgId));
  }
  for (const id of ["signifyd", "nofraud"] as const) {
    if (id + ".environment" in settings || ("fraud.provider" in settings && next["fraud.provider"] === id)) {
      await bindFraudAccount(tx, orgId, id, textOnly(next));
    }
  }
  return { updated: Object.keys(settings) };
}

export async function applySecret(tx: Tx, orgId: string, params: Params, env?: NodeJS.ProcessEnv) {
  const { name, ref, destination: confirmed, destinationSettings, previousDestination } = params;
  if (typeof name !== "string" || !SECRET_FIELDS.has(name)) throw new UserError(400, "Unknown secret name", { field: "name" });
  refuseManagedKey(name);
  assertExperimentalSecretAllowed(name, env);
  if (typeof ref !== "string") throw new UserError(400, "Missing credential reference");
  const current = await lockSettings(tx, orgId);
  await lockSecretWrite(tx, orgId);
  if (destinationSettings === undefined) checkDestination(name, confirmed, textOnly(current));
  else if (!isDeepStrictEqual(previousDestination, secretDestination(name, textOnly(current))) || !isDeepStrictEqual(confirmed, proposedDestination(name, destinationSettings))) {
    throw new UserError(409, "Credential destination changed. Reload before saving.", { field: "destination" });
  }
  const [proposal] = await tx.select().from(shopSecretProposals).where(and(eq(shopSecretProposals.orgId, orgId), eq(shopSecretProposals.ref, ref), eq(shopSecretProposals.name, name)));
  if (!proposal) throw new UserError(409, "Secret proposal is unavailable");
  // Read the sealed replacement first. A move revokes every old credential and proposal under the shop lock.
  const updated = destinationSettings === undefined ? undefined : await applySettings(tx, orgId, object(destinationSettings, "destinationSettings"), env);
  const { ciphertext, keyId } = proposal;
  await tx.insert(shopSecrets).values({ orgId, name, ciphertext, keyId }).onConflictDoUpdate({ target: [shopSecrets.orgId, shopSecrets.name], set: { ciphertext, keyId } });
  await tx.delete(shopSecretProposals).where(and(eq(shopSecretProposals.orgId, orgId), eq(shopSecretProposals.ref, ref)));
  if (name === "signifyd.apiKey" || name === "nofraud.apiKey") {
    await bindFraudAccount(tx, orgId, name === "signifyd.apiKey" ? "signifyd" : "nofraud", textOnly(current));
  }
  if (name === "zonos.apiToken" && current["landedCost.provider"] === "zonos") await bindLandedCostAccount(tx, orgId, textOnly(current));
  if (name === "avalara.licenseKey" || name === "anrok.apiKey") {
    const settings = textOnly(current);
    if (name.startsWith(settings["tax.provider"] + ".")) await bindTaxAccount(tx, orgId, settings);
  }
  return { secret: { name, set: true }, updated };
}
