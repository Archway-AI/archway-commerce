// What the app actions do when governance lets them run. Their parameters hold no secret: the client secret and a custom app's access token
// are shown once, in the body of the one response that runs the action, and the ledger keeps the body without them (ExecResult.once).
import { and, eq } from "drizzle-orm";
import { object, UserError, uuid, WriteError } from "../admin/input.ts";
import type { Write } from "../content/executors.ts";
import { appInstallations, apps, platformApps, shops } from "../db/schema.ts";
import type { Tx } from "../db/client.ts";
import { subscriptionInput, subscriptionPatch, createSubscription, deleteSubscription, findVisibleSubscription, SubscriptionInvalid, updateSubscription } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import type { Executors } from "../governance/run.ts";
import { shopIdOf } from "../shop/domain.ts";
import { shopSettings } from "../shop/settings.ts";
import { expand, satisfies, topicAlso, topicNeeds } from "./scopes.ts";
import { clientSecretOf } from "./secrets.ts";
import { appInput, appView, createApp, grantedScopes, installApp, liveInstallation, lockApp, platformManaged, rotateSecret, scopesInput, uninstallApp, updateApp } from "./store.ts";
import type { Installer } from "./store.ts";
import { cancelShopRedact, syncCompliance } from "./compliance.ts";
import type { ComplianceUrls } from "./compliance.ts";
import { assertSourcePin, installAppFromSource, sourceFetchErrorToUserError, takeCachedResolvedSource, upgradeAppFromSource } from "./source-install.ts";
import { resolveAppSource, type ResolvedAppSource } from "./source-resolver.ts";

const body = (p: Record<string, unknown>) => object(p.body ?? {}, "body");

/** The shop as app/uninstalled carries it (a subset of Shopify's shop webhook payload). */
export async function shopPayload(tx: Tx, orgId: string): Promise<Record<string, unknown>> {
  const [shop] = await tx.select().from(shops).where(eq(shops.orgId, orgId));
  const urls = shopSettings(orgId).urls;
  // The permanent domain (db/0844) first; a shop made before it keeps what it sent.
  const domain = shop?.myshopifyDomain || urls.shopDomain || (() => { try { return new URL(urls.publicUrl ?? "").host; } catch { return null; } })() || (shop?.handle ? `${shop.handle}.myshopify.com` : null);
  return {
    id: shopIdOf(orgId), name: shop?.name ?? "", email: shop?.email ?? shop?.contactEmail ?? null, domain, myshopify_domain: domain, currency: shop?.currency.trim() ?? "USD",
    country_code: shop?.country ?? null, iana_timezone: shop?.ianaTimezone ?? null, created_at: (shop?.createdAt ?? new Date(0)).toISOString(), updated_at: new Date().toISOString(),
  };
}

const installerOf = (requester: { kind: string; id: string; display: string; onBehalfOf?: string }): Installer =>
  ({ display: requester.display, keyId: requester.kind === "person" ? requester.id : requester.onBehalfOf ?? null });

