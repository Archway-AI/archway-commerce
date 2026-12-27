// What an app is, in rows: the app, its one live installation, its tokens, and the one-time codes OAuth hands out. These functions run inside a
// governed action's transaction (executors.ts) or read for a route; none of them decides who may ask (the planners and governance do).
//
//   custom app   an owner makes it in the admin and installs it at once; the install reveals one offline token, once.
//   oauth app    a developer's app. A merchant installs it through /admin/oauth/authorize; the token is handed over by /admin/oauth/access_token.
//
// Installing again with more scopes is Shopify's "scope change": the grant widens, the app is told with app/scopes_update, and only a person
// can approve it (the consent screen). Uninstalling ends the tokens, ends the app's webhook subscriptions and tells the app with app/uninstalled.
import { createHash, randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { allocateLegacyIds } from "../admin/catalog.ts";
import { UserError } from "../admin/input.ts";
import { withTx, type Db, type Tx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { appClientOrg, appTokenOrg, domainShop } from "../db/preorg.ts";
import { appAuthCodes, appInstallations, appTokens, apps, customPixels, metafieldDefinitions, outbox, platformApps, shopFunctions, shops, webhookSubscriptions } from "../db/schema.ts";
import { COMPLIANCE_TOPICS } from "../events/shopify/topics.ts";
import { setNoPersonalData } from "../events/webhooks.ts";
import { inboundGid, gid } from "../format.ts";
import { retireValidations } from "../functions/validations.ts";
import { retireDeliveryCustomizations } from "../functions/delivery-customizations.ts";
import { retirePaymentCustomizations } from "../functions/payment-customizations.ts";
import { revokeCartTransform } from "../functions/cart-transforms.ts";
import { personById } from "../governance/keys.ts";
import { readCheckoutBlocks, saveCheckoutBlocks } from "../shop/checkout-blocks.ts";
import { complianceInput } from "./compliance.ts";
import type { ComplianceUrls } from "./compliance.ts";
import { expand, InvalidScope, parseScopes, topicAlso, topicNeeds, userCeiling } from "./scopes.ts";
import { hashToken, newAuthCode, newClientId, newRefreshToken, newToken, safeEqual } from "./secrets.ts";
import type { TokenKind } from "./secrets.ts";

export type AppRow = typeof apps.$inferSelect;
export type InstallationRow = typeof appInstallations.$inferSelect;
/** The platform app a shop's row installs (GR-19, db/0846): its OAuth identity and the version its one shared client secret is derived at. */
export type PlatformLink = { id: string; handle: string; clientId: string; secretVersion: number; disabledAt: Date | null };
/**
 * A shop's app as an app sees it. For a row that installs a platform app, `clientId`, the redirect addresses and the requested scopes are the
 * platform app's (the row's own client id is internal and never leaves the engine), and `platform` says whose secret signs for it.
 */
export type ResolvedApp = AppRow & { platform: PlatformLink | null };

export const MAX_APPS = 100;
export const AUTH_CODE_TTL_MS = 10 * 60_000;
/** Shopify's online tokens last 24 hours. */
export const ONLINE_TOKEN_TTL_S = 24 * 3600;

const notFound = (what: string) => new UserError(404, `${what} not found`, { code: "NOT_FOUND" });
const bad = (field: string, message: string) => new UserError(400, message, { field, code: "INVALID" });

export const appGid = (row: Pick<AppRow, "legacyId">) => gid("App", row.legacyId);
export const installationGid = (row: Pick<InstallationRow, "legacyId">) => gid("AppInstallation", row.legacyId);

// ---- input --------------------------------------------------------------------------------------

export type AppInput = { title?: string; kind?: "custom" | "oauth"; appUrl?: string | null; developerName?: string | null; redirectUrls?: string[]; scopes?: string[]; complianceUrls?: ComplianceUrls };

const slug = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "app";

/** A redirect address OAuth may send the merchant to: https (http only for a loopback developer machine), no fragment, no credentials. */
export function checkRedirectUrl(value: unknown, allowInsecure = false): string {
  if (typeof value !== "string" || !value.trim() || value.length > 2048) throw bad("redirectUrls", "A redirect URL is required");
  let url: URL;
  try { url = new URL(value); } catch { throw bad("redirectUrls", "A redirect URL is not a URL"); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (loopback || allowInsecure))) throw bad("redirectUrls", "A redirect URL must be https");
  if (url.username || url.password || url.hash) throw bad("redirectUrls", "A redirect URL may not carry credentials or a fragment");
  return url.toString();
}

export function appInput(body: Record<string, unknown>, opts: { create: boolean; allowInsecure?: boolean }): AppInput {
  const out: AppInput = {};
  if (body.title !== undefined || opts.create) {
    if (typeof body.title !== "string" || !body.title.trim() || body.title.length > 200) throw bad("title", "Expected an app name of 1 to 200 characters");
    out.title = body.title.trim();
  }
  if (body.kind !== undefined || opts.create) {
    const kind = body.kind ?? "custom";
    if (kind !== "custom" && kind !== "oauth") throw bad("kind", "kind must be custom or oauth");
    if (!opts.create && body.kind !== undefined) throw bad("kind", "An app's kind cannot change");
    out.kind = kind;
  }
  for (const f of ["appUrl", "developerName"] as const) {
    if (body[f] === undefined) continue;
    if (body[f] !== null && (typeof body[f] !== "string" || (body[f] as string).length > 500)) throw bad(f, `${f} must be text of at most 500 characters`);
    out[f] = (body[f] as string | null) || null;
  }
  if (out.appUrl) { try { if (!/^https?:$/.test(new URL(out.appUrl).protocol)) throw new Error("scheme"); } catch { throw bad("appUrl", "appUrl must be an http or https URL"); } }
  if (body.redirectUrls !== undefined) {
    if (!Array.isArray(body.redirectUrls) || body.redirectUrls.length > 20) throw bad("redirectUrls", "redirectUrls must be a list of at most 20 addresses");
    out.redirectUrls = [...new Set(body.redirectUrls.map((u) => checkRedirectUrl(u, opts.allowInsecure)))];
  }
  if (body.scopes !== undefined) out.scopes = scopesInput(body.scopes, "scopes");
  if (body.complianceUrls !== undefined) out.complianceUrls = complianceInput(body.complianceUrls, opts.allowInsecure ?? false);
  return out;
}

/** The scopes an install grants: what the platform app asks for, or a subset of it named by the request. */
export function grantedScopes(app: Pick<AppRow, "requestedScopes">, asked: unknown): string[] {
  if (asked === undefined || asked === null) return app.requestedScopes;
  const scopes = scopesInput(asked, "scopes");
  const extra = scopes.filter((s) => !app.requestedScopes.includes(s));
  if (extra.length) throw new UserError(400, `The platform app does not ask for ${extra.join(", ")}`, { field: "scopes", code: "invalid_scope" });
  return scopes;
}

export function scopesInput(value: unknown, field: string): string[] {
  try { return parseScopes(value); } catch (error) {
    if (error instanceof InvalidScope) throw new UserError(400, error.message, { field, code: "invalid_scope" });
    throw error;
  }
}

/**
 * A shop's row that installs a platform app (GR-19) is the platform's: its client secret is shared by every shop that installed the app, so a shop
 * owner may neither read it nor rotate it, nor change the addresses and scopes the platform registered. One merchant must never be able to sign
 * requests or webhooks as the app for another merchant.
 */
export const platformManaged = (row: { platformAppId: string | null }, what: string) => {
  if (row.platformAppId) throw new UserError(403, `This app is managed by the platform; its ${what} cannot be read or changed here`, { code: "PLATFORM_MANAGED" });
};

// ---- reads ------------------------------------------------------------------------------------------

export async function findApp(db: Db | Tx, orgId: string, ref: string): Promise<AppRow | undefined> {
  const numeric = /^gid:\/\/shopify\/App\/(\d+)$/.exec(inboundGid(ref))?.[1] ?? (/^\d{1,18}$/.test(ref) ? ref : undefined);
  const isUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(ref);
  if (!numeric && !isUuid) return undefined;
  const [row] = await withOrg(orgId, () => db.select().from(apps).where(and(eq(apps.orgId, orgId), numeric ? eq(apps.legacyId, BigInt(numeric)) : eq(apps.id, ref.toLowerCase()))));
  return row;
}

/** Where a request that names an app by client id says it is for: the host it was sent to, and the `shop` it names (an app's OAuth parameter). */
export type ShopHint = { host?: string | null; shop?: string | null };

/**
 * The app with this client id. A shop's own app's client id names its shop. A platform app's client id is shared by every shop that installed it,
 * so the shop comes from the request (platformRequestShop): its installation there, or nothing.
 */
export async function findAppByClientId(db: Db | Tx, clientId: unknown, hint: ShopHint = {}): Promise<ResolvedApp | undefined> {
  if (typeof clientId !== "string" || !/^[0-9a-f]{32}$/.test(clientId)) return undefined;
  const orgId = await appClientOrg(db, clientId);
  if (orgId) {
    const [row] = await withOrg(orgId, () => db.select().from(apps).where(and(eq(apps.orgId, orgId), eq(apps.clientId, clientId))));
    return row && { ...row, platform: null };
  }
  const [platform] = await db.select().from(platformApps).where(eq(platformApps.clientId, clientId));
  if (!platform) return undefined;
  const shop = await platformRequestShop(db, hint);
  if (!shop) return undefined;
  const [row] = await withOrg(shop, () => db.select().from(apps).where(and(eq(apps.orgId, shop), eq(apps.platformAppId, platform.id))));
  return row && asPlatformApp(row, platform);
}

/** A shop's row that installs `platform`, as an app sees it (ResolvedApp). */
export function asPlatformApp(row: AppRow, platform: typeof platformApps.$inferSelect): ResolvedApp {
  return {
    ...row, clientId: platform.clientId, redirectUrls: platform.redirectUrls, requestedScopes: platform.requestedScopes,
    platform: { id: platform.id, handle: platform.handle, clientId: platform.clientId, secretVersion: platform.secretVersion, disabledAt: platform.disabledAt },
  };
}

/** The platform app a shop's row installs, or null for the shop's own app. */
export async function platformLinkOf(db: Db | Tx, row: Pick<AppRow, "platformAppId">): Promise<PlatformLink | null> {
  if (!row.platformAppId) return null;
  const [p] = await db.select({ id: platformApps.id, handle: platformApps.handle, clientId: platformApps.clientId, secretVersion: platformApps.secretVersion, disabledAt: platformApps.disabledAt })
    .from(platformApps).where(eq(platformApps.id, row.platformAppId));
  return p ?? null;
}

/**
 * The active shop a platform app's request is for: the shop whose verified custom domain or permanent domain (db/0844) is the host the request was
 * sent to (Shopify's apps send the token request to https://{shop}/admin/oauth/access_token), and the shop whose permanent domain is `shop`. When
 * both name a shop they must name the same one. Shops are no tenant table, so this reads with no shop bound.
 */
export async function platformRequestShop(db: Db | Tx, hint: ShopHint): Promise<string | undefined> {
  const byDomain = async (name: string | null | undefined) => {
    const domain = typeof name === "string" ? name.trim().toLowerCase().replace(/\.$/, "") : "";
    if (!domain || domain.length > 253) return undefined;
    const [row] = await db.select({ orgId: shops.orgId }).from(shops).where(and(eq(shops.myshopifyDomain, domain), isNull(shops.disabledAt)));
    return row?.orgId;
  };
  let fromHost: string | undefined;
  if (hint.host) {
    const custom = await domainShop(db, hint.host.toLowerCase());
    fromHost = custom ? (custom.disabledAt ? undefined : custom.orgId) : await byDomain(hint.host);
  }
  const fromShop = await byDomain(hint.shop);
  if (fromHost && fromShop && fromHost !== fromShop) return undefined;
  return fromShop ?? fromHost;
}

export async function liveInstallation(db: Db | Tx, orgId: string, appId: string): Promise<InstallationRow | undefined> {
  const [row] = await withOrg(orgId, () => db.select().from(appInstallations).where(and(eq(appInstallations.orgId, orgId), eq(appInstallations.appId, appId), isNull(appInstallations.uninstalledAt))));
  return row;
}

export type OwnedResourceCounts = {
  functions: number;
  pixels: number;
  checkoutBlocks: number;
  metafieldDefinitions: number;
};

const emptyOwnedCounts = (): OwnedResourceCounts => ({ functions: 0, pixels: 0, checkoutBlocks: 0, metafieldDefinitions: 0 });

async function ownedCountsForOrg(db: Db | Tx, orgId: string): Promise<Map<string, OwnedResourceCounts>> {
  const map = new Map<string, OwnedResourceCounts>();
  const ensure = (appId: string) => {
    let entry = map.get(appId);
    if (!entry) {
      entry = emptyOwnedCounts();
      map.set(appId, entry);
    }
    return entry;
  };
  const [fnRows, pxRows, mfRows, blocks] = await withOrg(orgId, () => Promise.all([
    db.select({ appId: shopFunctions.appId }).from(shopFunctions).where(and(eq(shopFunctions.orgId, orgId), isNotNull(shopFunctions.appId))),
    db.select({ appId: customPixels.appId }).from(customPixels).where(and(eq(customPixels.orgId, orgId), isNotNull(customPixels.appId))),
    db.select({ appId: metafieldDefinitions.appId }).from(metafieldDefinitions).where(and(eq(metafieldDefinitions.orgId, orgId), isNotNull(metafieldDefinitions.appId))),
    readCheckoutBlocks(db, orgId),
  ]));
  for (const r of fnRows) if (r.appId) ensure(r.appId).functions++;
  for (const r of pxRows) if (r.appId) ensure(r.appId).pixels++;
  for (const r of mfRows) if (r.appId) ensure(r.appId).metafieldDefinitions++;
  for (const b of blocks.blocks) {
    if ("appId" in b && b.appId) ensure(b.appId).checkoutBlocks++;
  }
  return map;
}

/** An app as the admin shows it: no secret, the live installation's scopes, its tokens by label and date. A platform app's row shows the platform's client id. */
export async function appView(db: Db | Tx, row: AppRow, preloadedOwned?: OwnedResourceCounts) {
  const platform = await platformLinkOf(db, row);
  const installation = await liveInstallation(db, row.orgId, row.id);
  const tokens = installation ? await withOrg(row.orgId, () => db.select().from(appTokens).where(and(eq(appTokens.orgId, row.orgId), eq(appTokens.installationId, installation.id), isNull(appTokens.revokedAt))).orderBy(asc(appTokens.createdAt))) : [];
  const ownedResources = preloadedOwned ?? ((await ownedCountsForOrg(db, row.orgId)).get(row.id) ?? emptyOwnedCounts());
  const source = row.sourceKind ? {
    kind: row.sourceKind,
    spec: row.sourceSpec,
    repo: row.sourceRepo,
    ref: row.sourceRef,
    pinnedSha: row.sourcePinnedSha,
    manifestSha256: row.sourceManifestSha256,
    version: row.sourceVersion,
    syncedAt: row.sourceSyncedAt?.toISOString() ?? null,
  } : null;
  return {
    id: row.id, appId: appGid(row), kind: row.kind, title: row.title, handle: row.handle, clientId: platform?.clientId ?? row.clientId, appUrl: row.appUrl, developerName: row.developerName,
    platformApp: platform ? { handle: platform.handle } : null,
    source,
    ownedResources,
    redirectUrls: row.redirectUrls, requestedScopes: row.requestedScopes, complianceUrls: (row.complianceUrls ?? {}) as ComplianceUrls, version: row.version, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    installation: installation ? {
      id: installation.id, installationId: installationGid(installation), grantedScopes: installation.grantedScopes, installedBy: installation.installedBy,
      installedAt: installation.installedAt.toISOString(),
      tokens: tokens.map((t) => ({ id: t.id, kind: t.kind, label: t.label, createdAt: t.createdAt.toISOString(), expiresAt: t.expiresAt?.toISOString() ?? null, user: (t.associatedUser as { first_name?: string } | null)?.first_name ?? null })),
    } : null,
  };
}

export function listApps(db: Db, orgId: string) {
  return withOrg(orgId, async () => {
    const [rows, ownedByApp] = await Promise.all([
      db.select().from(apps).where(eq(apps.orgId, orgId)).orderBy(asc(apps.createdAt), asc(apps.id)),
      ownedCountsForOrg(db, orgId),
    ]);
    return Promise.all(rows.map((r) => appView(db, r, ownedByApp.get(r.id) ?? emptyOwnedCounts())));
  });
}

// ---- writes -----------------------------------------------------------------------------------------

const queue = (tx: Tx, orgId: string, topic: string, payload: unknown, audienceInstallationId?: string) =>
  tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic, payload, ...(audienceInstallationId ? { audienceInstallationId } : {}) });

