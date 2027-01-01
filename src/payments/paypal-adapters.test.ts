import assert from "node:assert/strict";
import test from "node:test";
import { FakePayPal, fakePayPalSignature } from "./fake-paypal.ts";
import { clearTokenCache, fromMoney, PayPalClient, toMoney } from "./paypal-client.ts";
import { createPayPalGateway } from "./paypal-adapter.ts";
import { normalizePayPalEvent, verifyPayPalWebhook } from "./paypal-webhooks.ts";
import type { Movement, Page, Purchase, Result } from "./port.ts";

const o = { timeoutMs: 1000, retries: 0 } as const;
const route = { orgId: "org", accountId: "account", merchantAccountId: "merchant", live: false, paymentProvider: "paypal" } as const;
const amount = { currency: "USD", minor: 1234n };
const purchase: Purchase = { amount, method: "paypal", checkoutId: "checkout", key: "create", capture: "auto",
  snapshotId: "snapshot", returnUrl: "https://shop.example/return" };
const epoch = Date.parse("2026-12-21T00:00:00Z");
function fixture(now = () => epoch) {
  const fake = new FakePayPal(now);
  const options = { clientId: "platform", clientSecret: "test-only", fetch: fake.fetch, now };
  const client = new PayPalClient(options);
  const gateway = createPayPalGateway(route, client, now, 1);
  return { fake, client, gateway, options };
}
async function value<T>(promise: Result<T>) {
  const r = await promise;
  assert.ok(r.ok, JSON.stringify(r.ok ? null : r.error));
  return r.value;
}
async function failure<T>(promise: Result<T>) {
  const r = await promise;
  assert.ok(!r.ok);
  return r.error;
}
async function checkout(capture: Purchase["capture"]) {
  const f = fixture();
  const { id } = await value(f.gateway.createSession({ ...purchase, capture }, o));
  f.fake.approve(id);
  const confirm = { key: "confirm", sessionId: id, token: id };
  const result = await value(f.gateway.confirm(confirm, o));
  assert.equal(result.checkoutId, purchase.checkoutId);
  assert.ok(result.paymentId);
  assert.deepEqual(await value(f.gateway.confirm(confirm, o)), result);
  return { ...f, result, paymentId: result.paymentId, id };
}

test("single-flight OAuth refreshes at the margin and separates client IDs", async () => {
  let time = epoch;
  const { client, options, fake } = fixture(() => time);
  const tokens = () => fake.requests.filter(req => req.url.endsWith("/token")).length;
  await Promise.all([client, new PayPalClient(options)].map(c => value(c.listDisputes({}, o))));
  assert.equal(tokens(), 1);
  time += 3539999;
  await value(client.listDisputes({}, o));
  assert.equal(tokens(), 1);
  time++;
  await value(client.listDisputes({}, o));
  await value(new PayPalClient({ ...options, clientId: "another" }).listDisputes({}, o));
  assert.equal(tokens(), 3);
  clearTokenCache();
  await value(client.listDisputes({}, o));
  assert.equal(tokens(), 4);
});

test("OAuth rejects a wrong secret even after the same client ID cached a token", async () => {
  const { options, fake } = fixture();
  const statuses: number[] = [];
  const transport: typeof fetch = async (input, init) => {
    const response = await fake.fetch(input, init);
    if (String(input).endsWith("/token")) statuses.push(response.status);
    return response;
  };
  const a = new PayPalClient({ ...options, fetch: transport });
  const b = new PayPalClient({ ...options, fetch: transport, clientSecret: "wrong" });
  await value(a.listDisputes({}, o));
  assert.equal((await failure(b.listDisputes({}, o))).code, "configuration");
  await value(a.listDisputes({}, o));
  assert.deepEqual(statuses, [200, 401]);
  const unknown = new PayPalClient({ ...options, fetch: transport, clientId: "unknown" });
  assert.equal((await failure(unknown.listDisputes({}, o))).code, "configuration");
  assert.equal(statuses.at(-1), 401);
});

test("credential checks bypass a shared OAuth token and omit merchant assertions", async () => {
  const { options, fake } = fixture();
  let revoked = false;
  const transport: typeof fetch = async (input, init) => {
    if (revoked) return Response.json({ error: "invalid_client" }, { status: 401 });
    return fake.fetch(input, init);
  };
  await value(new PayPalClient({ ...options, fetch: transport }).listDisputes({}, o));
  const client = new PayPalClient({ ...options, fetch: transport, merchantId: "SELLER" });
  assert.equal(await value(client.verifyCredentials(o)), undefined);
  const probe = fake.requests[2];
  assert.equal(new URL(probe.url).pathname, "/v1/oauth2/token");
  assert.equal(probe.headers.has("PayPal-Auth-Assertion"), false);
  revoked = true;
  assert.equal((await failure(client.verifyCredentials(o))).code, "configuration");
});

