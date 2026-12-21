// CHAOS1 F1: a Stripe connection whose TLS handshake stalls must fail after the connect timeout, not after twice the request timeout per try.
// A local TCP listener that accepts and never answers is the stalled handshake; a plain HTTP server that answers late is a slow but working call.
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import type { AddressInfo, Server, Socket } from "node:net";
import { after, before, describe, test } from "node:test";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { stripeFinance } from "../finance/port.ts";
import { StripeGatewayAdapter } from "../payments/stripe-adapter.ts";
import { stripeTaxRegistrations } from "../tax/registrations.ts";
import { stripeTaxStatus } from "../tax/status.ts";
import { STRIPE_CLIENT_CALL, STRIPE_TIMEOUT_MS, stripePort } from "./stripe.ts";

describe("the Stripe client's connect timeout (CHAOS1 F1)", () => {
  let tarpit: Server;
  let sockets: Socket[] = [];
  let tarpitPort: number;
  before(async () => {
    tarpit = createTcpServer((socket) => { sockets.push(socket); });
    await new Promise<void>((resolve) => tarpit.listen(0, "127.0.0.1", resolve));
    tarpitPort = (tarpit.address() as AddressInfo).port;
  });
  after(() => { for (const s of sockets) s.destroy(); tarpit.close(); });

  const stalled = async (overrides: NonNullable<Parameters<typeof stripePort>[1]>, retries: 0 | 1) => {
    sockets = [];
    const stripe = stripePort("sk_test_unused", { host: "127.0.0.1", port: tarpitPort, protocol: "https", ...overrides });
    const started = performance.now();
    const error = await stripe.retrieveSession("cs_stalled", { timeoutMs: overrides.timeout ?? STRIPE_TIMEOUT_MS, retries }).then(() => null, (e: unknown) => e);
    return { error: error as { type?: string } | null, ms: performance.now() - started, connections: sockets.length };
  };

  test("a stalled handshake fails after the connect timeout, well before the request timeout", async () => {
    const { error, ms, connections } = await stalled({ timeout: 3_000, maxNetworkRetries: 0, connectTimeout: 300 }, 0);
    assert.equal(error?.type, "StripeConnectionError");
    assert.equal(connections, 1);
    assert.ok(ms >= 250 && ms < 1_500, `failed after ${Math.round(ms)} ms; the connect timeout is 300 ms and the request timeout 3,000 ms`);
  });

  test("the retry is unchanged: one more try, each bounded by the connect timeout", async () => {
    const { error, ms, connections } = await stalled({ timeout: 3_000, maxNetworkRetries: 1, connectTimeout: 300 }, 1);
    assert.equal(error?.type, "StripeConnectionError");
    assert.equal(connections, 2, "one try and one retry, as before");
    assert.ok(ms < 4_000, `failed after ${Math.round(ms)} ms; two tries at 300 ms plus stripe-node's backoff`);
  });

  test("the production client's try on a stalled handshake ends in under half its request timeout", async () => {
    // Unbounded, one try lasted about twice the request timeout (CHAOS1 measured 20 s for 10 s).
    const { error, ms } = await stalled({ maxNetworkRetries: 0 }, 0);
    assert.equal(error?.type, "StripeConnectionError");
    assert.ok(ms < STRIPE_TIMEOUT_MS / 2, `failed after ${Math.round(ms)} ms; the request timeout is ${STRIPE_TIMEOUT_MS} ms`);
  });

  test("a slow but working call still succeeds: the request timeout, not the connect timeout, bounds the answer", async () => {
    const slow = createHttpServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "cs_slow", object: "checkout.session", status: "open", payment_status: "unpaid" }));
      }, 900);
    });
    await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
    try {
      const stripe = stripePort("sk_test_unused", { host: "127.0.0.1", port: (slow.address() as AddressInfo).port, protocol: "http", timeout: 3_000, maxNetworkRetries: 0, connectTimeout: 300 });
      const session = await stripe.retrieveSession("cs_slow", { ...STRIPE_CLIENT_CALL, timeoutMs: 3_000, retries: 0 });
      assert.equal(session.id, "cs_slow");
    } finally {
      slow.closeAllConnections();
      slow.close();
    }
  });
});