const appPayload = (r: AppRow) => ({ id: appGid(r), title: r.title, handle: r.handle, kind: r.kind, client_id: r.clientId });

export async function createApp(tx: Tx, orgId: string, input: AppInput, createdBy: string) {
  const [shop] = await tx.select({ id: shops.orgId }).from(shops).where(eq(shops.orgId, orgId)).for("update");
  if (!shop) throw notFound("Shop");
  const existing = await tx.select({ handle: apps.handle }).from(apps).where(eq(apps.orgId, orgId));
  if (existing.length >= MAX_APPS) throw new UserError(409, `A shop may have at most ${MAX_APPS} apps`, { code: "LIMIT" });
  let handle = slug(input.title!);
  for (let n = 2; existing.some((e) => e.handle === handle); n++) handle = `${slug(input.title!)}-${n}`;
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const [row] = await tx.insert(apps).values({
    orgId, id: randomUUIDv7(), legacyId, kind: input.kind!, title: input.title!, handle, clientId: newClientId(), requestedScopes: input.scopes ?? [], redirectUrls: input.redirectUrls ?? [],
    appUrl: input.appUrl ?? null, developerName: input.developerName ?? null, complianceUrls: input.complianceUrls ?? {}, createdBy,
  }).returning();
  await queue(tx, orgId, "app/create", appPayload(row));
  return row;
}

