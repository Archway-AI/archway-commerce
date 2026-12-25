// POST /api/collect: the route Hydrogen forwards the pixel's batches to. The shop is named by its storefront access token (header, or `token` in the
// body because a beacon cannot set headers). Accepted events are appended to cm__events; a repeated batch writes nothing new.
import { clientRetryAfter, throttled } from "../http/client-limit.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { Hono } from "hono";
import type { Context } from "hono";
import type { Db } from "../db/client.ts";
import { resolveByStorefrontToken } from "../shop/resolve.ts";
import { readPrivacySettings } from "../shop/privacy-settings.ts";
import { events } from "../db/schema.ts";
import { bindOrg, orgScope } from "../db/org-scope.ts";
import { respondError } from "../http/errors.ts";
import { requestPublicOrigin } from "../http/request-origin.ts";
import { readBoundedText } from "../http/body.ts";
import { BatchError, MAX_BODY_BYTES, parseBatch } from "./validate.ts";
import { recordConsent } from "./consent.ts";
import { eventUserAgent, isBotUserAgent } from "./bots.ts";


type Parsed = ReturnType<typeof parseBatch>;

/**
 * Appends a parsed batch's good events to cm__events for a shop. A repeated event_id writes nothing new. Shared by POST /api/collect, the checkout's
 * beacon and the Hydrogen analytics path. An event from a crawler, monitor or scraper (collect/bots.ts) is dropped, not refused: it is counted in
 * `filtered`, present only when some were. The event's own agent decides (the pixel's navigator); the request's only when the event names none,
 * so a server that forwards a shopper's batch is not judged by its own agent.
 */
export async function ingestBatch(db: Db, orgId: string, batch: Parsed, opts: { userAgent?: string | null } = {}) {
  const valid = batch.events.filter((e) => e.event).map((e) => e.event!);
  const good = valid.filter((e) => !isBotUserAgent(eventUserAgent(e.context) ?? opts.userAgent));
  const filtered = valid.length - good.length;
  let accepted = 0;
  if (good.length) {
    const rows = await db.insert(events).values(good.map((e) => ({
      orgId, id: randomUUIDv7(), eventId: e.eventId, name: e.name, source: "browser" as const, clientId: e.clientId, sessionId: e.sessionId, occurredAt: e.occurredAt, context: e.context, data: e.data,
    }))).onConflictDoNothing().returning({ id: events.id });
    accepted = rows.length;
  }
  const rejected = batch.events.filter((e) => e.reason).map((e) => ({ index: e.index, reason: e.reason! }));
  return { accepted, duplicates: good.length - accepted, rejected, ...(filtered ? { filtered } : {}) };
}

export function collectRoutes(db: Db, now: () => Date = () => new Date(), opts: { assumeConsent?: boolean; orgId?: string } = {}, limiter = makeLimiter): Hono {
  const app = new Hono();
  const perClient = limiter({ name: "collect", max: 600, windowMs: 60_000 });
  app.use("*", orgScope());
  app.post("/api/consent", (c) => recordConsent(c, db, now(), opts.orgId));
  app.get("/api/privacy-settings", async (c: Context) => {
    const token = c.req.header("X-Shopify-Storefront-Access-Token") ?? c.req.header("Shopify-Storefront-Private-Token") ?? c.req.query("token") ?? undefined;
    const orgId = opts.orgId ?? await resolveByStorefrontToken(db, token);
    if (!orgId) return c.json({ error: "unknown storefront access token" }, 401);
    bindOrg(orgId);
    const settings = await readPrivacySettings(db, orgId);
    c.header("Cache-Control", "public, max-age=60");
    return c.json(settings);
  });
  app.post("/api/collect", async (c: Context) => {
    try {
      const text = await readBoundedText(c.req.raw, MAX_BODY_BYTES);
      if (text === null) throw new BatchError(413, "the body is too large");
      let raw: unknown;
      try { raw = JSON.parse(text); } catch { throw new BatchError(400, "the body must be JSON"); } // a beacon sends text/plain, so the type is not checked
      const region = [c.req.header("x-vercel-ip-country"), c.req.header("cf-ipcountry")].find((v) => v && /^[A-Z]{2}$/.test(v));
      const batch = parseBatch(raw, now(), { assumeConsent: opts.assumeConsent, region });
      const token = c.req.header("X-Shopify-Storefront-Access-Token") ?? c.req.header("Shopify-Storefront-Private-Token") ?? batch.token;
      const orgId = await resolveByStorefrontToken(db, token);
      if (!orgId) throw new BatchError(401, "unknown storefront access token");
      bindOrg(orgId);
      const wait = await clientRetryAfter(c, perClient, orgId);
      if (wait) return throttled(c, wait);

      const result = await ingestBatch(db, orgId, batch, { userAgent: c.req.header("user-agent") });
      if (result.accepted && !/(?:^|;\s*)_archway_cid=/.test(c.req.header("cookie") ?? "")) {
        const clientId = batch.cookieClientId ?? randomUUID();
        const secure = requestPublicOrigin(c.req.raw).startsWith("https://");
        const attrs = "Path=/; Max-Age=31536000; SameSite=Lax" + (secure ? "; Secure" : "");
        c.header("Set-Cookie", `_archway_cid=${clientId}; ${attrs}`, { append: true });
        c.header("Set-Cookie", `_archway_cid_server=1; ${attrs}`, { append: true });
      }
      return c.json(result, 202);
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  });
  return app;
}
