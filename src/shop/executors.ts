import { randomBytes, randomUUIDv7 } from "node:crypto";
import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { object, UserError, uuid, WriteError } from "../admin/input.ts";
import type { Write } from "../content/executors.ts";
import { withTx } from "../db/client.ts";
import { domainOwnerOrg } from "../db/preorg.ts";
import type { Tx } from "../db/client.ts";
import { orgs, outbox, shopDomains, shops, shopSettingsRows } from "../db/schema.ts";
import { createKey, hashKey, revokeConsoleKeys } from "../governance/keys.ts";
import type { ExecCtx, Executors } from "../governance/run.ts";
import { enqueueConnectDomains } from "../payments/connect-domains.ts";
import { queueEvent } from "../orders/common.ts";
import { applySecret, applySettings } from "./admin.ts";
import { shopCurrency } from "./currency.ts";
import { destroyShopDeks, rotateShopDek } from "./shop-keys.ts";
import { detailFields, detailsDigest, detailsInput, detailsVersion, recipientsDigest, requireRecipientDigest, withRecipientsDigest } from "./details.ts";
import { ignoredReason } from "./settings.ts";

import { PLATFORM_ORG } from "./platform-org.ts";

export { PLATFORM_ORG };

/** A DNS hostname of at least two labels, in lower-case ASCII: no scheme, port, path, credentials or IP address. Null when `value` is not one. */
export function dnsHostname(value: unknown): string | null {
  if (typeof value !== "string" || !value || /[\s/:@?#%\\]/.test(value)) return null;
  const host = domainToASCII(value).toLowerCase().replace(/\.$/, "");
  const labels = host.split(".");
  if (isIP(host) || host.length < 3 || host.length > 253 || labels.length < 2 || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return host;
}

/** The default suffix a new shop's permanent domain is minted under (`<handle>.myshopify.com`), the one Shopify's apps expect. */
export const DEFAULT_SHOP_DOMAIN_SUFFIX = "myshopify.com";

/**
 * The suffix a new shop's permanent domain is minted under: ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX (a DNS name an operator owns, so a hosted
 * installation can mint `<handle>.<its own zone>`), else myshopify.com. A set but invalid value fails closed rather than minting a wrong domain.
 */
export function canonicalShopDomainSuffix(env: Record<string, string | undefined> = process.env): string {
  const raw = env.ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX?.trim();
  if (!raw) return DEFAULT_SHOP_DOMAIN_SUFFIX;
  const suffix = dnsHostname(raw.replace(/^\./, ""));
  if (!suffix) throw new WriteError(409, "ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX is not a DNS name", [{ field: null, message: "The server's canonical shop domain suffix is not a DNS name", code: "NOT_CONFIGURED" }]);
  return suffix;
}

export function shopInput(body: Record<string, unknown>, env: Record<string, string | undefined> = process.env) {
  const { name, handle, currency = "USD", country = "US" } = body;
  if (typeof name !== "string" || !name.trim() || name.length > 200) throw new UserError(400, "Expected a shop name", { field: "name" });
  if (typeof handle !== "string" || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(handle) || handle.length > 100) throw new UserError(400, "Expected a lowercase shop handle", { field: "handle" });
  const code = shopCurrency(currency, "currency");
  if (typeof country !== "string" || !/^[A-Z]{2}$/.test(country)) throw new UserError(400, "Expected a two-letter country code", { field: "country" });
  // The permanent app-facing domain (GR-21). Named by the caller, or minted from the handle under the canonical suffix. It is decided when the request
  // is planned, so the ledger holds it and a held request runs with the domain it was approved with.
  const named = body.myshopifyDomain;
  let myshopifyDomain: string | null;
  if (named !== undefined && named !== null) {
    myshopifyDomain = dnsHostname(named);
    if (!myshopifyDomain) throw new UserError(400, "Expected a DNS hostname such as example.myshopify.com", { field: "myshopifyDomain" });
  } else {
    myshopifyDomain = dnsHostname(`${handle}.${canonicalShopDomainSuffix(env)}`);
    if (!myshopifyDomain) throw new UserError(400, "The handle is too long to name a domain; supply myshopifyDomain", { field: "myshopifyDomain" });
  }
  return { name: name.trim(), handle, currency: code, country, myshopifyDomain };
}

export function domainHost(value: unknown, reserved: string[] = []): string {
  const host = dnsHostname(value);
  if (typeof value === "string") rejectReserved(host ?? value.toLowerCase().replace(/\.$/, ""), reserved);
  if (!host) throw new UserError(400, "Expected a DNS hostname", { field: "host" });
  return host;
}

function rejectReserved(host: string, suffixes: string[]) {
  if (suffixes.some(suffix => host === suffix || host.endsWith("." + suffix))) {
    throw new UserError(400, "This domain is reserved", { field: "host", code: "RESERVED" });
  }
}

export function domainInput(body: Record<string, unknown>, env: Record<string, string | undefined> = process.env) {
  const reserved = ["localhost", "local", "internal", "invalid"];
  if (env.NODE_ENV === "production") reserved.push("test");
  for (const raw of env.ARCHWAY_RESERVED_DOMAIN_SUFFIXES?.split(",") ?? []) {
    if (!raw.trim()) continue;
    const suffix = dnsHostname("x." + raw.trim().replace(/^\./, ""));
    if (!suffix) throw new WriteError(409, "ARCHWAY_RESERVED_DOMAIN_SUFFIXES contains an invalid DNS suffix");
    reserved.push(suffix.slice(2));
  }
  const host = domainHost(body.host, reserved);
  if (typeof body.verified !== "boolean") throw new UserError(400, "Expected a verification flag", { field: "verified" });
  return { host, verified: body.verified };
}

export function requirePlatform(ctx: ExecCtx) {
  if (ctx.orgId !== PLATFORM_ORG || ctx.requester.id !== "platform-admin") throw new UserError(403, "Platform credential required");
}

/**
 * Serialises, until the transaction ends, every write that could bind `host` to a shop: a shop created with it as its permanent domain
 * (cm.shop.create) and a custom domain bound to it (cm.shop.domain_set). Each checks the other representation after taking it, so two concurrent
 * writers cannot both pass.
 */
const lockHost = (tx: Tx, host: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`cm.shop.host:${host}`}, 0))`);

async function queue(tx: Tx, orgId: string, topic: string, payload: unknown) {
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic, payload });
}

/**
 * The origin cm.shop.create seeds for a new shop whose permanent domain is under the deployment's canonical suffix, else null: a shop whose domain
 * is outside the suffix (the default myshopify.com, or an external one the caller named) keeps the empty settings row. The reserved-suffix check is
 * the same one cm.shop.domain_set enforces, so a host domain_set would refuse (localhost, local, internal, invalid, test in prod, and any suffix the
 * operator added through ARCHWAY_RESERVED_DOMAIN_SUFFIXES) is never auto-bound here either. A malformed canonical suffix or reserved-suffix env is a
 * WriteError(409) and propagates; a UserError from a reserved host means do not seed, do not bind.
 */
function hostedDefaultOrigin(domain: string, env: Record<string, string | undefined>): string | null {
  if (!env.ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX?.trim()) return null;
  const suffix = canonicalShopDomainSuffix(env);
  if (!domain.endsWith("." + suffix)) return null;
  try { domainInput({ host: domain, verified: true }, env); }
  catch (err) { if (err instanceof UserError) return null; throw err; }
  const origin = "https://" + domain;
  if (ignoredReason("urls.storefrontOrigin", origin) !== null) return null;
  return origin;
}

export function shopExecutors(write: Write, env: Record<string, string | undefined> = process.env): Executors {
  return {
    "cm.shop.details_update": write(200, async (tx, orgId, params) => {
      const patch = detailsInput(object(params.body, "body"));
      const expected = detailsVersion(params.expectedVersion);
      const expectedDigest = detailsDigest(params.expectedDigest);
      // A request that was held, or that reached the executor some other way, is held to the same rule as a new one: no recipient list is replaced blind.
      requireRecipientDigest(patch, expectedDigest);
      // The details row is locked before the version and the list are read, so two writers that read the same one cannot both pass. A request that was
      // held for approval is checked here too: it ends failed, with this message, when the details changed in the meantime.
      const [current] = await tx.select({ version: shops.detailsVersion, recipients: shops.staffNotificationAddresses }).from(shops).where(eq(shops.orgId, orgId)).for("update");
      if (!current) throw new UserError(404, "Shop not found");
      if (expected !== undefined && expected !== current.version) {
        throw new WriteError(409, `Version conflict. The shop details changed since this was requested. The current version is ${current.version}`);
      }
      if (expectedDigest !== undefined && expectedDigest !== recipientsDigest(orgId, current.recipients)) {
        throw new WriteError(409, "Version conflict. The staff notification recipients changed since this was requested. Reload the list to see the current one");
      }
      const address = patch.address == null ? patch.address : sql`coalesce(${shops.address}, '{}'::jsonb) || ${JSON.stringify(patch.address)}::jsonb`;
      // `detailsVersion` is the guard of the store details (General). A write that changes only the recipient list leaves it where it was, so it does not
      // make an open General form stale; the list has its own guard (the digest).
      const detailsTouched = Object.keys(patch).some((key) => key !== "staffNotificationAddresses");
      const [shop] = await tx.update(shops).set({ ...patch, address, version: sql`${shops.version} + 1`, ...(detailsTouched ? { detailsVersion: sql`${shops.detailsVersion} + 1` } : {}) })
        .where(eq(shops.orgId, orgId)).returning(detailFields);
      if (!shop) throw new UserError(404, "Shop not found");
      await queueEvent(tx, orgId, "shop/update", { name: shop.name, version: shop.version });
      return { shop: withRecipientsDigest(orgId, shop) };
    }),
    "cm.shop.settings_update": write(200, async (tx, orgId, p) => {
      const changed = await applySettings(tx, orgId, object(p.settings, "settings"));
      await queue(tx, orgId, "shop/update", changed);
      return changed;
    }),
    "cm.shop.secret_set": write(200, async (tx, orgId, p) => {
      const { secret, updated } = await applySecret(tx, orgId, p);
      if (updated) await queue(tx, orgId, "shop/update", updated);
      await queue(tx, orgId, "shop/secret_set", secret);
      return secret;
    }),
    "cm.shop.create": async (ctx, p) => {
      requirePlatform(ctx);
      const { db } = ctx;
      const input = shopInput(p, env);
      // When the deployment has its own canonical zone and this shop's permanent domain is a subdomain under it, the shop's URLs can be minted from
      // that domain: so the Storefront API, Settings > Domains and checkout links work the moment the shop is created, with no hand-run backfill of
      // base.cm__shop_settings. A shop whose permanent domain is not under the zone (an external one the caller named, or the default
      // myshopify.com) keeps the empty row, so self-hosted deployments and existing callers are unchanged. The decision is read from the executor's
      // current env, never from the request body: a caller that put seedHostedOrigin in the POST body cannot force seeding; a request held through
      // the ledger and a retried idempotency-key replay do not carry the field in `params`, so `paramsSha256` stays unchanged. If the suffix was
      // retired while a request was pending, not seeding and not binding a retired zone fails closed: the shop is still created, but with an empty
      // settings row and no verified shopDomains row.
      const origin = hostedDefaultOrigin(input.myshopifyDomain, env);
      const defaultSettings: Record<string, string> = origin !== null
        ? { "urls.publicUrl": origin, "urls.storefrontUrl": origin, "urls.storefrontOrigin": origin }
        : {};
      // The new shop's rows are tenant rows of the new org: the transaction is bound to it, not to the platform actor's org.
      const newId = randomUUIDv7();
      return withTx(db, async tx => {
        const storefrontToken = "cmpub_" + randomBytes(32).toString("base64url");
        const privateStorefrontToken = "cmpvt_" + randomBytes(32).toString("base64url");
        // A host another shop has bound as a custom domain (verified or pending, cm__domains) names that shop: it is never a new shop's permanent
        // domain. cm__domains is a tenant table and this transaction is bound to the new shop, so the owner is read through its lookup function.
        await lockHost(tx, input.myshopifyDomain);
        if (await domainOwnerOrg(tx, input.myshopifyDomain)) throw new UserError(409, "Shop domain is bound to a different shop", { field: "myshopifyDomain", code: "TAKEN" });
        await tx.insert(orgs).values({ id: newId, name: input.name });
        const made = await tx.insert(shops).values({ orgId: newId, ...input, storefrontTokenSha256: hashKey(storefrontToken), privateStorefrontTokenSha256: hashKey(privateStorefrontToken) }).onConflictDoNothing().returning({ orgId: shops.orgId });
        if (!made.length) {
          // The insert met a committed row with the same handle or the same permanent domain (shops are no tenant table, so both are visible).
          const [handleTaken] = await tx.select({ orgId: shops.orgId }).from(shops).where(eq(shops.handle, input.handle)).limit(1);
          if (handleTaken) throw new UserError(409, "Shop handle already exists", { field: "handle", code: "TAKEN" });
          throw new UserError(409, "Shop domain already exists", { field: "myshopifyDomain", code: "TAKEN" });
        }
        await tx.insert(shopSettingsRows).values({ orgId: newId, settings: defaultSettings });
        // The hosted permanent domain is this shop's own by construction: binding it verified here removes the self-CNAME placeholder from Settings >
        // Domains and lets host-routed endpoints answer at once, with no later cm.shop.domain_set round trip.
        if (origin !== null) await tx.insert(shopDomains).values({ orgId: newId, host: input.myshopifyDomain, verified: true });
        const staff = await createKey(tx, { orgId: newId, kind: "person", role: "owner", display: "Shop owner" });
        await queue(tx, newId, "shop/create", { orgId: newId, handle: input.handle });
        return { status: 201, body: { orgId: newId, ...input }, once: { staffKey: staff.key, storefrontToken, privateStorefrontToken } };
      }, { orgId: newId });
    },
    "cm.shop.domain_set": async (ctx, p) => {
      requirePlatform(ctx);
      const target = uuid(p.orgId, "orgId");
      const domain = domainInput(p, env);
      await withTx(ctx.db, async tx => {
        const [shop] = await tx.select({ myshopifyDomain: shops.myshopifyDomain }).from(shops)
          .where(and(eq(shops.orgId, target), isNull(shops.disabledAt))).for("share");
        if (!shop) throw new UserError(404, "Active shop not found");
        if (domain.host !== shop.myshopifyDomain && env.ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX?.trim()) {
          rejectReserved(domain.host, [canonicalShopDomainSuffix(env)]);
        }
        await lockHost(tx, domain.host);
        const owned = and(eq(shopDomains.orgId, target), eq(shopDomains.host, domain.host));
        const taken = () => new UserError(409, "Domain is bound to a different shop", { field: "host", code: "TAKEN" });
        // Another shop's permanent domain (db/0844) names that shop to its apps (src/apps/store.ts platformRequestShop): never a second shop's host.
        if ((await tx.select({ orgId: shops.orgId }).from(shops).where(and(eq(shops.myshopifyDomain, domain.host), ne(shops.orgId, target))).limit(1)).length) throw taken();
        // Under row-level security another shop's row for this host is hidden, and the upsert's conflict on it is refused (42501) rather
        // than skipped: that refusal means the same as the empty result below. A savepoint keeps the transaction usable.
        const changed = await tx.transaction((sp) => sp.insert(shopDomains).values({ orgId: target, ...domain }).onConflictDoUpdate({
          target: shopDomains.host, set: { verified: domain.verified },
          setWhere: and(eq(shopDomains.orgId, target), ne(shopDomains.verified, domain.verified)),
        }).returning({ host: shopDomains.host })).catch((error: { cause?: { code?: string } }) => {
          if (error?.cause?.code === "42501") throw taken();
          throw error;
        });
        if (changed.length) {
          await queue(tx, target, "shop/domain_set", domain);
          await enqueueConnectDomains(tx, target, domain.host);
        }
        else if (!(await tx.select({ host: shopDomains.host }).from(shopDomains).where(owned)).length) {
          throw taken();
        }
      }, { orgId: target });
      return { status: 200, body: { orgId: target, ...domain } };
    },
    "cm.shop.domain_remove": async (ctx, p) => {
      requirePlatform(ctx);
      const target = uuid(p.orgId, "orgId");
      const host = domainHost(p.host);
      return withTx(ctx.db, async tx => {
        await lockHost(tx, host);
        const [deleted] = await tx.delete(shopDomains)
          .where(and(eq(shopDomains.orgId, target), eq(shopDomains.host, host)))
          .returning({ host: shopDomains.host });
        if (deleted) {
          await queue(tx, target, "shop/domain_remove", { host });
          await enqueueConnectDomains(tx, target, host);
        }
        return { status: 200, body: { orgId: target, host, removed: !!deleted } };
      }, { orgId: target });
    },
    "cm.shop.disable": async (ctx, p) => {
      requirePlatform(ctx);
      const { db } = ctx;
      const target = uuid(p.orgId, "orgId");
      await withTx(db, async tx => {
        const now = new Date();
        const changed = await tx.update(shops).set({ disabledAt: now }).where(and(eq(shops.orgId, target), isNull(shops.disabledAt))).returning({ orgId: shops.orgId });
        if (changed.length) await queue(tx, target, "shop/disable", { orgId: target });
        else if (!(await tx.select({ orgId: shops.orgId }).from(shops).where(eq(shops.orgId, target))).length) throw new UserError(404, "Shop not found");
        // Sessions the Console exchange opened end with the shop (they would outlive it until they expire otherwise). Staff keys are left alone.
        await revokeConsoleKeys(tx, target, now);
      }, { orgId: target });
      return { status: 200, body: { orgId: target, disabled: true } };
    },
    "cm.shop.key_rotate": async (ctx, p) => {
      requirePlatform(ctx);
      const target = uuid(p.orgId, "orgId");
      return withTx(ctx.db, async tx => {
        const [shop] = await tx.select({ orgId: shops.orgId }).from(shops).where(and(eq(shops.orgId, target), isNull(shops.disabledAt))).for("share");
        if (!shop) throw new UserError(404, "Active shop not found");
        const key = await rotateShopDek(tx, target);
        await queue(tx, target, "shop/key_rotate", { orgId: target, ...key });
        return { status: 200, body: { orgId: target, ...key } };
      }, { orgId: target });
    },
    "cm.shop.keys_destroy": async (ctx, p) => {
      requirePlatform(ctx);
      const target = uuid(p.orgId, "orgId");
      return withTx(ctx.db, async tx => {
        // Destroying a live shop's keys would take every credential it runs on: the shop is disabled first, and stays so while this runs.
        const [shop] = await tx.select({ disabledAt: shops.disabledAt }).from(shops).where(eq(shops.orgId, target)).for("share");
        if (!shop) throw new UserError(404, "Shop not found");
        if (!shop.disabledAt) throw new UserError(409, "Shop must be disabled before destroying encryption keys", { code: "SHOP_ACTIVE" });
        const { destroyedCount } = await destroyShopDeks(tx, target);
        await queue(tx, target, "shop/keys_destroy", { orgId: target, destroyedCount });
        return { status: 200, body: { orgId: target, destroyedCount } };
      }, { orgId: target });
    },
  };
}