export async function lockApp(tx: Tx, orgId: string, ref: string): Promise<AppRow> {
  const found = await findApp(tx, orgId, ref);
  if (!found) throw notFound("App");
  const [row] = await tx.select().from(apps).where(and(eq(apps.orgId, orgId), eq(apps.id, found.id))).for("update");
  return row;
}

export async function updateApp(tx: Tx, orgId: string, ref: string, expectedVersion: number, input: AppInput) {
  const row = await lockApp(tx, orgId, ref);
  if (row.version !== expectedVersion) throw new UserError(409, "This item changed since you opened it", { code: "STALE_VERSION" });
  const [next] = await tx.update(apps).set({
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.appUrl !== undefined ? { appUrl: input.appUrl } : {}),
    ...(input.developerName !== undefined ? { developerName: input.developerName } : {}),
    ...(input.redirectUrls !== undefined ? { redirectUrls: input.redirectUrls } : {}),
    ...(input.scopes !== undefined ? { requestedScopes: input.scopes } : {}),
    ...(input.complianceUrls !== undefined ? { complianceUrls: input.complianceUrls } : {}),
    version: sql`${apps.version} + 1`, updatedAt: sql`now()`,
  }).where(and(eq(apps.orgId, orgId), eq(apps.id, row.id))).returning();
  await queue(tx, orgId, "app/update", appPayload(next));
  return next;
}

