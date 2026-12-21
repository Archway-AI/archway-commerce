// Shipping connection tests: fixed read-only routes, the shop's own sealed credentials, and nothing of the provider's reply or the credential in a result
// or an error. Every request goes to an injected transport: no test reaches the network.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkPaymentConnection, probeProvider } from "./payment-probes.ts";
import { settingsFromEnv } from "./settings.ts";
import type { ShopSettings } from "./settings.ts";

const SECRET = "fixture-secret-value";
const withShipping = (shipping: ShopSettings["shipping"]): ShopSettings => ({ ...settingsFromEnv({}), shipping });
const LIVE_ALLOWED = { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" };

function recorder(reply: (request: Request) => Response | Promise<Response> = () => Response.json({ secret: SECRET })) {
  const calls: { request: Request; init: RequestInit }[] = [];
  const transport: typeof fetch = async (input, init = {}) => {
    const request = new Request(input, init);
    calls.push({ request, init });
    return reply(request);
  };
  return { calls, transport };
}

const basic = (user: string, password: string) => "Basic " + Buffer.from(user + ":" + password).toString("base64");

describe("shipping providers in the connection test", () => {
  test("probeProvider accepts the four shipping providers and nothing else", () => {
    for (const provider of ["shipengine", "easypost", "shipbob", "shipstation"]) assert.equal(probeProvider({ provider }), provider);
    for (const body of [{ provider: "fedex" }, { provider: "shipengine", extra: 1 }, { provider: 1 }, {}]) {
      assert.throws(() => probeProvider(body as Record<string, unknown>), /shipping provider/);
    }
  });

  const cases: {
    provider: "shipengine" | "easypost" | "shipbob" | "shipstation";
    shipping: ShopSettings["shipping"];
    env: NodeJS.ProcessEnv;
    url: string;
    header: [string, string];
    mode: "test" | "live";
  }[] = [
    { provider: "shipengine", shipping: { shipengineApiKey: " TEST_" + SECRET + " " }, env: {}, url: "https://api.shipengine.com/v1/carriers", header: ["api-key", "TEST_" + SECRET], mode: "test" },
    { provider: "easypost", shipping: { easypostApiKey: "EZTK" + SECRET }, env: {}, url: "https://api.easypost.com/v2/shipments?page_size=1", header: ["authorization", basic("EZTK" + SECRET, "")], mode: "test" },
    { provider: "shipbob", shipping: { shipbobToken: SECRET, shipbobEnvironment: "sandbox" }, env: {}, url: "https://sandbox-api.shipbob.com/2026-07/channel", header: ["authorization", "Bearer " + SECRET], mode: "test" },
    { provider: "shipbob", shipping: { shipbobToken: SECRET }, env: LIVE_ALLOWED, url: "https://api.shipbob.com/2026-07/channel", header: ["authorization", "Bearer " + SECRET], mode: "live" },
    { provider: "shipstation", shipping: { shipstationApiKey: "key", shipstationApiSecret: SECRET }, env: LIVE_ALLOWED, url: "https://ssapi.shipstation.com/stores", header: ["authorization", basic("key", SECRET)], mode: "live" },
    { provider: "shipengine", shipping: { shipengineApiKey: "live-" + SECRET }, env: LIVE_ALLOWED, url: "https://api.shipengine.com/v1/carriers", header: ["api-key", "live-" + SECRET], mode: "live" },
    { provider: "easypost", shipping: { easypostApiKey: "EZAK" + SECRET }, env: LIVE_ALLOWED, url: "https://api.easypost.com/v2/shipments?page_size=1", header: ["authorization", basic("EZAK" + SECRET, "")], mode: "live" },
  ];

  for (const { provider, shipping, env, url, header, mode } of cases) {
    test(`${provider} (${mode}) makes one GET to ${url} with redirects refused and a 10 s deadline, and returns no reply text`, async () => {
      const { calls, transport } = recorder();
      const result = await checkPaymentConnection(provider, withShipping(shipping), env, transport);
      assert.equal(calls.length, 1);
      const [{ request, init }] = calls;
      assert.equal(request.url, url);
      assert.equal(request.method, "GET");
      assert.equal(init.redirect, "error");
      assert.ok(init.signal instanceof AbortSignal);
      assert.equal(init.body, undefined);
      assert.equal(request.headers.get(header[0]), header[1]);
      assert.equal(result.ok, true);
      assert.equal(result.provider, provider);
      assert.equal(result.mode, mode);
      assert.match(result.summary, /^Connected to /);
      assert.doesNotMatch(JSON.stringify(result), new RegExp(SECRET));
    });
  }

  test("unsaved or incomplete credentials are refused before any request", async () => {
    for (const [provider, shipping] of [
      ["shipengine", {}], ["easypost", { easypostApiKey: "  " }], ["shipbob", { shipbobEnvironment: "sandbox" }],
      ["shipstation", { shipstationApiKey: "key" }], ["shipstation", { shipstationApiSecret: SECRET }],
    ] as const) {
      const { calls, transport } = recorder();
      await assert.rejects(checkPaymentConnection(provider, withShipping(shipping), LIVE_ALLOWED, transport), /Save your .+ credentials first/);
      assert.equal(calls.length, 0, provider);
    }
  });

  test("live credentials are refused where the deployment does not allow live payments; test-mode credentials are not", async () => {
    for (const [provider, shipping] of [
      ["shipengine", { shipengineApiKey: "live-key" }], ["easypost", { easypostApiKey: "EZAKkey" }],
      ["shipbob", { shipbobToken: "t" }], ["shipbob", { shipbobToken: "t", shipbobEnvironment: "production" }],
      ["shipstation", { shipstationApiKey: "k", shipstationApiSecret: "s" }],
    ] as const) {
      for (const env of [{}, { ARCHWAY_ALLOW_LIVE_PAYMENTS: "0" }, { ARCHWAY_ALLOW_LIVE_STRIPE: "1" }]) {
        const { calls, transport } = recorder();
        await assert.rejects(checkPaymentConnection(provider, withShipping(shipping), env, transport), (e: Error & { status?: number }) =>
          e.status === 403 && /Live .+ credentials are off/.test(e.message));
        assert.equal(calls.length, 0);
      }
    }
    const { calls, transport } = recorder();
    await checkPaymentConnection("shipengine", withShipping({ shipengineApiKey: "TEST_key" }), {}, transport);
    await checkPaymentConnection("easypost", withShipping({ easypostApiKey: "EZTKkey" }), {}, transport);
    await checkPaymentConnection("shipbob", withShipping({ shipbobToken: "t", shipbobEnvironment: "sandbox" }), {}, transport);
    assert.equal(calls.length, 3);
  });

  test("a credential with a line break is refused before any request", async () => {
    const { calls, transport } = recorder();
    await assert.rejects(checkPaymentConnection("shipbob", withShipping({ shipbobToken: "a\r\nX-Evil: 1", shipbobEnvironment: "sandbox" }), {}, transport), /line breaks/);
    await assert.rejects(checkPaymentConnection("shipstation", withShipping({ shipstationApiKey: "k", shipstationApiSecret: "s\nx" }), LIVE_ALLOWED, transport), /line breaks/);
    assert.equal(calls.length, 0);
  });

  test("a rejected credential, a provider error or a transport failure is one fixed message, without the reply, the credential or the exception", async () => {
    const settings = withShipping({ shipengineApiKey: "TEST_" + SECRET });
    for (const reply of [
      () => new Response(`bad key TEST_${SECRET}`, { status: 401 }),
      () => new Response(`forbidden TEST_${SECRET}`, { status: 403 }),
      () => Response.json({ message: SECRET }, { status: 500 }),
      () => { throw new Error(`connect failed with TEST_${SECRET}`); },
    ]) {
      const { transport } = recorder(reply);
      await assert.rejects(checkPaymentConnection("shipengine", settings, {}, transport), (e: Error & { status?: number }) => {
        assert.equal(e.status, 502);
        assert.equal(e.message, "Could not connect to ShipEngine. Check your saved credentials and try again.");
        assert.doesNotMatch(String(e.stack) + JSON.stringify(e), new RegExp(SECRET));
        return true;
      });
    }
  });

  test("a successful reply's body is never read into the result", async () => {
    let cancelled = false;
    const { transport } = recorder(() => new Response(new ReadableStream({ start: c => c.enqueue(new TextEncoder().encode(SECRET)), cancel: () => { cancelled = true; } })));
    const result = await checkPaymentConnection("shipbob", withShipping({ shipbobToken: "t", shipbobEnvironment: "sandbox" }), {}, transport);
    assert.equal(cancelled, true);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(SECRET));
  });
});