const key = "sk_test_scope";
const call = { timeoutMs: 3000, retries: 0 } as const;

test("each Stripe constructor refuses malformed Connect account IDs synchronously", () => {
  for (const create of [stripePort, stripeFinance, stripeTaxStatus, stripeTaxRegistrations]) {
    for (const stripeAccount of ["", " ", "acct_", "acct_x_y", " acct_1", "acct_1\n", "cus_1", "acct_1-2"]) {
      assert.throws(() => create(key, { stripeAccount }), TypeError);
    }
  }
});

test("payment method domains reject invalid hostnames before contacting Stripe", async () => {
  let calls = 0;
  const port = stripePort(key, { fetch: async () => {
    calls++;
    return Response.json({ object: "list", data: [], has_more: false });
  } });
  for (const name of ["", "  ", "https://shop.example", "shop.example/path", "shop..example", "-shop.example", "127.0.0.1"]) {
    await assert.rejects(port.ensurePaymentMethodDomain!(name, "domain", call), TypeError);
  }
  assert.equal(calls, 0);
});

test("payment method domains share a deadline across list pages and creation", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const requests: string[] = [];
  const port = stripePort(key, { fetch: async input => {
    requests.push(String(input));
    now += 1500;
    return Response.json({ object: "list", data: [{ id: "pmd_other", domain_name: "other.example", enabled: true }], has_more: requests.length === 1 });
  } });
  await assert.rejects(port.ensurePaymentMethodDomain!("shop.example", "domain", call), { code: "ETIMEDOUT" });
  assert.equal(requests.length, 2);
  assert.equal(new URL(requests[1]!).searchParams.get("starting_after"), "pmd_other");
});