/** `rotate_secret`: the next client secret is the same derivation at the next version; the old one stops working at once. */
export async function rotateSecret(tx: Tx, orgId: string, ref: string, expectedVersion: number) {
  const row = await lockApp(tx, orgId, ref);
  if (row.version !== expectedVersion) throw new UserError(409, "This item changed since you opened it", { code: "STALE_VERSION" });
  const [next] = await tx.update(apps).set({ secretVersion: sql`${apps.secretVersion} + 1`, version: sql`${apps.version} + 1`, updatedAt: sql`now()` })
    .where(and(eq(apps.orgId, orgId), eq(apps.id, row.id))).returning();
  await queue(tx, orgId, "app/rotate_secret", appPayload(next));
  return next;
}

export type Installer = { display: string; keyId: string | null };

/**
 * Grants `scopes` to the app. A first install makes the installation (and, for a custom app, its one offline token, returned once). An install of
 * an installed app widens or replaces the grant: `merge` keeps what was granted (OAuth re-consent), without it the list is exact (an owner editing a
 * custom app). A change of scopes queues app/scopes_update for that app alone.
 */
export async function installApp(tx: Tx, orgId: string, ref: string, scopes: string[], who: Installer, opts: { merge: boolean; token?: boolean; platformScopes?: string[] }) {
  const app = await lockApp(tx, orgId, ref);
  const have = await liveInstallation(tx, orgId, app.id);
  // A platform registration can change independently of the shop's cached copy, including narrowing to no scopes.
  const wanted = scopes.length ? scopes : opts.platformScopes ?? app.requestedScopes;
  if (!have) {
    const [legacyId] = await allocateLegacyIds(tx, orgId);
    const [installation] = await tx.insert(appInstallations).values({
      orgId, id: randomUUIDv7(), legacyId, appId: app.id, grantedScopes: wanted, installedBy: who.display, installedByKey: who.keyId,
    }).returning();
    const platform = await platformLinkOf(tx, app);
    await queue(tx, orgId, "app/install", { ...appPayload(platform ? { ...app, clientId: platform.clientId } : app), installation_id: installationGid(installation), scopes: wanted });
    const token = app.kind === "custom" || opts.token ? await issueToken(tx, orgId, installation.id, "offline", { label: "Admin API access token" }) : undefined;
    return { app, installation, token, created: true };
  }
  const { platformScopes } = opts;
  const retained = platformScopes ? have.grantedScopes.filter(s => platformScopes.includes(s)) : have.grantedScopes;
  const next = opts.merge ? [...new Set([...retained, ...wanted])] : wanted;
  const changed = next.length !== have.grantedScopes.length || next.some((s) => !have.grantedScopes.includes(s));
  if (!changed) return { app, installation: have, token: undefined, created: false };
  const [installation] = await tx.update(appInstallations).set({ grantedScopes: next }).where(and(eq(appInstallations.orgId, orgId), eq(appInstallations.id, have.id))).returning();
  await queue(tx, orgId, "app/scopes_update", { id: installationGid(installation), previous: have.grantedScopes, current: next, updated_at: new Date().toISOString() }, installation.id);
  // Narrowing the grant ends the subscriptions the app may no longer hold.
  const effective = expand(next);
  if (have.grantedScopes.includes("write_validations") && !effective.has("write_validations")) {
    await retireValidations(tx, orgId, { appId: app.id, installationId: have.id }, false);
  }
  if (have.grantedScopes.includes("write_delivery_customizations") && !effective.has("write_delivery_customizations")) {
    await retireDeliveryCustomizations(tx, orgId, { appId: app.id, installationId: have.id }, false);
  }
  if (have.grantedScopes.includes("write_payment_customizations") && !effective.has("write_payment_customizations")) {
    await retirePaymentCustomizations(tx, orgId, { appId: app.id, installationId: have.id }, false);
  }
  if (have.grantedScopes.includes("write_cart_transforms") && !effective.has("write_cart_transforms")) {
    await revokeCartTransform(tx, orgId, { appId: app.id, installationId: have.id });
  }
  const mine = await tx.select({ id: webhookSubscriptions.id, legacyId: webhookSubscriptions.legacyId, topic: webhookSubscriptions.topic, callbackUrl: webhookSubscriptions.callbackUrl }).from(webhookSubscriptions)
    .where(and(eq(webhookSubscriptions.orgId, orgId), eq(webhookSubscriptions.installationId, installation.id)));
  for (const s of mine) {
    const need = topicNeeds(s.topic);
    const keep = need !== null && (need.length === 0 || need.some((h) => effective.has(h))) && topicAlso(s.topic).every((h) => effective.has(h));
    if (!keep) {
      await tx.delete(webhookSubscriptions).where(and(eq(webhookSubscriptions.orgId, orgId), eq(webhookSubscriptions.id, s.id)));
      await queue(tx, orgId, "webhook_subscriptions/delete", { id: gid("WebhookSubscription", s.legacyId), topic: s.topic, callbackUrl: s.callbackUrl });
    } else if (!effective.has("read_customers") && !(COMPLIANCE_TOPICS as readonly string[]).includes(s.topic)) {
      // (A compliance notice stays personal whatever the scope: it exists to tell the app whose data to hand over or delete, see compliance.ts.)
      // It stays, but the app may no longer read customers' personal data: every body from now on has the personal fields emptied, and a body already stored (a retry would send it again) is dropped.
      await setNoPersonalData(tx, orgId, s.id);
    }
  }
  return { app, installation, token: undefined, created: false };
}

