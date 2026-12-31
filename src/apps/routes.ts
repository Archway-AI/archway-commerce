// Admin routes for apps, under /admin/v1/orgs/:orgId. Only an owner makes, changes, installs, uninstalls or reads the secret of an app; a staff
// member may read the list. Every write is a governed action (cm.app.*), so each one is in the ledger with who asked.
//   GET    /apps, /apps/:appId             the apps and their installation, tokens by label (never a token or a secret)
//   GET    /apps/:appId/secret             the client secret (owner only; it is derived, so it can be read again)
//   GET    /scopes                         every access scope Archway knows, with its support state
//   POST   /apps                           cm.app.create       { title, kind, scopes, redirectUrls, appUrl, developerName }; the client secret is shown once
//   PATCH  /apps/:appId                    cm.app.update
//   POST   /apps/:appId/install            cm.app.install      { scopes? }; a custom app's access token is shown once
//   POST   /apps/:appId/uninstall          cm.app.uninstall
//   POST   /apps/:appId/rotate-secret      cm.app.rotate_secret
import type { Context } from "hono";
import { object, UserError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { credentialOf } from "../governance/auth.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { functionSettings } from "./function-settings.ts";
import { SCOPES } from "./scopes.ts";
import { clientSecretOf } from "./secrets.ts";
import { artifactDigestsHash, parseAppSource, withAppSourceRef } from "./manifest.ts";
import { assertSourcePin, inspectAppSource, resolvedDigestsOf, sourceFetchErrorToUserError } from "./source-install.ts";
import { resolveAppSource, type ResolvedAppSource } from "./source-resolver.ts";
import { appInput, appView, findApp, listApps, platformManaged, scopesInput } from "./store.ts";

const isOwner = (c: Context) => {
  const { actor } = credentialOf(c);
  return actor.kind === "person" && actor.role === "owner" && actor.id !== "admin-token";
};

const owner = (c: Context) => {
  if (!isOwner(c)) throw new UserError(403, "Only an owner can make or change an app", { code: "ACCESS_DENIED" });
};

const optStr = (value: unknown, field: string, max = 512): string | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.trim().length > max) throw new UserError(400, `${field} must be a string`, { field, code: "INVALID" });
  return value.trim();
};

const optBool = (value: unknown, field: string): boolean | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new UserError(400, `${field} must be true or false`, { field, code: "INVALID" });
  return value;
};

