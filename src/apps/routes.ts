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
import { SCOPES } from "./scopes.ts";
import { clientSecretOf } from "./secrets.ts";
import { appInput, appView, findApp, listApps, platformManaged, scopesInput } from "./store.ts";

const owner = (c: Context) => {
  const { actor } = credentialOf(c);
  if (actor.kind !== "person" || actor.role !== "owner" || actor.id === "admin-token") throw new UserError(403, "Only an owner can make or change an app", { code: "ACCESS_DENIED" });
};

export function registerAppRoutes(app: import("hono").Hono, kit: AdminKit, config: EventsConfig): void {
  const { org, write, read, db } = kit;
  const one = async (orgId: string, c: Context) => {
    const row = await findApp(db, orgId, c.req.param("appId")!);
    if (!row) throw new UserError(404, "App not found", { field: "id", code: "NOT_FOUND" });
    return row;
  };

  app.get(`${org}/apps`, read(async (_db, orgId) => ({ apps: await listApps(db, orgId) })));
  app.get(`${org}/apps/:appId`, read(async (_db, orgId, c) => ({ app: await appView(db, await one(orgId, c)) })));
  app.get(`${org}/apps/:appId/secret`, read(async (_db, orgId, c) => {
    owner(c);
    const row = await one(orgId, c);
    platformManaged(row, "client secret");
    if (!config.key) throw new UserError(409, "Apps are not configured on this server", { code: "NOT_CONFIGURED" });
    return { clientId: row.clientId, clientSecret: clientSecretOf(config.key, orgId, row.id, row.secretVersion) };
  }));
  app.get(`${org}/scopes`, read(async () => ({ scopes: SCOPES.map(({ handle, kind, support, implies, removed, note }) => ({ handle, kind, support, implies, note, ...(removed ? { removed } : {}) })) })));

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