/** Ends the live installation: its tokens, its subscriptions (the one that carries app/uninstalled stays until that delivery ends), and tells the app. */
export async function uninstallApp(tx: Tx, orgId: string, ref: string, shopPayload: () => Promise<Record<string, unknown>>) {
  const app = await lockApp(tx, orgId, ref);
  const installation = await liveInstallation(tx, orgId, app.id);
  if (!installation) throw new UserError(409, "The app is not installed", { code: "NOT_INSTALLED" });
  const now = new Date();
  await tx.update(appInstallations).set({ uninstalledAt: now }).where(and(eq(appInstallations.orgId, orgId), eq(appInstallations.id, installation.id)));
  await tx.update(appTokens).set({ revokedAt: now }).where(and(eq(appTokens.orgId, orgId), eq(appTokens.installationId, installation.id), isNull(appTokens.revokedAt)));
  // A code issued before the uninstall must not be redeemed against the next installation.
  await tx.update(appAuthCodes).set({ usedAt: now }).where(and(eq(appAuthCodes.orgId, orgId), eq(appAuthCodes.appId, app.id), isNull(appAuthCodes.usedAt)));
  const mine = and(eq(webhookSubscriptions.orgId, orgId), eq(webhookSubscriptions.installationId, installation.id));
  // app/uninstalled and shop/redact (48 hours later) are still owed to the app; every other subscription ends now.
  await tx.update(webhookSubscriptions).set({ retireAfterDelivery: true }).where(and(mine, inArray(webhookSubscriptions.topic, ["app/uninstalled", "shop/redact"])));
  const gone = await tx.delete(webhookSubscriptions).where(and(mine, sql`${webhookSubscriptions.topic} not in ('app/uninstalled', 'shop/redact')`)).returning({ id: webhookSubscriptions.id, legacyId: webhookSubscriptions.legacyId, topic: webhookSubscriptions.topic, callbackUrl: webhookSubscriptions.callbackUrl });
  for (const s of gone) await queue(tx, orgId, "webhook_subscriptions/delete", { id: gid("WebhookSubscription", s.legacyId), topic: s.topic, callbackUrl: s.callbackUrl });
  // Cascade-remove resources owned by this app (db/0900): Wasm functions, custom pixels, checkout blocks, and metafield definitions.
  // Merchant-owned resources (app_id IS NULL or checkout blocks without appId === app.id) are left untouched.
  await retireDeliveryCustomizations(tx, orgId, { appId: app.id, installationId: installation.id }, true);
  await retirePaymentCustomizations(tx, orgId, { appId: app.id, installationId: installation.id }, true);
  await retireValidations(tx, orgId, { appId: app.id, installationId: installation.id }, true);
  const removedFunctions = await tx
    .delete(shopFunctions)
    .where(and(eq(shopFunctions.orgId, orgId), eq(shopFunctions.appId, app.id)))
    .returning({ id: shopFunctions.id, deliveryInstallationId: shopFunctions.deliveryInstallationId, paymentInstallationId: shopFunctions.paymentInstallationId, validationInstallationId: shopFunctions.validationInstallationId, handle: shopFunctions.handle, title: shopFunctions.title, apiType: shopFunctions.apiType, apiVersion: shopFunctions.apiVersion, target: shopFunctions.target, wasmSha256: shopFunctions.wasmSha256, wasmSizeBytes: shopFunctions.wasmSizeBytes, discountClasses: shopFunctions.discountClasses, version: shopFunctions.version });
  for (const { deliveryInstallationId, paymentInstallationId, validationInstallationId, ...fn } of removedFunctions) {
    await queue(tx, orgId, "functions/update", { ...fn, enabled: false, startsAt: null, endsAt: null, updatedAt: now.toISOString() }, deliveryInstallationId ?? paymentInstallationId ?? validationInstallationId ?? undefined);
  }
  const removedPixels = await tx
    .delete(customPixels)
    .where(and(eq(customPixels.orgId, orgId), eq(customPixels.appId, app.id)))
    .returning({ id: customPixels.id });
  if (removedPixels.length > 0) {
    await queue(tx, orgId, "shop/update", { changed: ["customPixels"] });
  }
  const currentBlocks = await readCheckoutBlocks(tx, orgId);
  const keptBlocks = currentBlocks.blocks.filter((b) => !("appId" in b && b.appId === app.id));
  const removedCheckoutBlocks = currentBlocks.blocks.length - keptBlocks.length;
  if (removedCheckoutBlocks > 0) {
    await saveCheckoutBlocks(tx, orgId, keptBlocks);
  }
  const removedMetafieldDefinitions = await tx
    .delete(metafieldDefinitions)
    .where(and(eq(metafieldDefinitions.orgId, orgId), eq(metafieldDefinitions.appId, app.id)))
    .returning({ id: metafieldDefinitions.id });
  const shop = await shopPayload();
  await queue(tx, orgId, "app/uninstalled", shop, installation.id);
  await queue(tx, orgId, "shop/redact", shop, installation.id);
  return {
    app,
    installation,
    subscriptionsEnded: gone.length,
    removedFunctions: removedFunctions.length,
    removedPixels: removedPixels.length,
    removedCheckoutBlocks,
    removedMetafieldDefinitions: removedMetafieldDefinitions.length,
  };
}

