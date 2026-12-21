// The connector set a shop is wired to. Only stub adapters exist, so this builds them on the default transport, which sends nothing: it is the
// default for development and tests, and the place a real adapter is swapped in per port later. Reused ports (tax, analytics, content) come from
// the lanes that made them.
import { archwayContentSource } from "../content/sections/source.ts";
import { ga4Adapter, metaAdapter, segmentAdapter, tiktokAdapter } from "../serverevents/adapters.ts";
import { notConfigured } from "../tax/status.ts";
import type { Connectors } from "./ports.ts";
import { gorgiasStub, klaviyoStub, shipBobStub, slackStub } from "./stubs.ts";
import type { Transport } from "./stubs.ts";

export * from "./ports.ts";

/** Every port on a stub that sends nothing (or on `transport`, which a test passes to see what would have been sent). */
export function stubConnectors(transport?: Transport): Connectors {
  return {
    fulfilment: shipBobStub({ token: "stub", channelId: "0" }, transport),
    marketing: klaviyoStub({ apiKey: "stub", listId: "stub" }, transport),
    support: gorgiasStub({ domain: "stub", email: "stub@example.com", apiKey: "stub" }, transport),
    notifications: slackStub({ webhookUrl: "https://hooks.slack.com/services/stub" }, transport),
    tax: notConfigured,
    analytics: [ga4Adapter({ measurementId: "G-STUB", apiSecret: "stub" }), metaAdapter({ pixelId: "0", accessToken: "stub" }), tiktokAdapter({ pixelCode: "stub", accessToken: "stub" }), segmentAdapter({ writeKey: "stub" })],
    content: archwayContentSource(),
  };
}
