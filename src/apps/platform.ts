// Platform apps (GR-19): a first-party app the platform registers once, with one client id and one derived client secret, and installs on any number
// of shops. The platform credential (cmplat_*) owns them; every route below sits behind it (src/shop/platform.ts).
//   GET  /admin/v1/platform/apps                                     the catalogue (never a secret)
//   GET  /admin/v1/platform/apps/:handle                             one app (never a secret)
//   POST /admin/v1/platform/apps                                     cm.platform_app.create         the client secret is shown once
//   PATCH /admin/v1/platform/apps/:handle                            cm.platform_app.update         { expectedVersion, ... }
//   POST /admin/v1/platform/apps/:handle/rotate-secret               cm.platform_app.rotate_secret  the new client secret is shown once
//   POST /admin/v1/platform/apps/:handle/disable                     cm.platform_app.disable        no new installs
//   POST /admin/v1/platform/shops/:orgId/apps/:handle/install        cm.platform_app.install        a first install shows its access token once
//   POST /admin/v1/platform/shops/:orgId/apps/:handle/uninstall      cm.platform_app.uninstall
//
// A shop installs a platform app through a row of its own in cm__apps (`platform_app_id`, db/0846), bound to that shop like any other app: its
// installation, tokens and webhook subscriptions are tenant rows of that shop under forced row-level security, and the install and uninstall
// transactions are bound to the target shop. What the shops share is only the app's identity: its client id and the secret derived from the platform
// org, the app and its `secret_version` (src/apps/secrets.ts platformClientSecretOf), which signs its OAuth redirects and its webhooks in every
// shop. A shop owner can neither read nor rotate that secret (src/apps/store.ts platformManaged).
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { Hono } from "hono";
import type { Context } from "hono";
import { allocateLegacyIds } from "../admin/catalog.ts";
import { object, UserError, uuid, WriteError } from "../admin/input.ts";
import { withTx } from "../db/client.ts";
import type { Db, Tx } from "../db/client.ts";
import { apps, outbox, platformApps, shops } from "../db/schema.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import type { ActionName } from "../governance/actions.ts";
import type { ExecCtx, Executors } from "../governance/run.ts";
import { PLATFORM_ORG, requirePlatform } from "../shop/executors.ts";
import { cancelShopRedact, syncCompliance } from "./compliance.ts";
import type { ComplianceUrls } from "./compliance.ts";
import { shopPayload } from "./executors.ts";
import { newClientId, platformClientSecretOf } from "./secrets.ts";
import { appInput, grantedScopes, installApp, installationGid, scopesInput, uninstallApp } from "./store.ts";

export type PlatformAppRow = typeof platformApps.$inferSelect;

const HANDLE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const bad = (field: string, message: string) => new UserError(400, message, { field, code: "INVALID" });
const notFound = (what: string) => new UserError(404, `${what} not found`, { code: "NOT_FOUND" });

export type PlatformAppInput = {
  handle?: string; title?: string; scopes?: string[]; redirectUrls?: string[]; appUrl?: string | null; developerName?: string | null; complianceUrls?: ComplianceUrls;
};

/** What a platform app is made or changed with: a shop app's fields (src/apps/store.ts appInput), plus a handle on creation. Always an oauth app. */
export function platformAppInput(body: Record<string, unknown>, opts: { create: boolean; allowInsecure?: boolean }): PlatformAppInput {
  const { handle, kind, expectedVersion: _version, ...rest } = body;
  if (kind !== undefined) throw bad("kind", "A platform app is always an oauth app");
  const out: PlatformAppInput = appInput(rest, { create: false, allowInsecure: opts.allowInsecure });
  if (opts.create) {
    if (typeof handle !== "string" || !HANDLE.test(handle) || handle.length > 100) throw bad("handle", "Expected a lowercase handle of at most 100 characters");
    if (out.title === undefined) throw bad("title", "Expected an app name of 1 to 200 characters");
    out.handle = handle;
  } else if (handle !== undefined) {
    throw bad("handle", "A platform app's handle cannot change");
  }
  return out;
}

const handleOf = (value: unknown): string => {
  if (typeof value !== "string" || !HANDLE.test(value) || value.length > 100) throw notFound("Platform app");
  return value;
};