// ---- tokens -------------------------------------------------------------------------------------------

export type AssociatedUser = { id: number; first_name: string; last_name: string; email: string; email_verified: boolean; account_owner: boolean; locale: string; collaborator: boolean };

/** Shopify's numeric user id, from the person's key id: stable for the person, 48 bits. */
export const userIdOf = (keyId: string): number => Number(BigInt(`0x${createHash("sha256").update(`app-user:${keyId}`).digest("hex").slice(0, 12)}`));

export async function issueToken(tx: Tx | Db, orgId: string, installationId: string, kind: TokenKind, opts: { label?: string; user?: { keyId: string; display: string; role: string }; ttlSeconds?: number; refresh?: { hash: string; expiresAt: Date } } = {}) {
  const token = newToken(kind);
  const associatedUser: AssociatedUser | null = opts.user ? {
    id: userIdOf(opts.user.keyId), first_name: opts.user.display, last_name: "", email: "", email_verified: false, account_owner: opts.user.role === "owner", locale: "en", collaborator: false,
  } : null;
  const expiresInSeconds = opts.ttlSeconds ?? (kind === "online" ? ONLINE_TOKEN_TTL_S : null);
  const expiresAt = expiresInSeconds === null ? null : new Date(Date.now() + expiresInSeconds * 1000);
  await withOrg(orgId, () => tx.insert(appTokens).values({
    orgId, id: randomUUIDv7(), installationId, tokenSha256: hashToken(token), kind, label: opts.label ?? null,
    refreshTokenSha256: opts.refresh?.hash, refreshExpiresAt: opts.refresh?.expiresAt,
    userKeyId: opts.user?.keyId ?? null, associatedUser, expiresAt,
  }));
  return { token, associatedUser, expiresInSeconds };
}

