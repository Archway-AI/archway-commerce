// M10: a webhook delivery connects only to public addresses, and to the address it checked.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { EgressRefused, isPublicAddress, isPublicHost, pinnedFetch } from "./egress.ts";
import type { Resolver } from "./egress.ts";
import { deliverWebhooks, eventsConfigFromEnv, settleWebhookDeliveries } from "./webhooks.ts";
import type { EventsConfig } from "./webhooks.ts";

const answers = (...addresses: string[]): Resolver => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

describe("isPublicAddress", () => {
  test("accepts public addresses of both families", () => {
    for (const ip of ["93.184.216.34", "8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "2001:4860:4860::8888", "[2606:4700:4700::1111]"]) assert.equal(isPublicAddress(ip), true, ip);
  });
  test("refuses private, loopback, link-local, metadata, shared, reserved and multicast ranges, and IPv6 forms that embed them", () => {
    const refused = [
      "0.0.0.0", "10.1.2.3", "127.0.0.1", "127.9.9.9", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1", "100.127.255.255",
      "198.18.0.1", "192.0.0.8", "224.0.0.1", "240.0.0.1", "255.255.255.255",
      "::", "::1", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "2001:db8::1", "fec0::1",
      "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "64:ff9b::a9fe:a9fe", "2002:7f00:1::1", "2002:a9fe:a9fe::",
      "not-an-ip", "",
    ];
    for (const ip of refused) assert.equal(isPublicAddress(ip), false, ip);
  });
});

describe("IPv4-compatible IPv6 (::/96)", () => {
  // ::a.b.c.d is the long-deprecated IPv4-compatible form. Some stacks connect to the embedded IPv4 address, so it is refused whatever it embeds.
  test("is refused as an address and as a host, whatever IPv4 address its last 32 bits hold", () => {
    for (const ip of ["::7f00:1", "::127.0.0.1", "::a9fe:a9fe", "::169.254.169.254", "::a00:1", "::10.0.0.1", "::808:808", "::8.8.8.8", "0:0:0:0:0:0:7f00:1", "[::7f00:1]"]) {
      assert.equal(isPublicAddress(ip), false, ip);
      assert.equal(isPublicHost(ip), false, ip);
    }
    assert.equal(isPublicHost("[::7f00:1]"), false);
  });
  test("leaves the public addresses next to that range public", () => {
    for (const ip of ["2606:4700:4700::1111", "1::7f00:1", "::1:7f00:1", "::ffff:8.8.8.8", "64:ff9b::808:808"]) assert.equal(isPublicAddress(ip), true, ip);
  });
});

describe("IPv4-translated IPv6 (SIIT, ::ffff:0:0:0/96)", () => {
  // ::ffff:0:a.b.c.d is the stateless-translation form (RFC 7915). A translator forwards it to the IPv4 address in its last 32 bits, so it is refused
  // whatever it embeds. It is not the IPv4-mapped form (::ffff:a.b.c.d), which is judged by the address it maps.
  test("is refused as an address and as a host, whatever IPv4 address its last 32 bits hold", () => {
    for (const ip of ["::ffff:0:7f00:1", "::ffff:0:127.0.0.1", "::ffff:0:a9fe:a9fe", "::ffff:0:10.0.0.1", "::ffff:0:808:808", "::ffff:0:8.8.8.8", "0:0:0:0:ffff:0:7f00:1", "[::ffff:0:7f00:1]"]) {
      assert.equal(isPublicAddress(ip), false, ip);
      assert.equal(isPublicHost(ip), false, ip);
    }
  });
  test("leaves the mapped form of a public address, and the addresses next to the range, public", () => {
    for (const ip of ["::ffff:8.8.8.8", "::ffff:1:808:808", "0:0:0:1:ffff:0:808:808", "2606:4700:4700::1111"]) assert.equal(isPublicAddress(ip), true, ip);
  });
  test("a delivery to a name that resolves into it is refused", async () => {
    const f = pinnedFetch({ allowInsecure: false, resolve: answers("::ffff:0:7f00:1") });
    await assert.rejects(f("https://receiver.example/hook", { method: "POST", body: "{}" }), /not public/);
  });
});

describe("pinnedFetch", () => {
  const post = (fetcher: typeof fetch, url: string) => fetcher(url, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });

  test("refuses a name that resolves to a private address, either family, or to a mix with a private one", async () => {
    for (const set of [["127.0.0.1"], ["10.0.0.5"], ["169.254.169.254"], ["::1"], ["fd00::5"], ["::ffff:127.0.0.1"], ["93.184.216.34", "10.0.0.5"], ["2606:4700:4700::1111", "::1"]]) {
      const f = pinnedFetch({ allowInsecure: false, resolve: answers(...set) });
      await assert.rejects(post(f, "https://hooks.example.com/x"), (e: Error) => e instanceof EgressRefused || /refused/.test(e.message), set.join());
    }
  });

  test("refuses an address literal and a plain-http address without the local exception, before any lookup", async () => {
    let lookups = 0;
    const f = pinnedFetch({ allowInsecure: false, resolve: async () => { lookups++; return [{ address: "93.184.216.34", family: 4 }]; } });
    await assert.rejects(post(f, "https://127.0.0.1/x"), EgressRefused);
    await assert.rejects(post(f, "https://[::1]/x"), EgressRefused);
    await assert.rejects(post(f, "https://169.254.169.254/latest/meta-data"), EgressRefused);
    await assert.rejects(post(f, "http://hooks.example.com/x"), EgressRefused);
    assert.equal(lookups, 0);
  });

  test("with the local exception it connects to the one address it resolved, keeps the hostname in Host, and resolves once", async () => {
    const seen: { host?: string; body: string }[] = [];
    const server = createServer((req, res) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { seen.push({ host: req.headers.host, body: b }); res.writeHead(200).end("ok"); }); });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const port = (server.address() as AddressInfo).port;
    let lookups = 0;
    const f = pinnedFetch({ allowInsecure: true, resolve: async () => { lookups++; return [{ address: "127.0.0.1", family: 4 }]; } });
    const res = await post(f, `http://receiver.test:${port}/hook`);
    assert.equal(res.status, 200);
    assert.equal(seen[0].host, `receiver.test:${port}`);
    assert.equal(seen[0].body, "{}");
    assert.equal(lookups, 1);
    server.close();
  });

  test("does not follow a redirect", async () => {
    const server = createServer((_req, res) => res.writeHead(302, { location: "http://169.254.169.254/" }).end());
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const f = pinnedFetch({ allowInsecure: true, resolve: answers("127.0.0.1") });
    const res = await post(f, `http://receiver.test:${(server.address() as AddressInfo).port}/`);
    assert.equal(res.status, 302);
    server.close();
  });
});

