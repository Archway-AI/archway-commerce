import assert from "node:assert/strict";
import { test } from "node:test";

const { createExpressClient } = await import(new URL("./assets/express-embed.js", import.meta.url).href);
const origin = "https://checkout.example";
const shippingAddress = { countryCode: "US", postalCode: "60601" };

test("the client keeps the cart capability out of URLs and sends the selected address and rate", async t => {
  const cartToken = "cart-1?key=cart-secret";
  const quotes: unknown[] = [];
  const calls: Request[] = [];
  const totals = { totalMinor: "995" };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const request = new Request(url, init);
    calls.push(request);
    if (url.endsWith("/config")) return Response.json({ enabled: true });
    if (url.endsWith("/quote")) return Response.json(totals);
    return Response.json({ checkoutId: "c1", totals });
  });
  const client = createExpressClient({ origin: origin + "/", cartToken, onQuote: (quote: unknown) => quotes.push(quote) });
  assert.deepEqual(await client.loadConfig(), { enabled: true });
  assert.deepEqual(await client.quote(shippingAddress, "ground"), totals);
  assert.deepEqual(quotes, [totals]);
  assert.deepEqual(await client.startSession({ wallet: "link", shippingAddress }), { checkoutId: "c1", totals });
  assert.deepEqual(calls.map(r => [r.method, r.url]), [
    ["GET", origin + "/checkout/express/config"],
    ["POST", origin + "/checkout/express/quote"],
    ["POST", origin + "/checkout/express/session"],
  ]);
  for (const request of calls) {
    assert.equal(request.credentials, "omit");
    assert.equal(request.redirect, "error");
    assert.equal(request.cache, "no-store");
    if (request.method === "POST") assert.equal(request.headers.get("content-type"), "application/json");
  }
  assert.deepEqual(await calls[1].json(), { cartToken, shippingAddress, shippingRateId: "ground" });
  assert.deepEqual(await calls[2].json(), { cartToken, wallet: "link", shippingAddress });
});

test("a PDP quote and session share the variant, quantity, discount and market", async t => {
  const item = { variantId: "v1", quantity: 2 };
  const order = { ...item, discountCode: "SAVE", tip: { bps: 1000 }, marketHandle: "us" };
  const calls: Request[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push(new Request(url, init));
    return Response.json({});
  });
  const client = createExpressClient({ origin, item, discountCode: "SAVE", tip: { bps: 1000 }, marketHandle: "us" });
  await client.loadConfig();
  await client.quote(shippingAddress);
  await client.startSession();
  assert.equal(calls[0].url, origin + "/checkout/express/config?marketHandle=us");
  assert.deepEqual(await calls[1].json(), { ...order, shippingAddress });
  assert.deepEqual(await calls[2].json(), order);
});

test("wallets receive structured refusals and network failures without a successful quote callback", async t => {
  const errors: Error[] = [];
  const offline = new Error("offline");
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/quote")) return Response.json({ error: { code: "UNSHIPPABLE_ADDRESS", message: "No rates" } }, { status: 422 });
    if (url.endsWith("/session")) return new Response("Unavailable", { status: 503 });
    throw offline;
  });
  const client = createExpressClient({ origin, cartToken: "cart", key: "key", onQuote: assert.fail, onError: (e: Error) => errors.push(e) });
  await assert.rejects(client.quote(shippingAddress), { code: "UNSHIPPABLE_ADDRESS", status: 422, message: "No rates" });
  await assert.rejects(client.startSession(), { code: "REQUEST_FAILED", status: 503 });
  await assert.rejects(client.loadConfig(), offline);
  assert.equal(errors.length, 3);
  assert.equal(errors[2], offline);
});

test("a slower quote for a previous rate cannot replace the latest quote", async t => {
  const previous = Promise.withResolvers<Response>();
  const quotes: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { shippingRateId } = JSON.parse(String(init.body));
    return shippingRateId === "ground" ? previous.promise : Response.json({ totalMinor: "1250" });
  });
  const client = createExpressClient({ origin, item: { variantId: "v1" }, onQuote: (value: unknown) => quotes.push(value) });
  const slow = client.quote(shippingAddress, "ground");
  await client.quote(shippingAddress, "air");
  previous.resolve(Response.json({ totalMinor: "995" }));
  assert.deepEqual(await slow, { totalMinor: "995" });
  assert.deepEqual(quotes, [{ totalMinor: "1250" }]);
});