for (const stripeAccount of ["acct_123Ab9", undefined]) {
  test(`Stripe SDK scopes every request for ${stripeAccount ?? "BYOK"}`, async (t) => {
    const seen: { path: string; account?: string; body: string; key?: string }[] = [];
    const domain = { id: "pmd_a", domain_name: "shop.example", enabled: true };
    const intent = { id: "pi_a", amount: 1000, currency: "usd", amount_received: 0, livemode: false, metadata: { org_id: "shop", checkout_id: "checkout" } };
    const list = (data: unknown[] = [], has_more = false) => ({ object: "list", data, has_more });
    const registration = { id: "taxreg_a", country: "US", country_options: { us: { state: "CA", type: "state_sales_tax" } }, status: "active", active_from: 1000 };
    const settings = { status: "active", defaults: {}, head_office: { address: { country: "US" } } };
    const fixtures: Record<string, unknown> = {
      "POST /v1/checkout/sessions": { id: "cs_a" },
      "GET /v1/checkout/sessions/cs_a": { id: "cs_a", status: "open", payment_status: "unpaid" },
      "GET /v1/checkout/sessions": list(),
      "POST /v1/payment_intents": intent,
      "GET /v1/payment_intents/pi_a": { ...intent, status: "requires_capture" },
      "GET /v1/payment_intents/pi_b": { ...intent, id: "pi_b", status: "requires_capture" },
      "POST /v1/payment_intents/pi_a/capture": { ...intent, status: "succeeded", latest_charge: { id: "ch_a" }, amount_received: 700 },
      "POST /v1/payment_intents/pi_b/cancel": { ...intent, id: "pi_b", status: "canceled", latest_charge: null },
      "POST /v1/refunds": { id: "re_a", status: "succeeded", amount: 700 },
      "GET /v1/refunds": list(),
      "GET /v1/disputes": list([{ id: "dp_a" }], true),
      "GET /v1/subscriptions/sub_a": { id: "sub_a" },
      "GET /v1/subscription_items": list(),
      "GET /v1/balance": { available: [], pending: [] },
      "GET /v1/payouts": list(),
      "GET /v1/balance_transactions": list(),
      "POST /v1/tax/calculations": { id: "taxcalc_a", amount_total: 700 },
      "GET /v1/tax/settings": settings,
      "POST /v1/tax/settings": settings,
      "GET /v1/tax/registrations": list([registration]),
      "POST /v1/tax/registrations": registration,
      "POST /v1/tax/registrations/taxreg_a": { ...registration, status: "expired" },
      "GET /v1/payment_method_domains": list(),
      "POST /v1/payment_method_domains": domain,
      "POST /v1/payment_method_domains/pmd_a": domain,
      "POST /v1/payment_method_domains/pmd_a/validate": domain,
    };
    const server = createHttpServer(async (req, res) => {
      const url = new URL(req.url!, "http://localhost");
      const path = `${req.method} ${url.pathname}`;
      seen.push({ path, account: req.headers["stripe-account"]?.toString(), key: req.headers["idempotency-key"]?.toString(), body: await text(req) || url.search.slice(1) });
      res.setHeader("Content-Type", "application/json");
      if (!Object.hasOwn(fixtures, path)) res.writeHead(400).end(JSON.stringify({ error: { type: "invalid_request_error", message: path } }));
      else res.end(JSON.stringify(path === "GET /v1/disputes" && url.searchParams.has("starting_after") ? list([{ id: "dp_b" }]) : fixtures[path]));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.close(); });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const opts = { host: "127.0.0.1", port: address.port, protocol: "http", maxNetworkRetries: 0, stripeAccount } as const;
    const port = stripePort(key, opts);
    await port.createSession({ mode: "payment", success_url: "https://shop.example/thanks", line_items: [{ price: "price_a", quantity: 1 }] }, "session", call);
    await port.retrieveSession("cs_a", call);
    await Array.fromAsync(port.listSessions({}, call));
    await port.createPaymentIntent({ amount: 1000, currency: "usd", capture_method: "manual" }, "authorize", call);
    await port.retrievePaymentIntent("pi_a", call);
    const gateway = new StripeGatewayAdapter({ orgId: "shop", accountId: "parent", merchantAccountId: "child", paymentProvider: "stripe", live: false }, port);
    const capture = await gateway.capture({ paymentId: "pi_a", amount: { currency: "USD", minor: 700n }, key: "capture" }, call);
    assert.ok(capture.ok);
    assert.equal(capture.value.chargeId, "ch_a");
    assert.equal(seen.at(-1)?.key, "capture");
    assert.equal(seen.at(-1)?.body, "amount_to_capture=700");
    const cancel = await gateway.void({ paymentId: "pi_b", key: "cancel" }, call);
    assert.ok(cancel.ok);
    assert.equal(cancel.value.state, "voided");
    assert.equal(seen.at(-1)?.key, "cancel");
    await port.createRefund({ payment_intent: "pi_a", amount: 700 }, "refund", call);
    await Array.fromAsync(port.listRefunds({}, call));
    assert.deepEqual((await Array.fromAsync(port.listDisputes({ limit: 1 }, call))).map(d => d.id), ["dp_a", "dp_b"]);
    await port.retrieveSubscription("sub_a", call);
    await Array.fromAsync(port.listSubscriptionItems("sub_a", call));
    await port.calculateTax({ currency: "usd", customer: "cus_a", line_items: [{ amount: 700, reference: "line" }] }, "tax", call);
    const finance = stripeFinance(key, opts);
    await finance.getBalance(call);
    await Array.fromAsync(finance.listPayouts({ limit: 10 }, call));
    await Array.fromAsync(finance.listBalanceTransactions({ limit: 10 }, call));
    await stripeTaxStatus(key, opts).read();
    const tax = stripeTaxRegistrations(key, opts);
    await tax.getOrigin();
    await tax.setOrigin({ country: "US" }, "origin");
    await tax.listRegistrations({}, call);
    await tax.addRegistration({ country: "US", state: "CA" }, "add", call);
    await tax.expireRegistration("taxreg_a", "now", "expire", call);
    assert.equal((await port.ensurePaymentMethodDomain!("  SHOP.Example. ", "domain", call)).id, domain.id);
    assert.equal(seen.at(-2)?.body, "domain_name=shop.example");
    assert.equal(seen.at(-1)?.key, "domain:create");
    assert.equal(seen.at(-1)?.body, "domain_name=shop.example&enabled=true");
    fixtures["GET /v1/payment_method_domains"] = list([{ ...domain, enabled: false }]);
    assert.ok((await port.ensurePaymentMethodDomain!(domain.domain_name, "domain", call)).enabled);
    assert.equal(seen.at(-1)?.key, "domain:enable");
    assert.equal(seen.at(-1)?.body, "enabled=true");
    fixtures["GET /v1/payment_method_domains"] = list([domain]);
    await port.ensurePaymentMethodDomain!(domain.domain_name, "reuse", call);
    assert.equal(seen.at(-1)?.path, "GET /v1/payment_method_domains");
    await port.validatePaymentMethodDomain!(domain.id, call);
    fixtures["POST /v1/payment_method_domains/pmd_a"] = { ...domain, enabled: false };
    assert.equal((await port.disablePaymentMethodDomain!(domain.id, "domain:disable", call)).enabled, false);
    assert.equal(seen.at(-1)?.key, "domain:disable");
    assert.equal(seen.at(-1)?.body, "enabled=false");
    assert.deepEqual(new Set(seen.map(r => r.path)), new Set(Object.keys(fixtures)));
    for (const r of seen) assert.equal(r.account, stripeAccount, r.path);
  });
}