/** A platform app as the platform reads it: never its secret. */
export const platformAppView = (r: PlatformAppRow) => ({
  id: r.id, handle: r.handle, title: r.title, clientId: r.clientId, requestedScopes: r.requestedScopes, redirectUrls: r.redirectUrls, appUrl: r.appUrl,
  developerName: r.developerName, complianceUrls: (r.complianceUrls ?? {}) as ComplianceUrls, disabledAt: r.disabledAt?.toISOString() ?? null, version: r.version,
  createdAt: r.createdAt.toISOString(), updatedAt: r.updatedAt.toISOString(),
});

export const listPlatformApps = (db: Db) => db.select().from(platformApps).orderBy(asc(platformApps.handle));
export async function findPlatformApp(db: Db | Tx, handle: string): Promise<PlatformAppRow | undefined> {
  const [row] = await db.select().from(platformApps).where(eq(platformApps.handle, handle));
  return row;
}

async function lockPlatformApp(tx: Tx, handle: string): Promise<PlatformAppRow> {
  const [row] = await tx.select().from(platformApps).where(eq(platformApps.handle, handleOf(handle))).for("update");
  if (!row) throw notFound("Platform app");
  return row;
}

const stale = () => new UserError(409, "This item changed since you opened it", { code: "STALE_VERSION" });
const expected = (value: unknown): number => {
  if (!Number.isInteger(value) || (value as number) < 1) throw bad("expectedVersion", "expectedVersion must be the version you read");
  return value as number;
};

const queue = (tx: Tx, orgId: string, topic: string, payload: unknown) => tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic, payload });

/** The shop's own row for `platform`: made on the first install, brought in line with the platform app's registration on every later one. */
async function shopRowFor(tx: Tx, orgId: string, platform: PlatformAppRow, requestId: string) {
  const fields = {
    title: platform.title, requestedScopes: platform.requestedScopes, redirectUrls: platform.redirectUrls, appUrl: platform.appUrl,
    developerName: platform.developerName, complianceUrls: platform.complianceUrls,
  };
  const [have] = await tx.select().from(apps).where(and(eq(apps.orgId, orgId), eq(apps.platformAppId, platform.id))).for("update");
  if (have) {
    const [synced] = await tx.update(apps).set({ ...fields, version: sql`${apps.version} + 1`, updatedAt: sql`now()` })
      .where(and(eq(apps.orgId, orgId), eq(apps.id, have.id), sql`(${apps.title}, ${apps.requestedScopes}, ${apps.redirectUrls}, ${apps.appUrl}, ${apps.developerName}, ${apps.complianceUrls})
        is distinct from (${platform.title}, ${sql.param(platform.requestedScopes)}::text[], ${sql.param(platform.redirectUrls)}::text[], ${platform.appUrl}, ${platform.developerName}, ${JSON.stringify(platform.complianceUrls ?? {})}::jsonb)`))
      .returning();
    return { row: synced ?? have, created: false };
  }
  const existing = await tx.select({ handle: apps.handle }).from(apps).where(eq(apps.orgId, orgId));
  let handle = platform.handle;
  for (let n = 2; existing.some((e) => e.handle === handle); n++) handle = `${platform.handle}-${n}`;
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  // The row's own client id is internal (unique across shops, as cm__apps.client_id requires) and never shown: the app is known by the platform's.
  const [row] = await tx.insert(apps).values({
    orgId, id: randomUUIDv7(), legacyId, kind: "oauth", handle, clientId: `plat_${platform.id}_${orgId}`, createdBy: requestId, platformAppId: platform.id, ...fields,
  }).returning();
  await queue(tx, orgId, "app/create", { id: `gid://shopify/App/${row.legacyId}`, title: row.title, handle: row.handle, kind: row.kind, client_id: platform.clientId });
  return { row, created: true };
}