export type OfflineGrant = "legacy" | "client_credentials" | "expiring" | { refreshToken: string };
const REFRESH_TTL_S = 90 * 24 * 3600;

/** Install, uninstall and secret rotation take the same app lock. Two refresh requests cannot both spend the pair. */
export function issueOfflineGrant(db: Db, app: AppRow, grant: OfflineGrant) {
  const { orgId } = app;
  return withTx(db, async (tx) => {
    const current = await lockApp(tx, orgId, app.id);
    if (current.secretVersion !== app.secretVersion) return null;
    const installation = await liveInstallation(tx, orgId, app.id);
    if (!installation) return null;
    const clientCredentials = grant === "client_credentials";
    const refreshable = grant === "expiring" || typeof grant === "object";
    // Each mode replaces its own previous token. A short-lived grant leaves legacy installations working.
    const sameMode = refreshable ? isNotNull(appTokens.refreshTokenSha256)
      : clientCredentials ? and(isNotNull(appTokens.expiresAt), isNull(appTokens.refreshTokenSha256)) : isNull(appTokens.expiresAt);
    const active = and(eq(appTokens.orgId, orgId), eq(appTokens.installationId, installation.id), eq(appTokens.kind, "offline"), isNull(appTokens.revokedAt), sameMode);
    if (typeof grant === "object") {
      const [pair] = await tx.select({ hash: appTokens.refreshTokenSha256, expiresAt: appTokens.refreshExpiresAt }).from(appTokens).where(active).for("update");
      if (!pair?.hash || !pair.expiresAt || pair.expiresAt.getTime() <= Date.now() || !safeEqual(pair.hash, hashToken(grant.refreshToken))) return null;
    }
    await tx.update(appTokens).set({ revokedAt: new Date() }).where(active);
    const refreshToken = refreshable ? newRefreshToken() : null;
    const issued = await issueToken(tx, orgId, installation.id, "offline", {
      label: clientCredentials ? "OAuth client credentials token" : "OAuth access token",
      ttlSeconds: clientCredentials ? 86_399 : refreshable ? 3600 : undefined,
      refresh: refreshToken ? { hash: hashToken(refreshToken), expiresAt: new Date(Date.now() + REFRESH_TTL_S * 1000) } : undefined,
    });
    return {
      access_token: issued.token, scope: installation.grantedScopes.join(","),
      ...(issued.expiresInSeconds === null ? {} : { expires_in: issued.expiresInSeconds }),
      ...(refreshToken ? { refresh_token: refreshToken, refresh_token_expires_in: REFRESH_TTL_S } : {}),
    };
  }, { orgId });
}

