// Adapters for the four platforms. Each builds the request its platform documents (field names and units as the platforms define them) and is
// contract-tested against that shape; the transport it is given decides whether it is sent (port.ts). Credentials come from the caller (never
// logged, never in an event).
import { hashEmail, major, makeAdapter, noNetwork } from "./port.ts";
import type { ServerEvent, ServerEventsAdapter, ServerTransport } from "./port.ts";
import { settingsFromEnv } from "../shop/settings.ts";

const json = { "content-type": "application/json" };
const seconds = (d: Date) => Math.floor(d.getTime() / 1000);

/** GA4 Measurement Protocol. `transaction_id` is what GA4 dedupes purchases on; the event_id rides along as a parameter. */
export function ga4Adapter(cfg: { measurementId: string; apiSecret: string }, transport: ServerTransport = noNetwork): ServerEventsAdapter {
  return makeAdapter("ga4", (e) => {
    if (e.name === "fulfillment") return null;
    const base = { event_id: e.eventId, transaction_id: e.orderId, currency: e.currency, value: major(e.amountMinor, e.currency) };
    return {
      url: `https://www.google-analytics.com/mp/collect?measurement_id=${encodeURIComponent(cfg.measurementId)}&api_secret=${encodeURIComponent(cfg.apiSecret)}`,
      headers: json,
      body: { client_id: e.clientId ?? `server.${e.orderId}`, timestamp_micros: e.occurredAt.getTime() * 1000, events: [{ name: e.name === "purchase" ? "purchase" : "refund", params: base }] },
    };
  }, transport);
}

/** Meta Conversions API. Purchase is a standard event; Refund is a custom one. `event_id` dedupes against the browser pixel's. */
export function metaAdapter(cfg: { pixelId: string; accessToken: string; apiVersion?: string }, transport: ServerTransport = noNetwork): ServerEventsAdapter {
  return makeAdapter("meta", (e) => {
    if (e.name === "fulfillment") return null;
    return {
      url: `https://graph.facebook.com/${cfg.apiVersion ?? "v21.0"}/${encodeURIComponent(cfg.pixelId)}/events`,
      headers: { ...json, authorization: `Bearer ${cfg.accessToken}` },
      body: {
        data: [{
          event_name: e.name === "purchase" ? "Purchase" : "Refund", event_time: seconds(e.occurredAt), event_id: e.eventId, action_source: "website",
          // fbp and fbc are sent as the cookies hold them; the address and user agent unhashed: the Conversions API's customer information parameters.
          user_data: {
            ...(e.emailHash ? { em: [e.emailHash] } : {}), ...(e.clientId ? { external_id: [e.clientId] } : {}),
            ...(e.match?.fbp ? { fbp: e.match.fbp } : {}), ...(e.match?.fbc ? { fbc: e.match.fbc } : {}),
            ...(e.match?.ipAddress ? { client_ip_address: e.match.ipAddress } : {}), ...(e.match?.userAgent ? { client_user_agent: e.match.userAgent } : {}),
          },
          custom_data: { currency: e.currency, value: major(e.amountMinor, e.currency), order_id: e.orderId },
        }],
      },
    };
  }, transport);
}

/** TikTok Events API. Only a purchase has a standard event (CompletePayment). */
export function tiktokAdapter(cfg: { pixelCode: string; accessToken: string }, transport: ServerTransport = noNetwork): ServerEventsAdapter {
  return makeAdapter("tiktok", (e) => {
    if (e.name !== "purchase") return null;
    return {
      url: "https://business-api.tiktok.com/open_api/v1.3/event/track/",
      headers: { ...json, "access-token": cfg.accessToken },
      body: {
        event_source: "web", event_source_id: cfg.pixelCode,
        data: [{ event: "CompletePayment", event_time: seconds(e.occurredAt), event_id: e.eventId, user: { ...(e.emailHash ? { email: e.emailHash } : {}), ...(e.match?.ipAddress ? { ip: e.match.ipAddress } : {}), ...(e.match?.userAgent ? { user_agent: e.match.userAgent } : {}) }, properties: { currency: e.currency, value: major(e.amountMinor, e.currency), order_id: e.orderId } }],
      },
    };
  }, transport);
}

/** Segment HTTP Tracking API. `messageId` is the dedupe key Segment uses. The write key goes in HTTP basic auth, as Segment documents. */
export function segmentAdapter(cfg: { writeKey: string }, transport: ServerTransport = noNetwork): ServerEventsAdapter {
  const names = { purchase: "Order Completed", refund: "Order Refunded", fulfillment: "Order Fulfilled" } as const;
  return makeAdapter("segment", (e: ServerEvent) => ({
    url: "https://api.segment.io/v1/track",
    headers: { ...json, authorization: `Basic ${Buffer.from(`${cfg.writeKey}:`).toString("base64")}` },
    body: {
      ...(e.clientId ? { anonymousId: e.clientId } : { userId: e.emailHash ?? `order.${e.orderId}` }), event: names[e.name], messageId: e.eventId, timestamp: e.occurredAt.toISOString(),
      ...(e.match?.ipAddress || e.match?.userAgent ? { context: { ...(e.match.ipAddress ? { ip: e.match.ipAddress } : {}), ...(e.match.userAgent ? { userAgent: e.match.userAgent } : {}) } } : {}),
      properties: { order_id: e.orderId, ...(e.orderNumber ? { number: e.orderNumber } : {}), currency: e.currency, ...(e.name === "purchase" ? { total: major(e.amountMinor, e.currency), revenue: major(e.amountMinor, e.currency) } : {}),
        ...(e.name === "refund" ? { total: major(e.amountMinor, e.currency) } : {}), ...(e.trackingNumber ? { tracking_number: e.trackingNumber } : {}) },
    },
  }), transport);
}

/** The adapters an environment configures (a platform with no credentials is off). Nothing is sent unless a live transport is passed (transportFromEnv). */
export function adaptersFromEnv(env: NodeJS.ProcessEnv, transport?: ServerTransport, settings = settingsFromEnv(env)): ServerEventsAdapter[] {
  const out: ServerEventsAdapter[] = [];
  const s = settings.serverEvents;
  if (s.ga4MeasurementId && s.ga4ApiSecret) out.push(ga4Adapter({ measurementId: s.ga4MeasurementId, apiSecret: s.ga4ApiSecret }, transport));
  if (s.metaPixelId && s.metaCapiToken) out.push(metaAdapter({ pixelId: s.metaPixelId, accessToken: s.metaCapiToken }, transport));
  if (s.tiktokPixelCode && s.tiktokEventsToken) out.push(tiktokAdapter({ pixelCode: s.tiktokPixelCode, accessToken: s.tiktokEventsToken }, transport));
  if (s.segmentWriteKey) out.push(segmentAdapter({ writeKey: s.segmentWriteKey }, transport));
  return out;
}
export { hashEmail };
