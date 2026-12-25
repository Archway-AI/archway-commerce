// GET /admin/v1/orgs/:orgId/customer-events: what Settings > Customer events shows. Read only: the engine has one browser pixel (the Archway pixel, which
// posts to /api/collect); custom pixels are their own routes (src/pixels/store.ts, GET /custom-pixels). Each pixel says what consent it needs, taken from src/collect/validate.ts. The server-side
// destinations (GA4, Meta, TikTok, Segment) are Archway Commerce > Server-side events (readServerDestinations): Shopify's page has no such thing.
import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { Hono } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { events, serverEventDeliveries } from "../db/schema.ts";
import { assumeConsentFromEnv } from "../ops/deployment.ts";
import { currentShopSettings, type ShopSettings } from "../shop/settings.ts";

const DAY = 24 * 3_600_000;

export async function readCustomerEvents(db: Parameters<Parameters<AdminKit["read"]>[0]>[0], orgId: string, now = new Date(), env: NodeJS.ProcessEnv = process.env) {
  const since = new Date(now.getTime() - 7 * DAY);
  const settings = await currentShopSettings(db, orgId);
  const assumeConsent = assumeConsentFromEnv(env, {}, settings);
  const browser = await db.select({ name: events.name, n: sql<number>`count(*)::int`, last: sql<Date>`max(${events.occurredAt})` }).from(events)
    .where(and(eq(events.orgId, orgId), eq(events.source, "browser"), gte(events.occurredAt, since))).groupBy(events.name).orderBy(desc(sql`count(*)`));
  const total = browser.reduce((n, e) => n + e.n, 0);
  const last = browser.reduce<Date | null>((best, e) => (!best || new Date(e.last) > best ? new Date(e.last) : best), null);
  return {
    pixels: [
      {
        id: "archway-pixel", name: "Archway pixel", type: "browser", status: "connected", publicId: null,
        privacy: {
          analytics: true, marketing: false,
          note: "Sends nothing until the shopper grants analytics consent. Advertising click ids are kept only with marketing consent.",
        },
        events7d: total, lastEventAt: last?.toISOString() ?? null,
      },
    ],
    customPixels: { supported: true, note: "Custom pixels run on the checkout and thank-you pages, each in a sandbox with no access to the page. Only an owner adds or changes one." },
    assumeConsent,
    events: browser.map((e) => ({ name: e.name, count: e.n })),
  };
}

/** Archway Commerce > Server-side events: each destination, whether its id and secret are set (never the secret), and its sends in the last 7 days. */
export async function readServerDestinations(db: Parameters<Parameters<AdminKit["read"]>[0]>[0], orgId: string, settings: ShopSettings, now = new Date()) {
  const since = new Date(now.getTime() - 7 * DAY);
  const s = settings.serverEvents;
  const sends = await db.select({ provider: serverEventDeliveries.provider, status: serverEventDeliveries.status, n: sql<number>`count(*)::int` }).from(serverEventDeliveries)
    .where(and(eq(serverEventDeliveries.orgId, orgId), gte(serverEventDeliveries.updatedAt, since))).groupBy(serverEventDeliveries.provider, serverEventDeliveries.status);
  const sent = (provider: string, status: string) => sends.find((x) => x.provider === provider && x.status === status)?.n ?? 0;
  const destination = (id: string, name: string, connected: boolean) => ({ id, name, status: connected ? "connected" : "not_connected", sent7d: sent(id, "sent"), failed7d: sent(id, "failed") });
  return [
    destination("ga4", "Google Analytics 4", Boolean(s.ga4MeasurementId && s.ga4ApiSecret)),
    destination("meta", "Meta Conversions API", Boolean(s.metaPixelId && s.metaCapiToken)),
    destination("tiktok", "TikTok Events API", Boolean(s.tiktokPixelCode && s.tiktokEventsToken)),
    destination("segment", "Segment", Boolean(s.segmentWriteKey)),
  ];
}

export function registerCustomerEventsRoutes(app: Hono, kit: AdminKit): void {
  app.get(`${kit.org}/customer-events`, kit.read((db, orgId) => readCustomerEvents(db, orgId)));
}
