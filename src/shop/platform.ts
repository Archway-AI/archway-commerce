// A platform credential owns only the platform ledger. Shop routes authenticate different credentials.
import { asc } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import type { Plan } from "../admin/kit.ts";
import { object, UserError, uuid, WriteError } from "../admin/input.ts";
import type { Db } from "../db/client.ts";
import { shops } from "../db/schema.ts";
import { idempotencyKeyOf, respond } from "../governance/http.ts";
import { respondError } from "../http/errors.ts";
import type { Governance } from "../governance/port.ts";
import { governed } from "../governance/run.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { hasBearer } from "../http/bearer.ts";
import { readBoundedText } from "../http/body.ts";
import { usageHandler } from "./usage.ts";
import { domainHost, domainInput, PLATFORM_ORG, shopInput } from "./executors.ts";
import { registerPlatformAppRoutes } from "../apps/platform.ts";
import { consoleBindingRead, consolePair } from "../auth/console-bindings.ts";
import { eventsConfigFromEnv } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";

export type PlatformRouteOptions = {
  /** The webhook key and callback rules apps are made with (platform apps derive their client secret from the key). Default: the server's environment. */
  events?: EventsConfig;
  /** Where ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX is read (a new shop's permanent domain). Default: process.env. */
  env?: Record<string, string | undefined>;
};

const MAX_PLATFORM_BODY_BYTES = 256 * 1024;
const DEFAULT_SHOPS_LIMIT = 100;
const MAX_SHOPS_LIMIT = 200;

export function platformShopRoutes(db: Db, key = process.env.ARCHWAY_PLATFORM_ADMIN_KEY, gov: Governance = standaloneGovernance(db), options: PlatformRouteOptions = {}) {
  const app = new Hono();
  const path = "/admin/v1/platform/shops";
  const env = options.env ?? process.env;
  const events = options.events ?? eventsConfigFromEnv(env as NodeJS.ProcessEnv);
  const runtime = runtimeFor(db, gov, { events, domainEnv: env });
  const actor = { orgId: PLATFORM_ORG, kind: "person", id: "platform-admin", display: "Platform admin", role: "owner" } as const;
  app.use("/admin/v1/platform/*", async (c, next) => {
    c.header("cache-control", "no-store");
    if (!key || !/^cmplat_[\w-]{43}$/.test(key) || !hasBearer(c.req.header("authorization"), key)) return c.json({ error: "unauthorized" }, 401);
    return next();
  });
  const kit = {
    write: (plan: Plan) => async (c: Context) => {
      try {
        const text = await readBoundedText(c.req.raw, MAX_PLATFORM_BODY_BYTES);
        if (text === null) throw new WriteError(413, `Request body exceeds ${MAX_PLATFORM_BODY_BYTES} bytes`);
        let json: unknown = {};
        if (text) {
          try { json = JSON.parse(text); } catch { throw new UserError(400, "Invalid JSON body"); }
        }
        const planned = await plan(PLATFORM_ORG, object(json, "body"), c);
        return respond(c, await governed(runtime, { actor, ...planned, idempotencyKey: idempotencyKeyOf(c) }));
      } catch (error) {
        const response = respondError(c, error);
        if (response) return response;
        throw error;
      }
    },
  };
  app.get("/admin/v1/platform/usage", usageHandler(db));
  app.get(path, async (c) => {
    const rawLimit = c.req.query("limit");
    const parsedLimit = rawLimit ? Number(rawLimit) : DEFAULT_SHOPS_LIMIT;
    const limit = Number.isInteger(parsedLimit) && parsedLimit >= 1 ? Math.min(parsedLimit, MAX_SHOPS_LIMIT) : DEFAULT_SHOPS_LIMIT;
    return c.json({
      shops: await db.select({ orgId: shops.orgId, handle: shops.handle, name: shops.name, myshopifyDomain: shops.myshopifyDomain, disabledAt: shops.disabledAt })
        .from(shops).orderBy(asc(shops.orgId)).limit(limit),
    });
  });
  app.post(path, kit.write(async (_orgId, body) => ({ action: "cm.shop.create", params: shopInput(body, env) })));
  app.post(path + "/:orgId/disable", kit.write(async (_orgId, _body, c) => ({ action: "cm.shop.disable", params: { orgId: uuid(c.req.param("orgId"), "orgId") } })));
  app.post(path + "/:orgId/domains", kit.write(async (_orgId, body, c) => ({ action: "cm.shop.domain_set", params: { orgId: uuid(c.req.param("orgId"), "orgId"), ...domainInput(body, env) } })));
  app.delete(path + "/:orgId/domains/:host", kit.write(async (_orgId, _body, c) => ({
    action: "cm.shop.domain_remove", params: { orgId: uuid(c.req.param("orgId"), "orgId"), host: domainHost(c.req.param("host")) },
  })));
  // Console store bindings (db/0849) and per-shop data encryption keys (db/0850).
  app.get(path + "/:orgId/console-binding", async c => {
    try {
      return await consoleBindingRead(db)(c);
    } catch (error) {
      const response = respondError(c, error);
      if (response) return response;
      throw error;
    }
  });
  app.post(path + "/:orgId/console-binding", kit.write(async (_orgId, body, c) => ({
    action: "cm.shop.console_bind", params: { orgId: uuid(c.req.param("orgId"), "orgId"), ...consolePair(body) },
  })));
  app.delete(path + "/:orgId/console-binding", kit.write(async (_orgId, _body, c) => ({ action: "cm.shop.console_unbind", params: { orgId: uuid(c.req.param("orgId"), "orgId") } })));
  app.post(path + "/:orgId/keys/rotate", kit.write(async (_orgId, _body, c) => ({ action: "cm.shop.key_rotate", params: { orgId: uuid(c.req.param("orgId"), "orgId") } })));
  app.post(path + "/:orgId/keys/destroy", kit.write(async (_orgId, _body, c) => ({ action: "cm.shop.keys_destroy", params: { orgId: uuid(c.req.param("orgId"), "orgId") } })));
  // First-party apps registered once and installed on many shops (GR-19).
  registerPlatformAppRoutes(app, db, (plan) => kit.write((_orgId, body, c) => plan(body, c)), events);
  return app;
}