export function platformAppExecutors(config: EventsConfig): Executors {
  // A platform app's secret derives only from the server's own key (never a shop's stored signing key): see EventsConfig.platformKey.
  const needKey = () => {
    if (!config.platformKey) throw new WriteError(409, "Platform apps need ARCHWAY_WEBHOOK_KEY in the server's environment", [{ field: null, message: "Apps are not configured on this server", code: "NOT_CONFIGURED" }]);
    return config.platformKey;
  };
  /**
   * Catalogue writes: the platform's own rows, in a transaction bound to the platform org. Under forced row-level security only such a session may
   * insert or update cm__platform_apps (db/0846 platform_apps_write, platform_apps_update); a shop-bound or unbound one is refused (42501).
   */
  const catalogue = (status: 200 | 201, run: (tx: Tx, p: Record<string, unknown>, ctx: ExecCtx) => Promise<{ app: PlatformAppRow; secret?: string }>) =>
    async (ctx: ExecCtx, p: Record<string, unknown>) => {
      requirePlatform(ctx);
      const { app, secret } = await withTx(ctx.db, (tx) => run(tx, p, ctx), { orgId: PLATFORM_ORG });
      return { status, body: { app: platformAppView(app) }, ...(secret ? { once: { clientSecret: secret } } : {}) };
    };

  return {
    "cm.platform_app.create": catalogue(201, async (tx, p) => {
      const key = needKey();
      const input = platformAppInput(object(p.body ?? {}, "body"), { create: true, allowInsecure: config.allowInsecure });
      const [app] = await tx.insert(platformApps).values({
        id: randomUUIDv7(), handle: input.handle!, title: input.title!, clientId: newClientId(), requestedScopes: input.scopes ?? [], redirectUrls: input.redirectUrls ?? [],
        appUrl: input.appUrl ?? null, developerName: input.developerName ?? null, complianceUrls: input.complianceUrls ?? {},
      }).onConflictDoNothing({ target: platformApps.handle }).returning();
      if (!app) throw new UserError(409, "A platform app with this handle already exists", { field: "handle", code: "TAKEN" });
      return { app, secret: platformClientSecretOf(key, app.id, app.secretVersion) };
    }),
    "cm.platform_app.update": catalogue(200, async (tx, p) => {
      const input = platformAppInput(object(p.body ?? {}, "body"), { create: false, allowInsecure: config.allowInsecure });
      const row = await lockPlatformApp(tx, p.handle as string);
      if (row.version !== expected(p.expectedVersion)) throw stale();
      const [app] = await tx.update(platformApps).set({
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.appUrl !== undefined ? { appUrl: input.appUrl } : {}),
        ...(input.developerName !== undefined ? { developerName: input.developerName } : {}),
        ...(input.redirectUrls !== undefined ? { redirectUrls: input.redirectUrls } : {}),
        ...(input.scopes !== undefined ? { requestedScopes: input.scopes } : {}),
        ...(input.complianceUrls !== undefined ? { complianceUrls: input.complianceUrls } : {}),
        version: sql`${platformApps.version} + 1`, updatedAt: sql`now()`,
      }).where(eq(platformApps.id, row.id)).returning();
      return { app };
    }),
    // The next secret is the same derivation at the next version: the old one stops working in every shop at once.
    "cm.platform_app.rotate_secret": catalogue(200, async (tx, p) => {
      const key = needKey();
      const row = await lockPlatformApp(tx, p.handle as string);
      if (row.version !== expected(p.expectedVersion)) throw stale();
      const [app] = await tx.update(platformApps).set({ secretVersion: sql`${platformApps.secretVersion} + 1`, version: sql`${platformApps.version} + 1`, updatedAt: sql`now()` })
        .where(eq(platformApps.id, row.id)).returning();
      return { app, secret: platformClientSecretOf(key, app.id, app.secretVersion) };
    }),
    // Installs that exist keep working (an uninstall ends one); no shop can install it again.
    "cm.platform_app.disable": catalogue(200, async (tx, p) => {
      const row = await lockPlatformApp(tx, p.handle as string);
      if (row.disabledAt) return { app: row };
      const [app] = await tx.update(platformApps).set({ disabledAt: sql`now()`, version: sql`${platformApps.version} + 1`, updatedAt: sql`now()` })
        .where(eq(platformApps.id, row.id)).returning();
      return { app };
    }),
    "cm.platform_app.install": async (ctx, p) => {
      requirePlatform(ctx);
      needKey();
      const target = uuid(p.orgId, "orgId");
      const handle = handleOf(p.handle);
      // Every row below is a tenant row of the target shop: the transaction is bound to it, not to the platform's org. The catalogue row is read
      // and share-locked under its read policy (db/0846), which a shop-bound session passes; it cannot change it.
      const result = await withTx(ctx.db, async (tx) => {
        // The shop row's lock serialises two installs of the same app on one shop (no second row, no second token); NO KEY UPDATE leaves the
        // shop's other writers, which only take KEY SHARE through their foreign keys, alone.
        const [shop] = await tx.select({ orgId: shops.orgId }).from(shops).where(and(eq(shops.orgId, target), isNull(shops.disabledAt))).for("no key update");
        if (!shop) throw new UserError(404, "Active shop not found");
        const [platform] = await tx.select().from(platformApps).where(eq(platformApps.handle, handle)).for("share");
        if (!platform) throw notFound("Platform app");
        if (platform.disabledAt) throw new UserError(409, "The platform app is disabled", { code: "DISABLED" });
        const scopes = grantedScopes(platform, p.scopes);
        const { row, created: rowCreated } = await shopRowFor(tx, target, platform, ctx.requestId);
        const done = await installApp(tx, target, row.id, scopes, { display: "Platform admin", keyId: null }, { merge: false, token: true });
        if (done.created) await cancelShopRedact(tx, target, row.id);
        await syncCompliance(tx, target, done.installation.id, (platform.complianceUrls ?? {}) as ComplianceUrls);
        return {
          body: {
            orgId: target, platformAppHandle: platform.handle, clientId: platform.clientId, appId: row.id, installationId: installationGid(done.installation),
            grantedScopes: done.installation.grantedScopes, created: done.created, appCreated: rowCreated,
          },
          accessToken: done.token?.token,
        };
      }, { orgId: target });
      return { status: 200, body: result.body, ...(result.accessToken ? { once: { accessToken: result.accessToken } } : {}) };
    },
    "cm.platform_app.uninstall": async (ctx, p) => {
      requirePlatform(ctx);
      const target = uuid(p.orgId, "orgId");
      const handle = handleOf(p.handle);
      const body = await withTx(ctx.db, async (tx) => {
        const [platform] = await tx.select({ id: platformApps.id, handle: platformApps.handle }).from(platformApps).where(eq(platformApps.handle, handle));
        if (!platform) throw notFound("Platform app");
        const [row] = await tx.select({ id: apps.id }).from(apps).where(and(eq(apps.orgId, target), eq(apps.platformAppId, platform.id)));
        if (!row) throw new UserError(409, "The app is not installed", { code: "NOT_INSTALLED" });
        const done = await uninstallApp(tx, target, row.id, () => shopPayload(tx, target));
        return { orgId: target, platformAppHandle: platform.handle, appId: row.id, subscriptionsEnded: done.subscriptionsEnded };
      }, { orgId: target });
      return { status: 200, body };
    },
  };
}