export function registerAppRoutes(app: import("hono").Hono, kit: AdminKit, config: EventsConfig): void {
  const { org, write, read, db } = kit;
  const one = async (orgId: string, c: Context) => {
    const row = await findApp(db, orgId, c.req.param("appId")!);
    if (!row) throw new UserError(404, "App not found", { field: "id", code: "NOT_FOUND" });
    return row;
  };

  app.get(`${org}/apps`, read(async (_db, orgId) => ({ apps: await listApps(db, orgId) })));
  app.get(`${org}/apps/:appId`, read(async (_db, orgId, c) => {
    const row = await one(orgId, c);
    const view = await appView(db, row);
    if (!isOwner(c) || !view.installation || !row.appUrl) return { app: view };
    const settings = await functionSettings(db, row, view.installation.id);
    return { app: { ...view, functionSettings: settings } };
  }));
  app.get(`${org}/apps/:appId/secret`, read(async (_db, orgId, c) => {
    owner(c);
    const row = await one(orgId, c);
    platformManaged(row, "client secret");
    if (!config.key) throw new UserError(409, "Apps are not configured on this server", { code: "NOT_CONFIGURED" });
    return { clientId: row.clientId, clientSecret: clientSecretOf(config.key, orgId, row.id, row.secretVersion) };
  }));
  app.get(`${org}/scopes`, read(async () => ({ scopes: SCOPES.map(({ handle, kind, support, implies, removed, note }) => ({ handle, kind, support, implies, note, ...(removed ? { removed } : {}) })) })));

  app.post(`${org}/apps/inspect-source`, read(async (_db, orgId, c) => {
    owner(c);
    let raw: unknown;
    try { raw = await c.req.json(); } catch { throw new UserError(400, "Invalid JSON body"); }
    const body = object(raw, "body");
    const source = optStr(body.source, "source", 512);
    if (!source) throw new UserError(400, "Provide a GitHub repo (owner/repo[@ref]) or https:// manifest URL", { field: "source", code: "INVALID" });
    const appId = optStr(body.appId, "appId", 128);
    try {
      return await inspectAppSource(db, orgId, source, {
        allowInsecure: config.allowInsecure,
        fetchImpl: config.fetch,
        resolve: config.resolve,
        appId,
      });
    } catch (error) {
      sourceFetchErrorToUserError(error);
    }
  }));

  const resolveAndPin = async (
    source: string,
    body: Record<string, unknown>,
  ): Promise<{ expectedSha?: string; expectedManifestSha256: string; expectedArtifactSha256: string }> => {
    const givenSha = optStr(body.expectedSha, "expectedSha", 40);
    const givenManifestSha256 = optStr(body.expectedManifestSha256, "expectedManifestSha256", 64);
    const givenArtifactSha256 = optStr(body.expectedArtifactSha256, "expectedArtifactSha256", 64);
    let resolved: ResolvedAppSource;
    try {
      resolved = await resolveAppSource(source, {
        allowInsecure: config.allowInsecure,
        fetchImpl: config.fetch,
        resolve: config.resolve,
      });
    } catch (error) {
      sourceFetchErrorToUserError(error);
    }
    assertSourcePin(resolved, givenSha, givenManifestSha256, givenArtifactSha256);
    return {
      ...(resolved.pinnedSha ? { expectedSha: resolved.pinnedSha } : {}),
      expectedManifestSha256: resolved.manifestSha256,
      expectedArtifactSha256: artifactDigestsHash(resolvedDigestsOf(resolved)),
    };
  };

  app.post(`${org}/apps/install-source`, write("cm.app.install_source", async (_o, body, c) => {
    owner(c);
    const source = optStr(body.source, "source", 512);
    if (!source) throw new UserError(400, "Provide a GitHub repo (owner/repo[@ref]) or https:// manifest URL", { field: "source", code: "INVALID" });
    try { parseAppSource(source, { allowInsecure: config.allowInsecure }); }
    catch (error) { throw new UserError(400, (error as Error).message, { field: "source", code: "INVALID" }); }
    const pinned = await resolveAndPin(source, body);
    return {
      source,
      ...pinned,
      enableFunctions: optBool(body.enableFunctions, "enableFunctions") ?? false,
      connectPixels: optBool(body.connectPixels, "connectPixels") ?? false,
    };
  }));

  app.post(`${org}/apps`, write("cm.app.create", async (_o, body, c) => {
    owner(c);
    appInput(body, { create: true, allowInsecure: config.allowInsecure });
    return { body };
  }));
  app.patch(`${org}/apps/:appId`, write("cm.app.update", async (orgId, body, c) => {
    owner(c);
    appInput(body, { create: false, allowInsecure: config.allowInsecure });
    const row = await one(orgId, c);
    platformManaged(row, "configuration");
    return { id: row.id, expectedVersion: kit.version(c, body), body };
  }));
  app.post(`${org}/apps/:appId/install`, write("cm.app.install", async (orgId, body, c) => {
    owner(c);
    const row = await one(orgId, c);
    const scopes = body.scopes === undefined ? [] : scopesInput(body.scopes, "scopes");
    return { id: row.id, ...(body.scopes === undefined ? {} : { scopes }) };
  }));
  app.post(`${org}/apps/:appId/upgrade-source`, write("cm.app.upgrade_source", async (orgId, body, c) => {
    owner(c);
    const row = await one(orgId, c);
    if (!row.sourceKind) throw new UserError(409, "Only apps installed from a GitHub repo or manifest URL can be upgraded from source", { code: "NOT_SOURCE_APP" });
    const requestedRef = optStr(body.ref, "ref", 128);
    let source: string | undefined;
    try {
      source =
        optStr(body.source, "source", 512) ??
        withAppSourceRef(row.sourceSpec, row.sourceRepo, row.sourceRef, requestedRef, { allowInsecure: config.allowInsecure });
    } catch (error) {
      throw new UserError(400, (error as Error).message, { field: "source", code: "INVALID" });
    }
    if (!source) throw new UserError(400, "Missing app source specifier", { field: "source", code: "INVALID" });
    try { parseAppSource(source, { allowInsecure: config.allowInsecure }); }
    catch (error) { throw new UserError(400, (error as Error).message, { field: "source", code: "INVALID" }); }
    const pinned = await resolveAndPin(source, body);
    return {
      id: row.id,
      source,
      ...pinned,
      acknowledgeDiffHash: optStr(body.acknowledgeDiffHash, "acknowledgeDiffHash", 64),
      enableFunctions: optBool(body.enableFunctions, "enableFunctions") ?? false,
      connectPixels: optBool(body.connectPixels, "connectPixels") ?? false,
    };
  }));
  app.post(`${org}/apps/:appId/uninstall`, write("cm.app.uninstall", async (orgId, _body, c) => {
    owner(c);
    const row = await one(orgId, c);
    // Whether it is installed is decided inside the action, so a retry with the same idempotency key gets the first answer.
    return { id: row.id };
  }));
  app.post(`${org}/apps/:appId/rotate-secret`, write("cm.app.rotate_secret", async (orgId, body, c) => {
    owner(c);
    const row = await one(orgId, c);
    platformManaged(row, "client secret");
    return { id: row.id, expectedVersion: kit.version(c, object(body, "body")) };
  }));
}
