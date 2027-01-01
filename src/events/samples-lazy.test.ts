import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { mockShop } from "../content/test-support.ts";
import { findSubscription, sendTestNotification } from "./webhooks.ts";
import type { EventsConfig } from "./webhooks.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

describe("events/webhooks lazy Shopify samples loading", () => {
  test("importing src/events/webhooks.ts does not eagerly load src/events/shopify/samples.ts", () => {
    const entryUrl = pathToFileURL(resolve(REPO_ROOT, "src/events/webhooks.ts")).href;
    const script = `
      import { registerHooks } from "node:module";
      const loaded = new Set();
      registerHooks({
        load(url, context, nextLoad) {
          const marker = "/src/";
          const idx = url.indexOf(marker);
          if (idx !== -1 && url.endsWith(".ts")) {
            loaded.add(url.slice(idx + marker.length));
          }
          return nextLoad(url, context);
        },
      });
      await import(${JSON.stringify(entryUrl)});
      process.stdout.write(JSON.stringify({ hasSamples: loaded.has("events/shopify/samples.ts") }));
    `;
    const stdout = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const out = JSON.parse(stdout) as { hasSamples: boolean };
    assert.equal(out.hasSamples, false, "events/webhooks.ts must not eagerly import events/shopify/samples.ts");
  });

  test("sendTestNotification lazily loads Shopify sample payloads for shopify_v1 subscriptions", async (t) => {
    const config: EventsConfig = { key: "test-webhook-key-samples-lazy", allowInsecure: false, shopDomain: "mock.example", inline: false };
    const shop = await mockShop("wh_samples_lazy", { events: config });
    t.after(() => shop.dropAll());

    const created = await shop.admin("POST", "/webhooks", {
      topic: "products/update",
      webhookSubscription: { callbackUrl: "https://app.example.com/test-sample" },
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const sub = await findSubscription(shop.db, shop.orgId, created.json.webhookSubscription.uuid);
    assert.ok(sub);

    const sentBodies: Record<string, unknown>[] = [];
    const spyingFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const res = await sendTestNotification(shop.db, config, shop.orgId, sub, { fetch: spyingFetch, reveal: true });
    assert.equal(res.sent, true);
    assert.equal(res.status, 200);
    assert.equal(res.topic, "products/update");
    assert.equal(sentBodies.length, 1);
    assert.ok(typeof sentBodies[0].admin_graphql_api_id === "string", "expected real Shopify products/update sample payload");
    assert.equal(sentBodies[0].note, undefined, "must load real sample from shopify/samples.ts, not fallback stub");
  });
});
