import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, test } from "node:test";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { outbox } from "../db/schema.ts";
import { deliverOutbox, outboxConfigFromEnv, settleBackgroundDeliveries } from "../webhooks/outbox.ts";
import {
  deliverWebhooks,
  eventsConfigFromEnv,
  findSubscription,
  parseWebhookShadowSinkUrl,
  sendTestNotification,
  settleWebhookDeliveries,
} from "./webhooks.ts";
import type { EventsConfig } from "./webhooks.ts";

type SinkHit = { method: string; url: string; headers: Record<string, string | string[] | undefined>; body: string };

async function startSink() {
  const hits: SinkHit[] = [];
  const server: Server = createServer(async (req: IncomingMessage, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    hits.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    hits,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

describe("parseWebhookShadowSinkUrl", () => {
  test("accepts valid http/https base URLs and strips trailing slashes", () => {
    assert.equal(parseWebhookShadowSinkUrl(undefined), undefined);
    assert.equal(parseWebhookShadowSinkUrl("   "), undefined);
    assert.equal(parseWebhookShadowSinkUrl("http://127.0.0.1:4499/"), "http://127.0.0.1:4499");
    assert.equal(parseWebhookShadowSinkUrl("https://sink.internal/base///"), "https://sink.internal/base");
  });

  test("fails closed on malformed or unsafe URLs", () => {
    for (const bad of [
      "not-a-url",
      "ftp://sink.example.com",
      "http://user:pass@127.0.0.1:4499",
      "https://sink.example.com?foo=bar",
      "https://sink.example.com#frag",
    ]) {
      assert.throws(() => parseWebhookShadowSinkUrl(bad), /WEBHOOKS_SHADOW_SINK_URL/, bad);
    }
  });
});

describe("WEBHOOKS_SHADOW_SINK_URL rewrites subscriber webhooks and storefront outbox", () => {
  let s: MockShop;
  let sink: Awaited<ReturnType<typeof startSink>>;
  const PRINTER_URL = "https://printer.example.com/jobs";
  const STOREFRONT_URL = "https://shop.example.com/api/webhooks/shopify";

  before(async () => {
    sink = await startSink();
    const config: EventsConfig = {
      key: "test-webhook-key-not-a-secret",
      allowInsecure: false,
      shopDomain: "storybook.example",
      inline: false,
      shadowSinkUrl: sink.baseUrl,
    };
    s = await mockShop("shadow_sink", { events: config });
  });

  after(async () => {
    await settleWebhookDeliveries();
    await settleBackgroundDeliveries();
    await s.dropAll();
    await sink.close();
  });

  beforeEach(() => {
    sink.hits.length = 0;
  });

  test("subscriber webhook targeting https://printer.example.com/jobs hits ONLY shadow sink (even with allowInsecure=false and no custom fetch)", async () => {
    const made = await s.ok("POST", "/webhooks", {
      topic: "PAGES_CREATE",
      webhookSubscription: { callbackUrl: PRINTER_URL },
    }, 201);
    await settleWebhookDeliveries();
    await s.ok("POST", "/pages", { title: "Book Spec", handle: "book-spec", bodyHtml: "<p>hello</p>" }, 201);
    await settleWebhookDeliveries();

    // Real pinnedFetch with allowInsecure=false and a resolver that fails if printer.example.com is EVER resolved!
    const resolvedHosts: string[] = [];
    const config: EventsConfig = {
      ...eventsConfigFromEnv({
        ARCHWAY_WEBHOOK_KEY: "test-webhook-key-not-a-secret",
        WEBHOOKS_SHADOW_SINK_URL: sink.baseUrl,
      }),
      inline: false,
      resolve: async (host) => {
        resolvedHosts.push(host);
        throw new Error(`unexpected DNS resolution for ${host}`);
      },
    };
    assert.equal(config.shadowSinkUrl, sink.baseUrl);
    assert.equal(config.allowInsecure, false);

    const res = await deliverWebhooks(s.db, config, { now: new Date(Date.now() + 1000) });
    assert.equal(res.delivered, 1);
    assert.equal(res.failed, 0);
    assert.deepEqual(resolvedHosts, [], "printer.example.com must never even be DNS-resolved");
    assert.equal(sink.hits.length, 1);
    assert.equal(sink.hits[0].method, "POST");
    assert.equal(sink.hits[0].url, `/webhook/commerce/${encodeURIComponent("pages/create")}`);
    assert.equal(sink.hits[0].headers["x-archway-shadow-mode"], "1");
    assert.equal(sink.hits[0].headers["x-archway-shadow-original-target"], PRINTER_URL);
    assert.equal(sink.hits[0].headers["x-shopify-topic"], "pages/create");
    assert.equal(sink.hits[0].headers["authorization"], undefined);
    assert.equal(JSON.parse(sink.hits[0].body).handle, "book-spec");

    // sendTestNotification must also route ONLY to the shadow sink!
    sink.hits.length = 0;
    const sub = await findSubscription(s.db, s.orgId, made.webhookSubscription.uuid);
    assert.ok(sub);
    const seenUrls: string[] = [];
    const spyingFetch: typeof fetch = async (input, init) => {
      seenUrls.push(String(input));
      return fetch(input, init);
    };
    const testResult = await sendTestNotification(s.db, config, s.orgId, sub, { fetch: spyingFetch, reveal: true });
    assert.equal(testResult.sent, true);
    assert.equal(testResult.status, 200);
    assert.deepEqual(seenUrls, [`${sink.baseUrl}/webhook/commerce/${encodeURIComponent("pages/create")}`]);
    assert.ok(seenUrls.every((u) => !u.includes("printer.example.com")));
    assert.equal(sink.hits.length, 1);
    assert.equal(sink.hits[0].headers["x-archway-shadow-mode"], "1");
    assert.equal(sink.hits[0].headers["x-archway-shadow-original-target"], PRINTER_URL);
  });

  test("storefront outbox delivery rewrites target to shadow sink, never contacts original storefront, and scrubs protection bypass header", async () => {
    await s.db.delete(outbox);
    const id = randomUUIDv7();
    await s.db.insert(outbox).values({
      orgId: s.orgId,
      id,
      topic: "products/update",
      payload: { id: 9001, handle: "story-book" },
    });

    const outboxConfig = outboxConfigFromEnv({
      ARCHWAY_STOREFRONT_WEBHOOK_URL: STOREFRONT_URL,
      SHOPIFY_WEBHOOK_SECRET: "whsec-shadow-fixture",
      ARCHWAY_STOREFRONT_PROTECTION_BYPASS: "super-secret-vercel-bypass",
      WEBHOOKS_SHADOW_SINK_URL: sink.baseUrl,
    });
    assert.equal(outboxConfig.shadowSinkUrl, sink.baseUrl);

    const seenUrls: string[] = [];
    const spyingFetch: typeof fetch = async (input, init) => {
      seenUrls.push(String(input));
      return fetch(input, init);
    };
    const res = await deliverOutbox(s.db, { ...outboxConfig, onlyOrgId: s.orgId }, { fetch: spyingFetch });
    assert.equal(res.delivered, 1);
    assert.equal(res.failed, 0);
    assert.deepEqual(seenUrls, [`${sink.baseUrl}/webhook/commerce/${encodeURIComponent("products/update")}`]);
    assert.ok(seenUrls.every((u) => !u.includes("shop.example.com")));
    assert.equal(sink.hits.length, 1);
    assert.equal(sink.hits[0].headers["x-archway-shadow-mode"], "1");
    assert.equal(sink.hits[0].headers["x-archway-shadow-original-target"], STOREFRONT_URL);
    assert.equal(sink.hits[0].headers["x-vercel-protection-bypass"], undefined, "protection bypass secret must be scrubbed in shadow mode");
  });

  test("process.env.WEBHOOKS_SHADOW_SINK_URL intercepts even when EventsConfig did not pass shadowSinkUrl explicitly", async () => {
    await s.ok("POST", "/pages", { title: "Env Intercept", handle: "env-intercept", bodyHtml: "<p>hi</p>" }, 201);
    await settleWebhookDeliveries();
    const prev = process.env.WEBHOOKS_SHADOW_SINK_URL;
    process.env.WEBHOOKS_SHADOW_SINK_URL = sink.baseUrl;
    const seenUrls: string[] = [];
    try {
      const config: EventsConfig = {
        key: "test-webhook-key-not-a-secret",
        allowInsecure: false,
        shopDomain: "storybook.example",
        inline: false,
      };
      const res = await deliverWebhooks(s.db, config, {
        now: new Date(Date.now() + 2000),
        fetch: async (input, init) => {
          seenUrls.push(String(input));
          return fetch(input, init);
        },
      });
      assert.equal(res.delivered, 1);
      assert.deepEqual(seenUrls, [`${sink.baseUrl}/webhook/commerce/${encodeURIComponent("pages/create")}`]);
      assert.ok(seenUrls.every((u) => !u.includes("printer.example.com")));
    } finally {
      if (prev === undefined) delete process.env.WEBHOOKS_SHADOW_SINK_URL;
      else process.env.WEBHOOKS_SHADOW_SINK_URL = prev;
    }
  });

  test("invalid WEBHOOKS_SHADOW_SINK_URL fails closed and never contacts printer.example.com", async () => {
    await s.ok("POST", "/pages", { title: "Fail Closed", handle: "fail-closed", bodyHtml: "<p>x</p>" }, 201);
    await settleWebhookDeliveries();
    const seenUrls: string[] = [];
    const config: EventsConfig = {
      key: "test-webhook-key-not-a-secret",
      allowInsecure: false,
      shopDomain: "storybook.example",
      inline: false,
      shadowSinkUrl: "not-a-valid-url",
    };
    await assert.rejects(
      deliverWebhooks(s.db, config, {
        now: new Date(Date.now() + 3000),
        fetch: async (input) => {
          seenUrls.push(String(input));
          return new Response("ok", { status: 200 });
        },
      }),
      /WEBHOOKS_SHADOW_SINK_URL/,
    );
    assert.deepEqual(seenUrls, []);
  });
});