test("credential checks require an access token within the response limit", async () => {
  const { options } = fixture();
  const check = (body: object) => new PayPalClient({ ...options, fetch: async () => Response.json(body) }).verifyCredentials(o);
  const token = { access_token: "test", token_type: "Bearer", expires_in: 3600 };
  await value(check(token));
  assert.equal((await failure(check({ ...token, access_token: undefined }))).code, "malformed");
  for (const token_type of [undefined, 123, "Basic"]) {
    assert.equal((await failure(check({ ...token, token_type }))).code, "malformed");
  }
  for (const expires_in of [undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await failure(check({ ...token, expires_in }))).code, "malformed");
  }
  assert.equal((await failure(check({ ...token, padding: "x".repeat(4 * 1024 * 1024) }))).code, "malformed");
});

test("live requires the global gate and never shares the sandbox origin", async () => {
  const { fake, options } = fixture();
  const live = new PayPalClient({ ...options, live: true, env: { ARCHWAY_ALLOW_LIVE_STRIPE: "1" } });
  assert.equal((await failure(live.verifyCredentials(o))).code, "configuration");
  assert.equal((await failure(live.getOrder("id", o))).code, "configuration");
  assert.throws(() => createPayPalGateway(route, live));
  assert.equal(fake.requests.length, 0);
  const allowed = new PayPalClient({ ...options, live: true, env: { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" },
    fetch: async (url, init) => {
      assert.equal(new URL(String(url)).origin, "https://api-m.paypal.com");
      assert.equal(init?.redirect, "error");
      return new Response(null, { status: 401 });
    } });
  assert.equal((await failure(allowed.getOrder("id", o))).code, "configuration");
});

test("partner assertions scope orders and leave referrals on the platform", async () => {
  const { options, fake, client } = fixture();
  const scoped = new PayPalClient({ ...options, merchantId: "seller", bnCode: "BN" });
  const session = await value(createPayPalGateway(route, scoped).createSession(purchase, o));
  const headers = fake.requests.at(-1)!.headers;
  assert.equal(headers.get("paypal-partner-attribution-id"), "BN");
  const parts = headers.get("paypal-auth-assertion")!.split(".");
  assert.deepEqual(parts.slice(0, 2).map(s => JSON.parse(Buffer.from(s, "base64url").toString())),
    [{ alg: "none" }, { iss: "platform", payer_id: "seller" }]);
  assert.equal(parts[2], "");
  await failure(client.getOrder(session.id, o));
  const referral = await value(scoped.createPartnerReferral({ tracking_id: "track", products: ["PPCP"] }, "refer", o));
  assert.ok(referral.links.some(l => l.rel === "action_url"));
  assert.equal(fake.requests.at(-1)!.headers.has("paypal-auth-assertion"), false);
  assert.ok((await value(scoped.getMerchantIntegrationStatus("partner", "seller", o))).payments_receivable);
});

for (const [currency, decimal] of [["JPY", "9007199254740993"], ["USD", "90071992547409.93"], ["EUR", "90071992547409.93"]]) {
  test(currency + " exact wire amount and order replay", async () => {
    const { gateway, fake } = fixture();
    const p = { ...purchase, amount: { currency, minor: 9007199254740993n } };
    const session = await value(gateway.createSession(p, o));
    assert.ok(session.redirectUrl);
    assert.equal(fake.orders.get(session.id)?.purchase_units[0].amount.value, decimal);
    assert.deepEqual(fromMoney(toMoney(p.amount)), p.amount);
    assert.deepEqual(await value(gateway.createSession(p, o)), session);
    assert.equal((await failure(gateway.createSession({ ...p, amount }, o))).code, "conflict");
    assert.equal(fake.orders.size, 1);
    assert.equal((await value(gateway.retrieveSessionStatus(session.id, o))).state, "open");
    await failure(gateway.confirm({ key: "early", sessionId: session.id, token: session.id }, o));
  });
}

test("automatic capture, partial refunds, replay and over-refund", async () => {
  const { gateway, fake, result, paymentId } = await checkout("auto");
  assert.equal(result.state, "paid");
  assert.deepEqual(await value(gateway.retrievePayment(paymentId, o)), result);
  const p = { key: "partial", paymentId, amount: { ...amount, minor: 234n } };
  const refund = await value(gateway.refund(p, o));
  assert.equal(refund.status, "succeeded");
  assert.deepEqual(await value(gateway.refund(p, o)), refund);
  assert.deepEqual(await value(gateway.findOperation(p.key, o)), refund);
  await failure(gateway.refund({ ...p, key: "too-much", amount }, o));
  await value(gateway.refund({ ...p, key: "rest", amount: { ...amount, minor: 1000n } }, o));
  assert.equal(fake.captures.get(paymentId)?.status, "REFUNDED");
});

for (const minor of [1234n, 345n]) test("final manual capture " + minor, async () => {
  const { gateway, fake, result, paymentId, id } = await checkout("manual");
  assert.equal(result.state, "authorized");
  assert.ok(result.authorizationExpiresAt);
  assert.deepEqual(await value(gateway.retrievePayment(paymentId, o)), result);
  const p = { paymentId, key: "capture", amount: { ...amount, minor } };
  const paid = await value(gateway.capture(p, o));
  assert.equal(paid.state, "paid");
  assert.equal(paid.amount.minor, minor);
  assert.equal(fake.captures.get(paid.chargeId!)?.final_capture, true);
  assert.deepEqual(await value(gateway.retrieveSessionStatus(id, o)), paid);
  await failure(gateway.capture({ ...p, key: "again" }, o));
  await value(gateway.refund({ ...p, key: "refund", paymentId: paid.paymentId! }, o));
});

test("void, double void and authorization expiry", async () => {
  const { gateway, paymentId } = await checkout("manual");
  assert.equal((await value(gateway.void({ paymentId, key: "void" }, o))).state, "voided");
  await failure(gateway.void({ paymentId, key: "again" }, o));
  const expired = await checkout("manual");
  expired.fake.expire(expired.paymentId);
  assert.equal((await failure(expired.gateway.capture({ paymentId: expired.paymentId, key: "late", amount }, o))).code, "expired");
});

test("lost write is unknown and same-key retry converges", async () => {
  const { fake, gateway } = fixture();
  fake.fault("timeout", /orders$/);
  assert.deepEqual(await failure(gateway.createSession(purchase, o)), { kind: "retryable", code: "timeout", outcome: "unknown" });
  await value(gateway.createSession(purchase, o));
  assert.equal(fake.orders.size, 1);
  fake.fault("429");
  assert.deepEqual(await failure(gateway.createSession(purchase, o)), { kind: "retryable", code: "rate", outcome: "unsent" });
  fake.fault("503");
  assert.deepEqual(await failure(gateway.createSession(purchase, o)), { kind: "retryable", code: "unavailable", outcome: "unknown" });
  fake.fault("malformed");
  assert.deepEqual(await failure(gateway.createSession(purchase, o)), { kind: "provider", code: "malformed", unknown: true });
});

function webhookHeaders() {
  return new Headers({
    "paypal-transmission-id": "tx", "paypal-transmission-time": new Date(epoch).toISOString(),
    "paypal-transmission-sig": fakePayPalSignature("tx", new Date(epoch).toISOString(), "hook", rawBody), "paypal-auth-algo": "SHA256withRSA",
    "paypal-cert-url": "https://api.sandbox.paypal.com/v1/notifications/certs/CERT",
  });
}

const rawBody = String.raw`{ "id":"evt", "resource":{"amount":10.00,"name":"\u0041"} }`;

test("webhook verification embeds the original event JSON verbatim", async () => {
  const { fake, client } = fixture();
  assert.equal(await value(verifyPayPalWebhook(client, webhookHeaders(), "hook", rawBody, o)), true);
  const request = fake.requests.at(-1)!;
  assert.ok(request.url.endsWith("/verify-webhook-signature"));
  assert.ok((await request.text()).includes('"webhook_event":' + rawBody));
});

test("webhook header, certificate and freshness checks precede OAuth", async () => {
  const { fake, client } = fixture();
  const headers = webhookHeaders();
  const verify = (h: Headers) => value(verifyPayPalWebhook(client, h, "hook", rawBody, o));
  const reject = async (h: Headers, body = rawBody) => {
    await failure(client.verifyWebhookSignature(h, "hook", body, "key", o));
    assert.equal(await value(verifyPayPalWebhook(client, h, "hook", body, o)), false);
  };
  for (const body of ["null", "[]", "42", "{", '{},"extra":{}']) await reject(headers, body);
  for (const key of headers.keys()) {
    const missing = new Headers(headers);
    missing.delete(key);
    await reject(missing);
  }
  for (const [key, value] of [["paypal-auth-algo", "unknown"], ["paypal-transmission-sig", "???"]]) {
    const malformed = new Headers(headers);
    malformed.set(key, value);
    await reject(malformed);
  }
  for (const url of ["http://api.sandbox.paypal.com/", "https://api.paypal.com/cert", "https://api.sandbox.paypal.com.evil.test/",
    "https://api.sandbox.paypal.com@evil.test/", "https://api.sandbox.paypal.com:8443/", "https://127.0.0.1/",
    ...["a b", "a,b", "a\\b"].map(path => "https://api.sandbox.paypal.com/" + path)]) {
    const forged = new Headers(headers);
    forged.set("paypal-cert-url", url);
    await reject(forged);
  }
  for (const time of [new Date(epoch).toUTCString(), ...[-300001, 300001].map(ms => new Date(epoch + ms).toISOString())]) {
    const stale = new Headers(headers);
    stale.set("paypal-transmission-time", time);
    await reject(stale);
  }
  assert.equal(fake.requests.length, 0);
  for (const ms of [-300000, 300000]) {
    headers.set("paypal-transmission-time", new Date(epoch + ms).toISOString());
    headers.set("paypal-transmission-sig", fakePayPalSignature("tx", headers.get("paypal-transmission-time")!, "hook", rawBody));
    assert.equal(await verify(headers), true);
  }
  headers.set("paypal-transmission-sig", "invalid");
  assert.equal(await verify(headers), false);
});

test("live webhook checks reject sandbox certificates locally and propagate remote errors", async () => {
  const { options } = fixture();
  const urls: string[] = [];
  const client = new PayPalClient({ ...options, live: true, env: { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" },
    fetch: async input => {
      urls.push(String(input));
      return String(input).endsWith("/token")
        ? Response.json({ token_type: "Bearer", access_token: "test", expires_in: 3600 })
        : Response.json({ name: "INVALID_REQUEST" }, { status: 400 });
    } });
  const headers = webhookHeaders();
  await failure(client.verifyWebhookSignature(headers, "hook", rawBody, "key", o));
  assert.equal(urls.length, 0);
  headers.set("paypal-cert-url", "https://api.paypal.com/v1/notifications/certs/CERT");
  assert.equal((await failure(verifyPayPalWebhook(client, headers, "hook", rawBody, o))).code, "invalid");
  assert.deepEqual(urls, ["https://api-m.paypal.com/v1/oauth2/token",
    "https://api-m.paypal.com/v1/notifications/verify-webhook-signature"]);
});

test("webhook event identity, state and related capture", () => {
  const states = {
    "CHECKOUT.ORDER.APPROVED": "approved", "PAYMENT.CAPTURE.COMPLETED": "paid",
    "PAYMENT.CAPTURE.PENDING": "processing",
    "PAYMENT.CAPTURE.DENIED": "declined", "PAYMENT.CAPTURE.REFUNDED": "refunded",
    "PAYMENT.CAPTURE.REVERSED": "reversed",
    "PAYMENT.REFUND.PENDING": "pending", "PAYMENT.REFUND.FAILED": "failed",
    "PAYMENT.AUTHORIZATION.CREATED": "authorized",
    "PAYMENT.AUTHORIZATION.EXPIRED": "expired", "PAYMENT.AUTHORIZATION.VOIDED": "voided", "CUSTOMER.DISPUTE.CREATED": "open",
    "CUSTOMER.DISPUTE.UPDATED": "updated", "CUSTOMER.DISPUTE.RESOLVED": "resolved",
    "MERCHANT.ONBOARDING.COMPLETED": "onboarded", "MERCHANT.PARTNER-CONSENT.REVOKED": "revoked",
  };
  for (const [event_type, state] of Object.entries(states)) {
    const resource = { id: "resource", dispute_id: "dispute", merchant_id: "merchant", amount: toMoney(amount),
      supplementary_data: { related_ids: { capture_id: "cap" } } };
    const normalized = normalizePayPalEvent({ id: "evt", event_type, resource });
    assert.equal(normalized?.state, state);
    assert.equal(normalized.id, event_type.startsWith("MERCHANT") ? "merchant" :
      event_type.startsWith("CUSTOMER") ? "dispute" : "resource");
    assert.deepEqual(normalized.amount, amount);
    if (state === "refunded" || state === "pending" || state === "failed" || state === "reversed") assert.equal(normalized.captureId, "cap");
  }
  assert.equal(normalizePayPalEvent({ id: "evt", event_type: "other", resource: {} }), null);

  const reversedViaUpLink = normalizePayPalEvent({
    id: "evt_rev_up",
    event_type: "PAYMENT.CAPTURE.REVERSED",
    resource: {
      id: "REF_123",
      amount: toMoney(amount),
      links: [{ rel: "up", href: "https://api-m.paypal.com/v2/payments/captures/CAP_999?source=webhook" }],
    },
  });
  assert.equal(reversedViaUpLink?.id, "REF_123");
  assert.equal(reversedViaUpLink?.captureId, "CAP_999");

  const reversedCaptureItself = normalizePayPalEvent({
    id: "evt_rev_cap",
    event_type: "PAYMENT.CAPTURE.REVERSED",
    resource: {
      id: "CAP_999",
      amount: toMoney(amount),
      links: [{ rel: "up", href: "https://api-m.paypal.com/v2/checkout/orders/ORD_1" }],
    },
  });
  assert.equal(reversedCaptureItself?.id, "CAP_999");
  assert.equal(reversedCaptureItself?.captureId, "CAP_999");
});

test("evidence rejects more than ten formatted notes or oversized documents before reconciliation", async () => {
  const { gateway, fake } = fixture();
  const p = { disputeId: "D1", key: "evidence" };
  const limit = 10 * 2000 - "product_description = ".length;
  const bytes = Buffer.alloc(3_500_000);
  bytes.write("%PDF-");
  const attachments = (["receipt", "shipping_documentation", "customer_signature"] as const)
    .map(field => ({ field, bytes, filename: field + ".pdf", mimeType: "application/pdf" as const }));
  for (const evidence of [{ productDescription: "x".repeat(limit + 1) }, { attachments }]) {
    assert.deepEqual(await failure(gateway.submitEvidence({ ...p, ...evidence, reconcile: true }, o)),
      { kind: "provider", code: "invalid", unknown: false });
  }
  assert.equal(fake.requests.length, 0);
  fake.addDispute(p.disputeId);
  await value(gateway.submitEvidence({ ...p, productDescription: "x".repeat(limit) }, o));
});

test("evidence validates, deduplicates files and reconciles after lost acknowledgement", async () => {
  const { gateway, client, fake } = fixture();
  fake.addDispute("D1");
  assert.equal((await value(client.listDisputes({}, o))).items[0].dispute_id, "D1");
  const file = { bytes: Buffer.from("%PDF-1.7"), filename: "receipt.pdf", mimeType: "application/pdf" } as const;
  const p = { disputeId: "D1", key: "evidence", shippingTrackingNumber: "123", shippingCarrier: "FedEx",
    attachments: [{ ...file, field: "receipt" as const }, { ...file, field: "shipping_documentation" as const }] };
  await failure(gateway.submitEvidence({ ...p, productDescription: "x".repeat(20001) }, o));
  await failure(gateway.submitEvidence({ ...p, reconcileOnly: true }, o));
  fake.fault("timeout", /provide-evidence$/);
  assert.equal((await failure(gateway.submitEvidence(p, o))).kind, "retryable");
  await value(gateway.submitEvidence({ ...p, reconcile: true }, o));
  const uploads = fake.requests.filter(r => r.url.endsWith("/provide-evidence"));
  assert.equal(uploads.length, 1);
  const form = await uploads[0].formData();
  assert.ok(form.has("file1") && !form.has("file2"));
  const input = form.get("input");
  assert.ok(input instanceof Blob);
  assert.equal(JSON.parse(await input.text()).evidences[0].evidence_info.tracking_info[0].carrier_name, "FEDEX");
  assert.equal((await failure(gateway.submitEvidence({ ...p, key: "other" }, o))).code, "conflict");
  fake.addDispute("D2");
  await value(gateway.submitEvidence({ disputeId: "D2", key: "text", customerCommunication: "Delivered" }, o));
});

function reportingClient(body: object, status = 200) {
  const { options, fake } = fixture();
  return new PayPalClient({ ...options, fetch: async (input, init) =>
    String(input).endsWith("/token") ? fake.fetch(input, init) : Response.json(body, { status }) });
}

const emptyWindow = { account_number: "M5V4PKQPW56B8", page: 1, total_items: 0, total_pages: 0, links: [] };

test("empty PayPal transaction windows end both finance feeds", async () => {
  const client = reportingClient(emptyWindow);
  assert.deepEqual((await value(client.listTransactions({}, o))).transaction_details, []);
  const { finance } = createPayPalGateway(route, client, () => epoch);
  const query = { since: new Date(epoch - 86_400_000).toISOString(), cursor: null };
  assert.deepEqual(await value(finance.listBalanceTransactions(query, o)), { rows: [], next: null });
  assert.deepEqual(await value(finance.listPayouts(query, o)), { rows: [], next: null });
});

test("omitted transaction details require both item and page totals to be zero", async () => {
  for (const body of [{ ...emptyWindow, total_items: 5 }, { ...emptyWindow, total_pages: 2 }]) {
    assert.equal((await failure(reportingClient(body).listTransactions({}, o))).code, "malformed");
  }
});

test("transaction pages require a nonnegative safe integer item count even with details", async () => {
  for (const total_items of [undefined, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const client = reportingClient({ ...emptyWindow, total_items, transaction_details: [] });
    assert.equal((await failure(client.listTransactions({}, o))).code, "malformed");
  }
});

test("omitted dispute and balance arrays normalize to empty lists", async () => {
  const client = reportingClient({});
  assert.deepEqual(await value(client.listDisputes({}, o)), { items: [] });
  assert.deepEqual(await value(client.getBalances(o)), { balances: [] });
  assert.equal((await failure(reportingClient({ name: "NOT_FOUND" }, 404).getBalances(o))).code, "invalid");
});

test("PayPal rejects non-array collections even on empty pages", async () => {
  for (const bad of ["bad", {}, 1, null]) {
    const client = reportingClient({ ...emptyWindow, transaction_details: bad, items: bad, balances: bad });
    assert.equal((await failure(client.listTransactions({}, o))).code, "malformed");
    assert.equal((await failure(client.listDisputes({}, o))).code, "malformed");
    assert.equal((await failure(client.getBalances(o))).code, "malformed");
  }
});

test("finance pages retain signed exact money, withdrawal IDs and a fixed window", async () => {
  const { gateway, fake, paymentId } = await checkout("auto");
  await value(gateway.refund({ paymentId, key: "refund", amount: { ...amount, minor: 234n } }, o));
  fake.addPayout("PO", { currency_code: "USD", value: "-1.00" });
  const finance = gateway.finance;
  assert.deepEqual(await value(finance.getBalance(o)), [{ currency: "USD", minor: 900n }]);
  const since = new Date(epoch - 60000).toISOString();
  let cursor: string | null = null;
  const rows = [];
  const payouts = [];
  do {
    const page: Page<Movement> = await value(finance.listBalanceTransactions({ cursor, since }, o));
    rows.push(...page.rows);
    payouts.push(...(await value(finance.listPayouts({ cursor, since }, o))).rows);
    cursor = page.next;
  } while (cursor);
  assert.deepEqual(rows.map(row => row.gross.minor), [1234n, -234n, -100n]);
  assert.deepEqual(payouts.map(row => row.id), ["PO"]);
  assert.equal(rows[1].paymentId, paymentId);
  await failure(finance.listPayouts({ since, cursor: "bad" }, o));
});

test("invalid request IDs never trigger OAuth and raw credentials stay out of failures", async () => {
  const { gateway, fake, options } = fixture();
  for (const key of ["", " ", "bad\nkey"]) await failure(gateway.createSession({ ...purchase, key }, o));
  assert.equal(fake.requests.length, 0);
  const client = new PayPalClient({ ...options, fetch: async () => { throw new Error("Bearer secret"); } });
  assert.deepEqual(await failure(client.getOrder("id", o)), { kind: "retryable", code: "timeout", outcome: "unsent" });
  await value(gateway.createSession(purchase, o));
  assert.ok(fake.requests.every(r => !r.headers.has("authorization")));
  assert.equal(fake.requests.at(-1)?.headers.get("paypal-request-id"), purchase.key);
});

test("authorization lookup after final partial capture returns the actual charged amount", async () => {
  const { gateway, paymentId } = await checkout("manual");
  const captured = await value(gateway.capture({ paymentId, key: "capture", amount: { ...amount, minor: 100n } }, o));
  assert.deepEqual(await value(gateway.retrievePayment(paymentId, o)), captured);
});

test("declines and malformed successful responses expose only classified failures", async () => {
  const { options } = fixture();
  let issue = "INSUFFICIENT_FUNDS";
  const client = new PayPalClient({ ...options, fetch: async (url, init) => {
    if (String(url).endsWith("/token")) return options.fetch(url, init);
    return Response.json({ details: [{ issue }], message: "private" }, { status: 422 });
  } });
  assert.deepEqual(await failure(client.captureOrder("order", "key", o)), { kind: "decline", code: "funds", final: true });
  issue = "INSTRUMENT_DECLINED";
  assert.deepEqual(await failure(client.captureOrder("order", "retry", o)), { kind: "decline", code: "other", final: false });
  const malformed = new PayPalClient({ ...options, fetch: async () =>
    Response.json({ token_type: 123, access_token: "private", expires_in: 3600 }) });
  assert.deepEqual(await failure(malformed.getOrder("order", o)), { kind: "provider", code: "malformed", unknown: false });
  assert.throws(() => fromMoney({ currency_code: "JPY", value: "1.01" }));
  assert.throws(() => fromMoney({ currency_code: "USD", value: "1.001" }));
});

test("authorization, capture, refund and void POSTs carry their own operation key", async () => {
  const { fake, gateway, paymentId } = await checkout("manual");
  const capture = await value(gateway.capture({ paymentId, amount, key: "final" }, o));
  await value(gateway.refund({ paymentId: capture.paymentId!, amount, key: "refund" }, o));
  const keys = (server: FakePayPal) => server.requests.filter(r => r.method === "POST" && !r.url.endsWith("/token"))
    .map(r => r.headers.get("paypal-request-id"));
  assert.deepEqual(keys(fake), ["create", "confirm", "confirm", "final", "refund"]);
  const other = await checkout("manual");
  await value(other.gateway.void({ paymentId: other.paymentId, key: "void" }, o));
  assert.equal(keys(other.fake).at(-1), "void");
});

test("PayPal shipping preferences: SET_PROVIDED_ADDRESS, NO_SHIPPING, and confirm address agreement", async () => {
  const { fake, gateway } = fixture();
  const shippingAddress = {
    name: "Jane Buyer",
    address1: "1 Main St",
    address2: "Suite 400",
    city: "Toronto",
    provinceCode: "ON",
    zip: "M5V 1A1",
    countryCode: "CA",
  };

  assert.equal((await failure(gateway.createSession({ ...purchase, key: "missing-addr", shippingRequired: true }, o))).code, "invalid");
  assert.equal(fake.orders.size, 0);

  const digital = await value(gateway.createSession({ ...purchase, key: "digital", shippingRequired: false }, o));
  const digitalReq = await fake.requests.at(-1)!.json() as {
    purchase_units: { shipping?: unknown }[];
    payment_source: { paypal: { experience_context: { shipping_preference?: string } } };
  };
  assert.equal(digitalReq.payment_source.paypal.experience_context.shipping_preference, "NO_SHIPPING");
  assert.equal(digitalReq.purchase_units[0].shipping, undefined);
  fake.approve(digital.id);
  assert.equal((await value(gateway.confirm({ key: "confirm-digital", sessionId: digital.id, token: digital.id }, o))).state, "paid");

  const shippable = await value(gateway.createSession({
    ...purchase, key: "ship-ok", shippingRequired: true, shippingAddress,
  }, o));
  const shipReq = await fake.requests.at(-1)!.json() as {
    purchase_units: { shipping?: { name?: { full_name?: string }; address?: Record<string, string> } }[];
    payment_source: { paypal: { experience_context: { shipping_preference?: string } } };
  };
  assert.equal(shipReq.payment_source.paypal.experience_context.shipping_preference, "SET_PROVIDED_ADDRESS");
  assert.deepEqual(shipReq.purchase_units[0].shipping, {
    name: { full_name: "Jane Buyer" },
    address: {
      address_line_1: "1 Main St",
      address_line_2: "Suite 400",
      admin_area_2: "Toronto",
      admin_area_1: "ON",
      postal_code: "M5V 1A1",
      country_code: "CA",
    },
  });
  fake.approve(shippable.id, {
    shipping: {
      address: {
        address_line_1: "  1   main st ",
        address_line_2: "  suite   400 ",
        admin_area_2: "toronto",
        admin_area_1: "on",
        postal_code: "m5v1a1",
        country_code: "ca",
      },
    },
  });
  assert.equal((await value(gateway.confirm({ key: "confirm-ship-ok", sessionId: shippable.id, token: shippable.id }, o))).state, "paid");

  const tampered = await value(gateway.createSession({
    ...purchase, key: "ship-mismatch", shippingRequired: true, shippingAddress,
  }, o));
  fake.approve(tampered.id, {
    shipping: {
      address: {
        address_line_1: "999 Other Ave",
        address_line_2: "Suite 400",
        admin_area_2: "Ottawa",
        admin_area_1: "ON",
        postal_code: "K1A 0B1",
        country_code: "CA",
      },
    },
  });
  const capturesBefore = fake.captures.size;
  const refused = await failure(gateway.confirm({ key: "confirm-mismatch", sessionId: tampered.id, token: tampered.id }, o));
  assert.deepEqual(refused, {
    kind: "provider",
    code: "conflict",
    unknown: false,
    reason: "shipping_address_mismatch",
  });
  assert.equal(fake.captures.size, capturesBefore);
  assert.equal(fake.orders.get(tampered.id)?.status, "APPROVED");

  const addr2Changed = await value(gateway.createSession({
    ...purchase, key: "ship-addr2-mismatch", shippingRequired: true, shippingAddress,
  }, o));
  fake.approve(addr2Changed.id, {
    shipping: {
      address: {
        address_line_1: "1 Main St",
        address_line_2: "Unit 999",
        admin_area_2: "Toronto",
        admin_area_1: "ON",
        postal_code: "M5V 1A1",
        country_code: "CA",
      },
    },
  });
  assert.deepEqual(await failure(gateway.confirm({ key: "confirm-addr2-mismatch", sessionId: addr2Changed.id, token: addr2Changed.id }, o)), {
    kind: "provider",
    code: "conflict",
    unknown: false,
    reason: "shipping_address_mismatch",
  });
  assert.equal(fake.captures.size, capturesBefore);

  const addr2Dropped = await value(gateway.createSession({
    ...purchase, key: "ship-addr2-dropped", shippingRequired: true, shippingAddress,
  }, o));
  fake.approve(addr2Dropped.id, {
    shipping: {
      address: {
        address_line_1: "1 Main St",
        admin_area_2: "Toronto",
        admin_area_1: "ON",
        postal_code: "M5V 1A1",
        country_code: "CA",
      },
    },
  });
  assert.deepEqual(await failure(gateway.confirm({ key: "confirm-addr2-dropped", sessionId: addr2Dropped.id, token: addr2Dropped.id }, o)), {
    kind: "provider",
    code: "conflict",
    unknown: false,
    reason: "shipping_address_mismatch",
  });
  assert.equal(fake.captures.size, capturesBefore);

  const omittedAddress = await value(gateway.createSession({
    ...purchase, key: "ship-omitted", shippingRequired: true, shippingAddress,
  }, o));
  fake.approve(omittedAddress.id, { shipping: {} });
  assert.deepEqual(await failure(gateway.confirm({ key: "confirm-omitted", sessionId: omittedAddress.id, token: omittedAddress.id }, o)), {
    kind: "provider",
    code: "conflict",
    unknown: false,
    reason: "shipping_address_mismatch",
  });
  assert.equal(fake.captures.size, capturesBefore);
  assert.equal(fake.orders.get(omittedAddress.id)?.status, "APPROVED");

  const postFake = new FakePayPal(() => epoch);
  const postCaptureFetch: typeof fetch = async (input, init) => {
    const res = await postFake.fetch(input, init);
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/capture") && res.ok) {
      const body = await res.json() as { purchase_units: { shipping?: { address?: Record<string, string> } }[] };
      body.purchase_units[0].shipping = {
        address: {
          address_line_1: "777 Post Capture St",
          address_line_2: "Suite 400",
          admin_area_2: "Toronto",
          admin_area_1: "ON",
          postal_code: "M5V 1A1",
          country_code: "CA",
        },
      };
      return Response.json(body, { status: res.status });
    }
    return res;
  };
  const postGateway = createPayPalGateway(
    route,
    new PayPalClient({ clientId: "platform", clientSecret: "test-only", fetch: postCaptureFetch, now: () => epoch }),
    () => epoch,
    1,
  );
  const postSession = await value(postGateway.createSession({
    ...purchase, key: "ship-post-capture", shippingRequired: true, shippingAddress,
  }, o));
  postFake.approve(postSession.id);
  const postRefused = await failure(postGateway.confirm({ key: "confirm-post-capture", sessionId: postSession.id, token: postSession.id }, o));
  assert.deepEqual(postRefused, {
    kind: "provider",
    code: "conflict",
    unknown: true,
    reason: "shipping_address_mismatch_after_capture",
  });
});