export function appExecutors(write: Write, config: EventsConfig): Executors {
  const needKey = () => {
    if (!config.key) throw new WriteError(409, "Apps need ARCHWAY_WEBHOOK_KEY on this server", [{ field: null, message: "Apps are not configured on this server", code: "NOT_CONFIGURED" }]);
    return config.key;
  };
  const once = (...names: ("clientSecret" | "accessToken")[]) => (result: Record<string, unknown>) => {
    const stored: Record<string, unknown> = { ...result };
    const secretMap: Record<string, unknown> = {};
    for (const name of names) {
      if (stored[name]) {
        secretMap[name] = stored[name];
      }
      delete stored[name];
    }
    return { body: stored, ...(Object.keys(secretMap).length ? { once: secretMap } : {}) };
  };
  const create = write(201, async (tx, org, p, requestId) => {
    const key = needKey();
    const row = await createApp(tx, org, appInput(body(p), { create: true, allowInsecure: config.allowInsecure }), requestId);
    return { app: await appView(tx, row), clientSecret: clientSecretOf(key, org, row.id, row.secretVersion) };
  }, once("clientSecret"));
  const install = write(200, async (tx, org, p) => {
    const app = await lockApp(tx, org, uuid(p.id, "id"));
    const [platform] = app.platformAppId
      ? await tx.select().from(platformApps).where(eq(platformApps.id, app.platformAppId)).for("share")
      : [];
    if (app.platformAppId && (!platform || platform.disabledAt !== null)) throw new UserError(409, "The platform app is disabled", { code: "DISABLED" });
    const scopes = platform ? grantedScopes(platform, p.scopes) : p.scopes === undefined ? [] : scopesInput(p.scopes, "scopes");
    const who = installerOf((p.requester ?? { kind: "person", id: "", display: "" }) as { kind: string; id: string; display: string });
    const done = await installApp(tx, org, app.id, scopes, who, { merge: p.merge === true, platformScopes: platform?.requestedScopes });
    if (done.created) await cancelShopRedact(tx, org, app.id);
    await syncCompliance(tx, org, done.installation.id, ((platform ?? app).complianceUrls ?? {}) as ComplianceUrls);
    return { app: await appView(tx, done.app), created: done.created, accessToken: done.token?.token };
  }, once("accessToken"));
  const rotate = write(200, async (tx, org, p) => {
    const key = needKey();
    // Checked again where it runs: a request planned or approved before the row was linked to a platform app must not rotate or reveal its secret.
    platformManaged(await lockApp(tx, org, uuid(p.id, "id")), "client secret");
    const row = await rotateSecret(tx, org, uuid(p.id, "id"), p.expectedVersion as number);
    return { app: await appView(tx, row), clientSecret: clientSecretOf(key, org, row.id, row.secretVersion) };
  }, once("clientSecret"));

  const installSourceTx = write(201, async (tx, org, p, requestId) => {
    const key = needKey();
    const resolved = p._resolved as ResolvedAppSource;
    const who = installerOf((p.requester ?? { kind: "person", id: "", display: "" }) as { kind: string; id: string; display: string });
    const done = await installAppFromSource(tx, org, resolved, who, requestId, config, {
      enableFunctions: p.enableFunctions === true,
      connectPixels: p.connectPixels === true,
    });
    return {
      app: await appView(tx, done.app),
      clientSecret: done.app.kind === "oauth" ? clientSecretOf(key, org, done.app.id, done.app.secretVersion) : undefined,
      accessToken: done.accessToken,
    };
  }, once("clientSecret", "accessToken"));

  const upgradeSourceTx = write(200, async (tx, org, p) => {
    needKey();
    const resolved = p._resolved as ResolvedAppSource;
    const who = installerOf((p.requester ?? { kind: "person", id: "", display: "" }) as { kind: string; id: string; display: string });
    const done = await upgradeAppFromSource(tx, org, uuid(p.id, "id"), resolved, who, config, {
      acknowledgeDiffHash: typeof p.acknowledgeDiffHash === "string" ? p.acknowledgeDiffHash : undefined,
      enableFunctions: p.enableFunctions === true,
      connectPixels: p.connectPixels === true,
    });
    return {
      app: await appView(tx, done.app),
      upgradeDiff: done.upgradeDiff,
      diffHash: done.diffHash,
      accessToken: done.accessToken,
    };
  }, once("accessToken"));

  const resolvePinnedOutsideTx = async (p: Record<string, unknown>): Promise<ResolvedAppSource> => {
    const source = typeof p.source === "string" ? p.source : "";
    const expectedSha = typeof p.expectedSha === "string" ? p.expectedSha : undefined;
    const expectedManifestSha256 = typeof p.expectedManifestSha256 === "string" ? p.expectedManifestSha256 : undefined;
    const expectedArtifactSha256 = typeof p.expectedArtifactSha256 === "string" ? p.expectedArtifactSha256 : undefined;
    let resolved = takeCachedResolvedSource(source, expectedSha, expectedManifestSha256, expectedArtifactSha256);
    if (!resolved) {
      try {
        resolved = await resolveAppSource(source, {
          allowInsecure: config.allowInsecure,
          fetchImpl: config.fetch,
          resolve: config.resolve,
        });
      } catch (error) {
        sourceFetchErrorToUserError(error);
      }
    }
    assertSourcePin(resolved, expectedSha, expectedManifestSha256, expectedArtifactSha256);
    return resolved;
  };

  return {
    "cm.app.create": create,
    "cm.app.install_source": async (ctx, p) => {
      const resolved = await resolvePinnedOutsideTx(p);
      return installSourceTx(ctx, { ...p, _resolved: resolved, requester: ctx.requester });
    },
    "cm.app.upgrade_source": async (ctx, p) => {
      const resolved = await resolvePinnedOutsideTx(p);
      return upgradeSourceTx(ctx, { ...p, _resolved: resolved, requester: ctx.requester });
    },
    "cm.app.update": write(200, async (tx, org, p) => {
      const input = appInput(body(p), { create: false, allowInsecure: config.allowInsecure });
      platformManaged(await lockApp(tx, org, uuid(p.id, "id")), "configuration");
      const row = await updateApp(tx, org, uuid(p.id, "id"), p.expectedVersion as number, input);
      // A changed address reaches the live installation at once.
      if (input.complianceUrls !== undefined) { const live = await liveInstallation(tx, org, row.id); if (live) await syncCompliance(tx, org, live.id, input.complianceUrls); }
      return { app: await appView(tx, row) };
    }),
    // The installer is the requester of this very request, which the executor reads from its context (the ledger stores it).
    "cm.app.install": (ctx, p) => install(ctx, { ...p, requester: ctx.requester }),
    "cm.app.uninstall": write(200, async (tx, org, p) => {
      const done = await uninstallApp(tx, org, uuid(p.id, "id"), () => shopPayload(tx, org));
      return {
        app: await appView(tx, done.app),
        subscriptionsEnded: done.subscriptionsEnded,
        removedFunctions: done.removedFunctions,
        removedPixels: done.removedPixels,
        removedCheckoutBlocks: done.removedCheckoutBlocks,
        removedMetafieldDefinitions: done.removedMetafieldDefinitions,
      };
    }),
    "cm.app.rotate_secret": rotate,
    "cm.app.webhook_subscribe": write(201, async (tx, org, p) => {
      const installationId = uuid(p.installationId, "installationId");
      const [first] = await tx.select({ appId: apps.id, legacyId: apps.legacyId }).from(appInstallations)
        .innerJoin(apps, and(eq(apps.orgId, appInstallations.orgId), eq(apps.id, appInstallations.appId)))
        .where(and(eq(appInstallations.orgId, org), eq(appInstallations.id, installationId)));
      // The app row lock is the one install, uninstall and scope changes take, so a subscription cannot slip in behind an uninstall.
      if (first) await lockApp(tx, org, first.appId);
      const [installation] = await tx.select().from(appInstallations).where(and(eq(appInstallations.orgId, org), eq(appInstallations.id, installationId)));
      if (!installation || installation.uninstalledAt) throw new SubscriptionInvalid(404, [{ field: null, message: "The app is not installed", code: "NOT_INSTALLED" }]);
      const input = subscriptionInput(body(p), config, first?.legacyId);
      const need = topicNeeds(input.topic);
      const effective = expand(installation.grantedScopes);
      const also = topicAlso(input.topic).filter((h) => !effective.has(h));
      if (need === null || !satisfies(effective, need) || also.length) {
        const access = need === null ? "Apps may not subscribe to this topic"
          : also.length && satisfies(effective, need) ? `The app needs ${also.map((h) => `\`${h}\``).join(" and ")} as well to subscribe to ${input.topic}, because its payload carries customer data`
          : `The app needs ${need.map((h) => `\`${h}\``).join(" or ")} to subscribe to ${input.topic}`;
        throw new SubscriptionInvalid(403, [{ field: ["topic"], message: access, code: "ACCESS_DENIED" }]);
      }
      // An app's deliveries are signed with its client secret, so the subscription has no secret of its own to show.
      // Whether its deliveries carry customers' personal data is the scope the app holds now: a topic that carries it needs read_customers (topicAlso above), and a topic that does not
      // (products/update, a metaobject) never has the fields to empty. Narrowing the grant later clears the flag (installApp).
      const { signingSecret: _own, ...made } = await createSubscription(tx, org, config, input, effective.has("read_customers"), installationId);
      return made;
    }),
    "cm.app.webhook_update": write(200, async (tx, org, p) => {
      const installationId = uuid(p.installationId, "installationId");
      const row = await findVisibleSubscription(tx, org, uuid(p.id, "id"), installationId);
      if (!row) throw new UserError(404, "Webhook subscription does not exist", { field: "id", code: "NOT_FOUND" });
      const input = object(body(p).webhookSubscription ?? {}, "webhookSubscription");
      // An app changes its own subscription: it may read what that subscription is sent exactly when it holds read_customers (its flag was set from that scope).
      const [installation] = await tx.select({ granted: appInstallations.grantedScopes, legacyId: apps.legacyId }).from(appInstallations)
        .innerJoin(apps, and(eq(apps.orgId, appInstallations.orgId), eq(apps.id, appInstallations.appId)))
        .where(and(eq(appInstallations.orgId, org), eq(appInstallations.id, installationId)));
      return updateSubscription(tx, org, row.id, subscriptionPatch(row.topic, input, config, row, false, installation?.legacyId), installation ? expand(installation.granted).has("read_customers") : false);
    }),
    "cm.app.webhook_unsubscribe": write(200, async (tx, org, p) => {
      const installationId = uuid(p.installationId, "installationId");
      const id = uuid(p.id, "id");
      const row = await findVisibleSubscription(tx, org, id, installationId);
      if (!row) throw new UserError(404, "Webhook subscription does not exist", { field: "id", code: "NOT_FOUND" });
      return deleteSubscription(tx, org, id);
    }),
  };
}

