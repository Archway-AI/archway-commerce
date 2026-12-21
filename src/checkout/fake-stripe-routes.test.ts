import assert from "node:assert/strict";
import { test } from "node:test";
import { classOf } from "../shop/route-classes.ts";
import { fakeStripeOrigin } from "./fake-stripe-lock.ts";
import { checkoutRoutes } from "./routes.ts";
import { FakeStripe, fakeDeps } from "./test-support.ts";

const simulator = "http://127.0.0.1:4242";
const locked = fakeStripeOrigin({
  ARCHWAY_ENV: "loadtest",
  ARCHWAY_LOADTEST_FAKE_STRIPE: "1", ARCHWAY_FAKE_STRIPE_URL: simulator,
  STRIPE_SECRET_KEY: "sk_fakestripe_0000000000000000", STRIPE_PUBLISHABLE_KEY: "pk_fakestripe_0000000000000000",
});
const routes = (origin?: ReturnType<typeof fakeStripeOrigin>) => checkoutRoutes({} as never, fakeDeps(new FakeStripe(), { fakeStripeOrigin: origin }));
const asset = "/checkout-assets/fake-stripe.js";
const update = "/checkout-assets/fake-stripe-update";
const confirm = "/checkout-assets/fake-stripe-confirm";
const headers = { origin: "https://checkout.example", "x-forwarded-proto": "https", "content-type": "application/json" };
const sessionId = "cs_fakestripe_example";
const cardNumber = "4242424242424242";
const post = (path: string, input: unknown, extra: Record<string, string> = {}) =>
  new Request("http://checkout.example" + path, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(input) });

test("the simulator script, update and confirm are all 404 when disabled", async () => {
  const app = routes();
  for (const path of [asset, update, confirm]) {
    assert.ok(classOf(path === asset ? "GET" : "POST", path));
    const response = await app.request(path === asset ? path : post(path, { sessionId, cardNumber }));
    assert.equal(response.status, 404);
  }
});

test("the simulator relay checks origin, body and session before connecting", async (t) => {
  const app = routes(locked);
  const network = t.mock.method(globalThis, "fetch", async () => Response.error());
  const script = await app.request(asset);
  assert.equal(script.status, 200);
  assert.equal(script.headers.get("cache-control"), "no-store");
  assert.match(await script.text(), /window\.Stripe/);
  for (const op of [update, confirm]) {
    for (const origin of ["", "null", "https://other.example", "http://checkout.example"]) {
      assert.equal((await app.request(post(op, { sessionId, cardNumber }, { origin }))).status, 403);
    }
    for (const invalid of ["cs_test_x", "cs_fakestripe_", "cs_fakestripe_x/../y", "cs_fakestripe_bad?", ["cs_fakestripe_x"]]) {
      assert.equal((await app.request(post(op, { sessionId: invalid, cardNumber }))).status, 404);
    }
    assert.equal((await app.request(post(op, { sessionId, cardNumber, text: "x".repeat(4096) }))).status, 413);
    assert.equal((await app.request(post(op, { sessionId, cardNumber }, { "content-type": "text/plain" }))).status, 415);
  }
  assert.equal((await app.request(post(confirm, { sessionId, cardNumber: "123" }))).status, 400);
  assert.equal(network.mock.callCount(), 0);
});

test("the relay targets only the simulator, maps SDK totals and preserves Stripe errors", async (t) => {
  const app = routes(locked);
  const sent: Request[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    sent.push(new Request(url, init));
    if (url.endsWith("/confirm")) return Response.json({ error: { code: "card_declined" } }, { status: 402 });
    return Response.json({
      id: sessionId, currency: "usd", amount_total: 1200, metadata: { private: true },
      shipping_options: [{ shipping_rate: { id: "rate", display_name: "Ground", fixed_amount: { amount: 200 } } }],
      shipping_cost: { shipping_rate: "rate" }, total_details: { amount_shipping: 200, amount_tax: 0 },
    });
  });
  const response = await app.request(post(update, { sessionId, shippingOptionId: "rate", cardNumber, url: "https://other.example" }, { cookie: "test=1" }));
  assert.equal(response.status, 200);
  const session = await response.json();
  assert.equal(session.total.total.amount, "$12.00");
  assert.equal(session.shippingOption.id, "rate");
  assert.equal(session.shippingOption.amount.minorUnitsAmount, 200);
  assert.equal(session.metadata, undefined);
  assert.equal(sent[0].url, simulator + "/v1/fakestripe/sessions/" + sessionId + "/update");
  assert.equal(sent[0].redirect, "error");
  assert.equal(sent[0].headers.get("cookie"), null);
  assert.deepEqual(await sent[0].json(), { shippingOptionId: "rate" });
  for (let i = 0; i < 2; i++) {
    const decline = await app.request(post(confirm, { sessionId, cardNumber: "4000000000000002" }));
    assert.equal(decline.status, 402);
    assert.equal(decline.headers.get("cache-control"), "no-store");
    assert.deepEqual(await decline.json(), { error: { code: "card_declined" } });
  }
  assert.ok(sent[1].headers.get("idempotency-key"));
  assert.equal(sent[1].headers.get("idempotency-key"), sent[2].headers.get("idempotency-key"));
});
