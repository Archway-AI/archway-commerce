// The live HTTP transport for the server-side events port. Dry-run is the default: nothing is sent unless the deployment sets
// SERVER_EVENTS_LIVE=1, and SERVER_EVENTS_DRY_RUN=1 stops it again. A live send goes only to the one host each platform documents, over https,
// with no redirects, and gives up after 10 seconds; its error says what failed and never the address or a secret. Every fetch here is a fake:
// the process's own fetch is replaced by one that fails the test if anything reaches it.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { adaptersFromEnv, ga4Adapter, metaAdapter, segmentAdapter, tiktokAdapter } from "./adapters.ts";
import { PROVIDER_HOSTS, fetchTransport, noNetwork, transportFromEnv } from "./port.ts";
import type { ServerEvent } from "./port.ts";

const purchase: ServerEvent = { eventId: "purchase_1000000000042", name: "purchase", occurredAt: new Date("2026-12-01T12:00:00Z"), orderId: "1000000000042", currency: "USD", amountMinor: 4299, clientId: "cid-1" };
const credentials = {
  GA4_MEASUREMENT_ID: "G-TEST000000", GA4_API_SECRET: "ga4-secret-not-real", META_PIXEL_ID: "100000000000001", META_CAPI_TOKEN: "meta-token-not-real",
  TIKTOK_PIXEL_CODE: "TTPIXEL0001", TIKTOK_EVENTS_TOKEN: "tiktok-token-not-real", SEGMENT_WRITE_KEY: "segment-key-not-real",
};

type Call = { url: string; init: RequestInit };
const fakeFetch = (respond: (call: Call) => Promise<Response> | Response = () => new Response(null, { status: 204 })) => {
  const calls: Call[] = [];
  const fetch = (async (url: string | URL, init: RequestInit = {}) => { const call = { url: String(url), init }; calls.push(call); return respond(call); }) as typeof globalThis.fetch;
  return { fetch, calls };
};

describe("the live server-events transport", () => {
  const realFetch = globalThis.fetch;
  before(() => { globalThis.fetch = (async () => { throw new Error("TRIPWIRE: a test reached the real network"); }) as typeof globalThis.fetch; });
  after(() => { globalThis.fetch = realFetch; });

  test("dry-run is the default: without SERVER_EVENTS_LIVE=1, or with SERVER_EVENTS_DRY_RUN=1, nothing is fetched", async () => {
    for (const env of [{}, { SERVER_EVENTS_LIVE: "true" }, { SERVER_EVENTS_LIVE: "1", SERVER_EVENTS_DRY_RUN: "1" }, { SERVER_EVENTS_DRY_RUN: "0" }]) {
      const { fetch, calls } = fakeFetch();
      const transport = transportFromEnv(env, fetch);
      assert.equal(transport, noNetwork, `dry-run for ${JSON.stringify(env)}`);
      for (const adapter of adaptersFromEnv({ ...credentials, ...env }, transport)) assert.deepEqual(await adapter.send(purchase), { ok: true });
      assert.equal(calls.length, 0, `no request for ${JSON.stringify(env)}`);
    }
  });

  test("live: each platform's request is posted to its own host, as JSON, with no redirects and a time limit", async () => {
    const { fetch, calls } = fakeFetch();
    const env = { ...credentials, SERVER_EVENTS_LIVE: "1" };
    for (const adapter of adaptersFromEnv(env, transportFromEnv(env, fetch))) assert.deepEqual(await adapter.send(purchase), { ok: true });
    assert.deepEqual(calls.map((c) => new URL(c.url).host), ["www.google-analytics.com", "graph.facebook.com", "business-api.tiktok.com", "api.segment.io"]);
    for (const c of calls) {
      assert.equal(new URL(c.url).protocol, "https:");
      assert.equal(c.init.method, "POST");
      assert.equal(c.init.redirect, "error");
      assert.ok(c.init.signal instanceof AbortSignal, "a time limit");
      assert.equal(typeof c.init.body, "string");
      assert.equal(JSON.parse(c.init.body as string) !== null, true);
      assert.equal((c.init.headers as Record<string, string>)["content-type"], "application/json");
    }
  });

  test("a request to any other host, or over http, is refused before anything is fetched", async () => {
    const { fetch, calls } = fakeFetch();
    const send = fetchTransport({ fetch });
    for (const [url, provider] of [
      ["https://evil.example/mp/collect", "ga4"], ["http://www.google-analytics.com/mp/collect", "ga4"], ["https://graph.facebook.com/v21.0/1/events", "ga4"],
      ["https://www.google-analytics.com.evil.example/mp/collect", "ga4"], ["https://api.segment.io:8443/v1/track", "segment"], ["https://user@api.segment.io/v1/track", "segment"],
    ] as const) {
      await assert.rejects(send({ url, headers: {}, body: {} }, provider), /not allowed/, `${provider} ${url}`);
    }
    assert.equal(calls.length, 0);
    assert.deepEqual(PROVIDER_HOSTS, { ga4: "www.google-analytics.com", meta: "graph.facebook.com", tiktok: "business-api.tiktok.com", segment: "api.segment.io" });
    // Through an adapter, a refusal is a failure that retrying cannot fix.
    const adapter = ga4Adapter({ measurementId: "G-1", apiSecret: "s" }, (request) => send({ ...request, url: request.url.replace("www.google-analytics.com", "evil.example") }, "ga4"));
    const outcome = await adapter.send(purchase);
    assert.equal(typeof outcome === "object" && !outcome.ok && outcome.retryable, false);
  });

  test("a platform that does not answer in time is given up on, and the failure can be retried", async () => {
    const { fetch } = fakeFetch(({ init }) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason))));
    const adapter = metaAdapter({ pixelId: "1", accessToken: "meta-token-not-real" }, fetchTransport({ fetch, timeoutMs: 20 }));
    const outcome = await adapter.send(purchase);
    assert.ok(typeof outcome === "object" && !outcome.ok);
    assert.equal(outcome.retryable, true);
    assert.match(outcome.error, /timed out/i);
  });

  test("an error names what failed, never the address (GA4's secret is in it) or a token", async () => {
    const { fetch } = fakeFetch(({ url, init }) => { throw new TypeError(`fetch failed: ${url} ${JSON.stringify(init.headers)}`); });
    const transport = fetchTransport({ fetch });
    const outcomes = await Promise.all([
      ga4Adapter({ measurementId: "G-1", apiSecret: "ga4-secret-not-real" }, transport).send(purchase),
      metaAdapter({ pixelId: "1", accessToken: "meta-token-not-real" }, transport).send(purchase),
      tiktokAdapter({ pixelCode: "P", accessToken: "tiktok-token-not-real" }, transport).send(purchase),
      segmentAdapter({ writeKey: "segment-key-not-real" }, transport).send(purchase),
    ]);
    for (const outcome of outcomes) {
      assert.ok(typeof outcome === "object" && !outcome.ok);
      assert.equal(outcome.retryable, true);
      assert.doesNotMatch(outcome.error, /not-real|google-analytics|facebook|tiktok\.com|segment\.io|http/);
    }
  });

  test("the platform's answer decides the outcome as before: 2xx sent, 429 and 5xx retried, another 4xx not", async () => {
    for (const [status, expected] of [[200, { ok: true }], [429, { ok: false, error: "HTTP 429", retryable: true }], [503, { ok: false, error: "HTTP 503", retryable: true }], [400, { ok: false, error: "HTTP 400", retryable: false }]] as const) {
      const { fetch } = fakeFetch(() => new Response("{}", { status }));
      assert.deepEqual(await segmentAdapter({ writeKey: "k" }, fetchTransport({ fetch })).send(purchase), expected);
    }
  });
});