type PlatformPlan = (body: Record<string, unknown>, c: Context) => Promise<{ action: ActionName; params: Record<string, unknown> }>;

/** The platform app routes, on the platform's Hono app behind its credential. `write` runs a governed action as the platform actor. */
export function registerPlatformAppRoutes(app: Hono, db: Db, write: (plan: PlatformPlan) => (c: Context) => Promise<Response>, config: EventsConfig): void {
  const path = "/admin/v1/platform/apps";
  const shopPath = "/admin/v1/platform/shops/:orgId/apps/:handle";
  app.get(path, async (c) => c.json({ apps: (await listPlatformApps(db)).map(platformAppView) }));
  app.get(`${path}/:handle`, async (c) => {
    const handle = c.req.param("handle");
    const row = HANDLE.test(handle) ? await findPlatformApp(db, handle) : undefined;
    return row ? c.json({ app: platformAppView(row) }) : c.json({ error: "Platform app not found" }, 404);
  });
  app.post(path, write(async (body) => {
    platformAppInput(body, { create: true, allowInsecure: config.allowInsecure });
    return { action: "cm.platform_app.create", params: { body } };
  }));
  app.patch(`${path}/:handle`, write(async (body, c) => {
    platformAppInput(body, { create: false, allowInsecure: config.allowInsecure });
    return { action: "cm.platform_app.update", params: { handle: handleOf(c.req.param("handle")), expectedVersion: expected(body.expectedVersion), body } };
  }));
  app.post(`${path}/:handle/rotate-secret`, write(async (body, c) =>
    ({ action: "cm.platform_app.rotate_secret", params: { handle: handleOf(c.req.param("handle")), expectedVersion: expected(body.expectedVersion) } })));
  app.post(`${path}/:handle/disable`, write(async (_body, c) => ({ action: "cm.platform_app.disable", params: { handle: handleOf(c.req.param("handle")) } })));
  app.post(`${shopPath}/install`, write(async (body, c) => ({
    action: "cm.platform_app.install",
    params: { orgId: uuid(c.req.param("orgId"), "orgId"), handle: handleOf(c.req.param("handle")), ...(body.scopes === undefined ? {} : { scopes: scopesInput(body.scopes, "scopes") }) },
  })));
  app.post(`${shopPath}/uninstall`, write(async (_body, c) => ({
    action: "cm.platform_app.uninstall", params: { orgId: uuid(c.req.param("orgId"), "orgId"), handle: handleOf(c.req.param("handle")) },
  })));
}