describe("the live configuration", () => {
  test("the local-receiver exception is dropped in a live deployment", () => {
    assert.equal(eventsConfigFromEnv({ ARCHWAY_WEBHOOKS_ALLOW_HTTP: "1" }).allowInsecure, true);
    for (const env of [{ NODE_ENV: "production" }, { VERCEL_ENV: "production" }, { STRIPE_SECRET_KEY: "sk_live_x" }]) assert.equal(eventsConfigFromEnv({ ARCHWAY_WEBHOOKS_ALLOW_HTTP: "1", ...env }).allowInsecure, false, JSON.stringify(env));
  });
});

describe("a delivery whose receiver's DNS points inside", () => {
  let s: MockShop;
  const config: EventsConfig = { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false, resolve: answers("169.254.169.254") };
  before(async () => { s = await mockShop("egress", { events: config }); });
  after(async () => { await settleWebhookDeliveries(); await s.dropAll(); });

  test("is not sent, is recorded as failed and is retried later", async () => {
    const made = await s.ok("POST", "/webhooks", { topic: "PAGES_CREATE", webhookSubscription: { callbackUrl: "https://rebind.example.com/h" } }, 201);
    await settleWebhookDeliveries();
    await s.ok("POST", "/pages", { title: "Inside", handle: "inside", bodyHtml: "<p>x</p>" }, 201);
    await settleWebhookDeliveries();
    const res = await deliverWebhooks(s.db, config, { now: new Date(Date.now() + 1000) });
    assert.equal(res.delivered, 0);
    assert.equal(res.failed, 1);
    const list = await s.admin("GET", `/webhooks/${made.webhookSubscription.uuid}/deliveries`);
    const [delivery] = list.json.deliveries;
    assert.equal(delivery.status, "retrying");
    assert.equal(delivery.responseCode, null);
    assert.equal(delivery.lastError, "EgressRefused");
  });
});