describe("match signals in the platforms' requests", () => {
  const match = { fbp: "fb.1.1700000000000.1234567890", fbc: "fb.1.1700000000000.AbCdEf123", gclid: "Cj0KCQiA-test_gclid", userAgent: "TestBrowser/1.0", ipAddress: "203.0.113.7" };
  const withMatch: ServerEvent = { ...purchase, match };

  test("Meta gets fbp, fbc, the address and the user agent in user_data, as the Conversions API names them", () => {
    const data = (metaAdapter({ pixelId: "1", accessToken: "t" }).build(withMatch)!.body as any).data[0];
    assert.deepEqual(data.user_data, { external_id: ["cid-1"], fbp: match.fbp, fbc: match.fbc, client_ip_address: match.ipAddress, client_user_agent: match.userAgent });
  });

  test("TikTok gets the address and the user agent in user", () => {
    const data = (tiktokAdapter({ pixelCode: "P", accessToken: "t" }).build(withMatch)!.body as any).data[0];
    assert.deepEqual(data.user, { ip: match.ipAddress, user_agent: match.userAgent });
  });

  test("Segment gets the address and the user agent in context", () => {
    const body = segmentAdapter({ writeKey: "k" }).build(withMatch)!.body as any;
    assert.deepEqual(body.context, { ip: match.ipAddress, userAgent: match.userAgent });
  });

  test("GA4 is unchanged, and an event without match signals builds exactly what it did", () => {
    assert.deepEqual(ga4Adapter({ measurementId: "G", apiSecret: "s" }).build(withMatch), ga4Adapter({ measurementId: "G", apiSecret: "s" }).build(purchase));
    assert.equal((segmentAdapter({ writeKey: "k" }).build(purchase)!.body as any).context, undefined);
    assert.deepEqual((metaAdapter({ pixelId: "1", accessToken: "t" }).build(purchase)!.body as any).data[0].user_data, { external_id: ["cid-1"] });
  });
});