/** What a request that carries an app token stands for. */
export type AppGrant = {
  orgId: string;
  appId: string; installationId: string; title: string; clientId: string;
  /** What the token may use: the installation's grant, cut to what the signed-in person may use for an online token. */
  scopes: ReadonlySet<string>;
  /** The scopes the merchant granted the installation, whatever the person may use. */
  granted: readonly string[];
  tokenKind: TokenKind;
  user?: { keyId: string; display: string; role: "owner" | "staff"; principalId: string };
  installedByKey: string | null;
  /** The principal of the person who installed the app (the one an offline token acts for), when their key still works. */
  installerPrincipalId?: string;
};

/**
 * The grant a token stands for, or null when the token is unknown, revoked, expired, its app was uninstalled, or (online) its person's key no
 * longer works. The shop is the token's own.
 */
export async function resolveAppToken(db: Db, token: string, now = new Date()): Promise<AppGrant | null> {
  const orgId = await appTokenOrg(db, hashToken(token));
  if (!orgId) return null;
  const [row] = await withOrg(orgId, () => db.select({ t: appTokens, i: appInstallations, a: apps, platformClientId: platformApps.clientId }).from(appTokens)
    .innerJoin(appInstallations, and(eq(appInstallations.orgId, appTokens.orgId), eq(appInstallations.id, appTokens.installationId)))
    .innerJoin(apps, and(eq(apps.orgId, appInstallations.orgId), eq(apps.id, appInstallations.appId)))
    .leftJoin(platformApps, eq(platformApps.id, apps.platformAppId))
    .where(and(eq(appTokens.orgId, orgId), eq(appTokens.tokenSha256, hashToken(token)))));
  if (!row || row.t.revokedAt || row.i.uninstalledAt || (row.t.expiresAt && row.t.expiresAt <= now)) return null;
  let scopes = expand(row.i.grantedScopes);
  let user: AppGrant["user"];
  if (row.t.kind === "online") {
    const person = row.t.userKeyId ? await personById(db, row.t.orgId, row.t.userKeyId, now) : null;
    if (!person) return null;
    user = { keyId: person.id, display: person.display, role: person.role, principalId: person.principalId };
    scopes = userCeiling(person.role, scopes);
  }
  const installer = !user && row.i.installedByKey ? await personById(db, row.t.orgId, row.i.installedByKey, now) : null;
  return {
    orgId: row.t.orgId, appId: row.a.id, installationId: row.i.id, title: row.a.title, clientId: row.platformClientId ?? row.a.clientId, scopes, granted: row.i.grantedScopes,
    tokenKind: row.t.kind, user, installedByKey: row.i.installedByKey, ...(installer ? { installerPrincipalId: installer.principalId } : {}),
  };
}

// ---- OAuth codes ---------------------------------------------------------------------------------------

export async function issueAuthCode(db: Db, orgId: string, app: AppRow, input: { scopes: string[]; redirectUri: string; perUser: boolean; userKeyId: string }, now = new Date()): Promise<string> {
  const code = newAuthCode();
  await withOrg(orgId, () => db.insert(appAuthCodes).values({
    orgId, codeSha256: hashToken(code), appId: app.id, scopes: input.scopes, redirectUri: input.redirectUri, perUser: input.perUser, userKeyId: input.userKeyId,
    expiresAt: new Date(now.getTime() + AUTH_CODE_TTL_MS),
  }));
  return code;
}

/** Spends a code once. Returns what it was issued for, or null when it is unknown, used, expired or another app's. */
export async function spendAuthCode(db: Db, app: AppRow, code: unknown, now = new Date()) {
  if (typeof code !== "string" || !/^[0-9a-f]{32}$/.test(code)) return null;
  const [row] = await withOrg(app.orgId, () => db.update(appAuthCodes).set({ usedAt: now })
    .where(and(eq(appAuthCodes.orgId, app.orgId), eq(appAuthCodes.codeSha256, hashToken(code)), eq(appAuthCodes.appId, app.id), isNull(appAuthCodes.usedAt), sql`${appAuthCodes.expiresAt} > ${now}`)).returning());
  return row ?? null;
}