test("V-W4-DSP2 scopes Stripe evidence uploads, final updates and reconciliation to the original account", async () => {
  for (const stripeAccount of [undefined, "acct_Connected"]) {
    const requests: Request[] = [];
    const port = stripePort("sk_test_unused", { stripeAccount, fetch: async (input, init) => {
      const req = new Request(input, init);
      requests.push(req);
      if (new URL(req.url).pathname === "/v1/files") return Response.json({ id: "file_proof" });
      return Response.json({ id: "dp_test", livemode: false, status: "under_review", evidence_details: { submission_count: 1, has_evidence: true } });
    } });
    const gateway = new StripeGatewayAdapter({ paymentProvider: "stripe", orgId: "org", accountId: "acct", merchantAccountId: "merchant", live: false }, port);
    const input = {
      key: "submission", disputeId: "dp_test", customerCommunication: " Shipped ", uncategorizedText: "Delivered",
      shippingTrackingNumber: " TRACK ", attachments: [{ field: "receipt" as const, mimeType: "application/pdf" as const,
        filename: "receipt.pdf", bytes: Buffer.from("%PDF-1.7") }],
    };
    const options = { timeoutMs: 5000, retries: 0 } as const;
    assert.deepEqual(await gateway.submitEvidence(input, options), { ok: true, value: undefined });
    assert.deepEqual(await gateway.submitEvidence({ ...input, reconcile: true }, options), { ok: true, value: undefined });
    assert.deepEqual(requests.map(r => [r.method, new URL(r.url).pathname, r.headers.get("stripe-account"), r.headers.get("idempotency-key")]), [
      ["POST", "/v1/files", stripeAccount ?? null, "submission:file:0"],
      ["POST", "/v1/disputes/dp_test", stripeAccount ?? null, "submission"],
      ["GET", "/v1/disputes/dp_test", stripeAccount ?? null, null],
    ]);
    const form = await requests[0].formData();
    assert.equal(form.get("purpose"), "dispute_evidence");
    const file = form.get("file");
    assert.ok(file instanceof File);
    assert.equal(file.name, "receipt.pdf");
    assert.equal(file.type, "application/pdf");
    assert.equal(await file.text(), "%PDF-1.7");
    assert.deepEqual(Object.fromEntries(new URLSearchParams(await requests[1].text())), {
      "evidence[receipt]": "file_proof", "evidence[shipping_tracking_number]": "TRACK",
      "evidence[uncategorized_text]": "Shipped\n\nDelivered", submit: "true",
    });
  }
});
