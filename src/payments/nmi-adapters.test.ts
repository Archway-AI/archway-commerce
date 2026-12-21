import { createHmac as webhookHmac } from "node:crypto";
import { verifyNmiWebhook } from "./nmi-webhook.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { FakeNmi } from "./fake-nmi.ts";
import { nmiClient } from "./nmi-client.ts";
import { nmiFinance } from "./nmi-finance.ts";
import type { Result } from "./port.ts";

const options = { timeoutMs: 500, retries: 0 } as const;
const config = { securityKey: "fixture-key", environment: "sandbox" } as const;
const amount = (minor: bigint, currency = "USD") => ({ minor, currency });
const purchase = (orderId: string) => ({ orderId, amount: amount(1099n), paymentToken: "token +" + orderId });
function setup() {
  const fake = new FakeNmi(config.securityKey, "fixture-signing");
  return { fake, client: nmiClient({ ...config, fetch: fake.fetch }) };
}
function value<T>(r: Awaited<Result<T>>) {
  assert.ok(r.ok);
  return r.value;
}

test("NMI auth allows one partial or full capture, then only an unsettled void or settled refund", async () => {
  const { client, fake } = setup();
  for (const minor of [400n, 1099n]) {
    const auth = value(await client.auth(purchase(String(minor)), options));
    const adjustment = { ...auth, amount: amount(minor) };
    assert.equal((await client.capture({ ...auth, amount: amount(1100n) }, options)).ok, false);
    assert.equal((await client.refund(adjustment, options)).ok, false);
    value(await client.capture(adjustment, options));
    assert.equal((await client.capture(adjustment, options)).ok, false);
    assert.equal((await client.refund(adjustment, options)).ok, false);
    if (minor === 400n) {
      value(await client.void(auth, options));
      assert.throws(() => fake.settle(auth.transactionId));
    } else {
      fake.settle(auth.transactionId);
      assert.equal((await client.void(auth, options)).ok, false);
      value(await client.refund({ ...auth, amount: amount(99n) }, options));
      assert.equal((await client.refund(adjustment, options)).ok, false);
      value(await client.refund({ ...auth, amount: amount(1000n) }, options));
    }
  }
});

test("NMI CIT hands the vault reference only to its receiver and binds MIT to that credential", async () => {
  const { fake } = setup();
  const client = nmiClient({ ...config, fetch: async (url, init) => {
    const response = await fake.fetch(url, init);
    return new Response(await response.text() + "&network_transaction_id=987654");
  } });
  const refs: { customerVaultId: string; initialTransactionId: string }[] = [];
  const p = purchase("first");
  const receipt = value(await client.sale({ ...p, vault: { indicator: "recurring", receive: ref => { refs.push(ref); } } }, options));
  assert.equal(refs.length, 1);
  assert.equal(refs[0].initialTransactionId, receipt.transactionId);
  for (const secret of [config.securityKey, p.paymentToken, refs[0].customerVaultId])
    assert.ok(!JSON.stringify(receipt).includes(secret));
  assert.equal((await client.sale({ ...p, paymentToken: "new" }, options)).ok, false);
  assert.equal((await client.sale({ ...p, orderId: "another" }, options)).ok, false);
  const mit = { orderId: "next", amount: p.amount, ...refs[0], indicator: "recurring" as const };
  assert.equal((await client.sale({ ...mit, initialTransactionId: "999999" }, options)).ok, false);
  assert.equal((await client.sale({ ...mit, indicator: "unscheduled" }, options)).ok, false);
  value(await client.sale(mit, options));
});

test("NMI sandbox vault requests separate storage, schedule and initiator, even without a network ID", async () => {
  for (const indicator of ["unscheduled", "recurring", "installment"] as const) {
    const { fake } = setup();
    const forms: URLSearchParams[] = [];
    const client = nmiClient({ ...config, fetch: async (url, init) => {
      forms.push(new URLSearchParams(String(init?.body)));
      return fake.fetch(url, init);
    } });
    const refs: { customerVaultId: string; initialTransactionId: string }[] = [];
    const first = value(await client.sale({ ...purchase("vault"), vault: { indicator, receive: v => { refs.push(v); } } }, options));
    assert.equal(refs[0].initialTransactionId, first.transactionId);
    for (const initiatedBy of ["merchant", "customer"] as const) {
      value(await client.sale({ ...refs[0], orderId: initiatedBy, amount: amount(1099n), indicator, initiatedBy }, options));
    }
    assert.deepEqual(forms.map(f => [f.get("stored_credential_indicator"), f.get("initiated_by"), f.get("initial_transaction_id")]), [
      ["stored", "customer", null], ["used", "merchant", first.transactionId], ["used", "customer", first.transactionId],
    ]);
    for (const form of forms) {
      assert.equal(form.get("test_mode"), "enabled");
      assert.equal(form.get("billing_method"), indicator === "unscheduled" ? null : indicator);
    }
  }
});

test("FakeNmi refuses schedule names as storage indicators and explicit unscheduled billing", async () => {
  const { fake } = setup();
  for (const [indicator, billing] of [["recurring", ""], ["used", ""], ["stored", "unscheduled"]]) {
    const form = new URLSearchParams({ security_key: config.securityKey, type: "sale", amount: "10.99", currency: "USD",
      orderid: "bad", payment_token: "tok", dup_seconds: "120", customer_vault: "add_customer",
      initiated_by: "customer", stored_credential_indicator: indicator, test_mode: "enabled" });
    if (billing) form.set("billing_method", billing);
    const response = await fake.fetch("https://secure.nmi.com/api/transact.php", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form.toString(),
    });
    assert.equal(new URLSearchParams(await response.text()).get("response"), "3");
  }
});

test("NMI accepts currency on a void response without a requested currency", async () => {
  const { fake } = setup();
  let currency: string | null = null;
  const client = nmiClient({ ...config, fetch: async (url, init) => {
    const response = await fake.fetch(url, init);
    currency = new URLSearchParams(await response.clone().text()).get("currency");
    return response;
  } });
  const sale = value(await client.sale(purchase("void"), options));
  assert.deepEqual(value(await client.void(sale, options)), sale);
  assert.equal(currency, "USD");
});

test("NMI lost response reconciles exact amount, currency and type without another write", async () => {
  const { fake, client } = setup();
  fake.timeoutNext = true;
  const p = { ...purchase("lost"), amount: amount(9007199254740993n, "JPY") };
  assert.deepEqual(await client.sale(p, options), { ok: false, error: { kind: "retryable", code: "timeout", outcome: "unknown" } });
  const search = { orderId: p.orderId, type: "sale", amount: p.amount } as const;
  for (const mismatch of [{ orderId: "absent" }, { amount: amount(1n, "JPY") }, { amount: amount(p.amount.minor) }, { type: "auth" as const }]) {
    assert.deepEqual(await client.reconcileByOrderId({ ...search, ...mismatch }, options),
      { ok: false, error: { kind: "retryable", code: "unavailable", outcome: "unknown" } });
  }
  const match = value(await client.reconcileByOrderId(search, options));
  assert.equal(match.state, "matched");
  assert.equal(fake.writes, 1);
  fake.settle(match.transactionId);
  for (let i = 0; i < 2; i++) value(await client.refund({ transactionId: match.transactionId, amount: amount(5n, "JPY") }, options));
  assert.deepEqual(await client.reconcileByOrderId({ ...search, type: "refund", amount: amount(5n, "JPY") }, options),
    { ok: false, error: { kind: "provider", code: "conflict", unknown: true } });
  assert.equal(fake.writes, 3);
});

test("NMI rejects live dispatch, unsafe overrides, invalid amounts, retries and missing credentials before fetch", async () => {
  let calls = 0;
  const transport: typeof fetch = async () => { calls++; throw new Error(); };
  for (const overrides of [{ environment: "production" as const }, { securityKey: "" }, { baseUrl: "https://unsafe.invalid" }]) {
    const client = nmiClient({ ...config, ...overrides, env: { ARCHWAY_ALLOW_LIVE_PAYMENTS: "true" }, fetch: transport });
    assert.equal((await client.sale(purchase("blocked"), options)).ok, false);
    assert.equal((await client.settlements("20261201000000", "20261201235959", options)).ok, false);
  }
  const client = nmiClient({ ...config, fetch: transport });
  for (const a of [amount(0n), amount(-1n), amount(100n, "KWD")])
    assert.equal((await client.sale({ ...purchase("bad"), amount: a }, options)).ok, false);
  assert.equal((await client.sale(purchase("bad"), { ...options, retries: 1 })).ok, false);
  assert.equal(calls, 0);
  const { fake } = setup();
  const wrong = nmiClient({ ...config, securityKey: "invalid", fetch: fake.fetch });
  assert.equal((await wrong.sale(purchase("wrong"), options)).ok, false);
  assert.equal(fake.writes, 0);
});

test("NMI form encoding and mapping of refusals and malformed responses", async () => {
  const p = purchase("wire");
  const responses = ["response=2&response_code=210", "response=3", "response=1&transactionid=42&amount=10.999",
    "response=1&transactionid=42&response=2"];
  let calls = 0;
  const client = nmiClient({ ...config, baseUrl: "http://localhost:8899", fetch: async (url, init) => {
    assert.equal(url, "http://localhost:8899/api/transact.php");
    assert.ok(init?.signal instanceof AbortSignal);
    const fields = new URLSearchParams(String(init.body));
    assert.equal(fields.get("amount"), "10.99");
    assert.equal(fields.get("payment_token"), p.paymentToken);
    return new Response(responses[calls++]);
  } });
  for (const code of ["funds", "invalid", "malformed", "malformed"]) {
    const r = await client.sale(p, options);
    assert.ok(!r.ok);
    assert.equal(r.error.code, code);
  }
});

test("NMI Query rejects DTDs, malformed XML, duplicate fields and oversized or deeply nested content", async () => {
  const { fake, client } = setup();
  fake.malformedNext = true;
  const p = purchase("xml");
  assert.deepEqual(await client.sale(p, options), { ok: false, error: { kind: "provider", code: "malformed", unknown: true } });
  for (const xml of ["<!DOCTYPE x><nm_response/>", "<nm_response>&x;</nm_response>", "<nm_response></bad>",
    "<nm_response><transaction><order_id>1</order_id><order_id>2</order_id></transaction></nm_response>",
    "<nm_response>" + "<x>".repeat(13) + "</x>".repeat(13) + "</nm_response>", " ".repeat(4194305)]) {
    const malformed = nmiClient({ ...config, fetch: async () => new Response(xml) });
    assert.deepEqual(await malformed.reconcileByOrderId({ ...p, type: "sale" }, options),
      { ok: false, error: { kind: "provider", code: "malformed", unknown: false } });
  }
});

test("NMI UTC finance cursor, signed refunds, exact totals and atomic invalid-row rejection", async () => {
  const { fake, client } = setup();
  const now = () => new Date("2026-10-02T09:30:00Z");
  const sale = value(await client.sale(purchase("finance"), options));
  fake.settle(sale.transactionId, "123", new Date("2026-10-01T14:25:00Z"));
  const refund = value(await client.refund({ ...sale, amount: amount(99n) }, options));
  fake.settle(refund.transactionId, "123", new Date("2026-10-01T15:25:00Z"));
  const second = value(await client.sale({ ...purchase("yen"), amount: amount(500n, "JPY") }, options));
  fake.settle(second.transactionId, "234", now());
  const finance = nmiFinance(client, now);
  const first = { since: "2026-10-01", cursor: null };
  assert.equal(value(await finance.getBalance(options)), null);
  const batches = value(await finance.listPayouts(first, options));
  assert.equal(batches.next, "2026-10-02");
  assert.deepEqual(batches.rows.map(p => p.amount), [amount(1000n)]);
  const movements = value(await finance.listBalanceTransactions({ ...first, payoutId: "123" }, options));
  assert.equal(movements.next, batches.next);
  assert.deepEqual(movements.rows.map(m => [m.gross.minor, m.fee, m.net]), [[1099n, null, null], [-99n, null, null]]);
  const next = { ...first, cursor: batches.next };
  assert.equal(value(await finance.listPayouts(next, options)).next, null);
  assert.deepEqual(value(await finance.listBalanceTransactions(next, options)).rows[0].gross, amount(500n, "JPY"));

  const bad = nmiFinance(nmiClient({ ...config, fetch: async (url, init) => {
    const xml = await (await fake.fetch(url, init)).text();
    return new Response(xml.replace(">0.99<", ">0.999<").replace(">500<", ">500.0<"));
  } }), now);
  for (const cursor of [first, next]) {
    assert.equal((await bad.listPayouts(cursor, options)).ok, false);
    assert.equal((await bad.listBalanceTransactions(cursor, options)).ok, false);
  }
});

test("NMI aborts an in-flight send at the deadline and never retries a reset", async () => {
  let sends = 0;
  const client = nmiClient({ environment: "sandbox", securityKey: "offline", fetch: async (_, init) => {
    sends++;
    assert.equal(init?.redirect, "error");
    const signal = init?.signal;
    assert.ok(signal);
    if (sends === 1) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 1000);
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(signal.reason);
        }, { once: true });
      });
      return new Response("response=1&transactionid=123");
    }
    throw new Error("connection reset with private contents");
  } });
  const p = { orderId: "deadline", amount: { currency: "USD", minor: 123n }, paymentToken: "offline-token" };
  const unknown = { ok: false, error: { kind: "retryable", code: "timeout", outcome: "unknown" } };
  assert.deepEqual(await client.sale(p, { timeoutMs: 5, retries: 0 }), unknown);
  assert.deepEqual(await client.sale({ ...p, orderId: "reset" }, { timeoutMs: 500, retries: 0 }), unknown);
  assert.equal(sends, 2);
});

test("NMI rejects oversized and invalid UTF-8 responses without exposing the body", async () => {
  for (const bytes of [Buffer.alloc(4 * 1024 * 1024 + 1), Buffer.from([0xff]), Buffer.from([0xc2])]) {
    const client = nmiClient({ environment: "sandbox", securityKey: "offline", fetch: async () => new Response(bytes) });
    const result = await client.void({ transactionId: "123" }, { timeoutMs: 1000, retries: 0 });
    assert.deepEqual(result, { ok: false, error: { kind: "provider", code: "malformed", unknown: true } });
  }
});

test("NMI checks the production switch on every request, including settlement reads", async () => {
  const env: NodeJS.ProcessEnv = { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" };
  const calls: string[] = [];
  const client = nmiClient({ environment: "production", env, securityKey: "offline-key", fetch: async (url, init) => {
    calls.push(String(url));
    const form = new URLSearchParams(String(init?.body));
    assert.equal(form.get("payment_token"), "a+b&c=d");
    assert.equal(form.get("security_key"), "offline-key");
    assert.equal(form.has("test_mode"), false);
    assert.equal(form.get("amount"), "9007199254740993.01");
    return new Response("response=1&transactionid=42");
  } });
  const options = { timeoutMs: 500, retries: 0 } as const;
  const sale = await client.sale({ orderId: "ck_first", amount: { currency: "USD", minor: 900719925474099301n },
    paymentToken: "a+b&c=d" }, options);
  assert.deepEqual(sale, { ok: true, value: { transactionId: "42" } });
  env.ARCHWAY_ALLOW_LIVE_PAYMENTS = "true";
  assert.deepEqual(await client.settlements("20251201000000", "20251201235959", options),
    { ok: false, error: { kind: "provider", code: "configuration", unknown: false } });
  assert.deepEqual(calls, ["https://secure.nmi.com/api/transact.php"]);
});

test("NMI authenticates the exact nonce and UTF-8 bytes and deduplicates by event ID", () => {
  const key = "offline-signing-key";
  const fake = new FakeNmi("offline-key", key);
  const body = Buffer.from(' {"event_id":"ev1","event_type":"transaction.sale.success","event_body":' +
    '{"transaction_id":"42","amount":"12.34","currency":"USD","name":"Zoë","payment_token":"secret","ccnumber":"masked"}}\n');
  const header = fake.signWebhook(body, "abc-1");
  assert.equal(header, "t=abc-1,s=" + webhookHmac("sha256", key).update("abc-1.").update(body).digest("hex"));
  const verified = verifyNmiWebhook(body, header, key, "USD");
  assert.deepEqual(verified, { ok: true, events: [{ eventId: "ev1", kind: "payment", providerPaymentId: "42",
    state: "paid", amount: { minor: 1234n, currency: "USD" }, requiresReread: true }] });
  assert.deepEqual(verifyNmiWebhook(body, fake.signWebhook(body, "123"), key, "USD"), verified);
  const lower = body.toString().replace("USD", "usd");
  assert.deepEqual(verifyNmiWebhook(lower, fake.signWebhook(lower, "123"), key, "USD"), verified);
  assert.deepEqual(verifyNmiWebhook(body, header, key, "usd"), verified);
  for (const bad of [null, "", header + ",s=bad", "t=extra," + header, header.slice(0, -1), header.replace("abc", "def")]) {
    assert.deepEqual(verifyNmiWebhook(body, bad, key, "USD"), { ok: false, status: 401 });
  }
  assert.equal(verifyNmiWebhook(body, header, "wrong", "USD").ok, false);
  assert.equal(verifyNmiWebhook(body.toString().trim(), header, key, "USD").ok, false);
  assert.deepEqual(verifyNmiWebhook(Buffer.alloc(1048577), header, key, "USD"), { ok: false, status: 413 });
});

test("NMI signs payment, refund, chargeback and recurring hints and rejects malformed amounts", () => {
  const fake = new FakeNmi("offline", "signing");
  const verify = (raw: string) => verifyNmiWebhook(raw, fake.signWebhook(raw, "nonce"), "signing", "JPY");
  const event = (event_type: string, amount = "97") => verify(JSON.stringify({ event_id: "ev", event_type,
    event_body: { transaction_id: "1", original_transaction_id: "2", chargeback_id: "3", subscription_id: "4", amount } }));
  for (const [type, expected] of [
    ["transaction.sale.failure", "declined"], ["transaction.auth.success", "authorized"],
    ["transaction.capture.success", "paid"], ["transaction.void.success", "voided"],
    ["transaction.refund.success", "refund"], ["chargeback.created", "dispute"], ["recurring.add", "billing"], ["unknown", "ignored"],
  ]) {
    const result = event(type);
    assert.ok(result.ok);
    const fact = result.events[0];
    assert.equal(fact.kind === "payment" ? fact.state : fact.kind, expected);
    if (fact.kind !== "ignored") assert.equal(fact.amount?.minor, 97n);
  }
  assert.deepEqual(event("transaction.sale.success", "97.0"), { ok: false, status: 400 });
  assert.deepEqual(verify('{"event_id":"a","event_id":"b","event_type":"unknown"}'), { ok: false, status: 400 });
});

test("NMI emits one complete cross-midnight batch with sale and captured amount", async () => {
  const { client, fake } = setup();
  const sale = value(await client.sale(purchase("before"), options));
  const auth = value(await client.auth(purchase("after"), options));
  value(await client.capture({ ...auth, amount: amount(501n) }, options));
  fake.settle(sale.transactionId, "456", new Date("2026-10-01T23:59:59Z"));
  fake.settle(auth.transactionId, "456", new Date("2026-10-02T00:00:01Z"));
  const finance = nmiFinance(client, () => new Date("2026-10-02T12:00:00Z"));
  const first = { since: "2026-10-01", cursor: null };
  const page = value(await finance.listPayouts(first, options));
  assert.deepEqual(page.rows, []);
  const second = { ...first, cursor: page.next };
  assert.deepEqual(value(await finance.listPayouts(second, options)), { next: null, rows: [
    { id: "456", kind: "batch", state: "settled", created: "2026-10-02T00:00:00Z", amount: amount(1600n) },
  ] });
  assert.deepEqual(value(await finance.listBalanceTransactions(first, options)).rows, []);
  const movements = value(await finance.listBalanceTransactions(second, options)).rows;
  assert.deepEqual(movements.map(m => [m.type, m.gross.minor, m.created, m.payoutId]), [
    ["sale", 1099n, "2026-10-01T23:59:59Z", "456"], ["capture", 501n, "2026-10-02T00:00:01Z", "456"],
  ]);
});

test("NMI ignores unrelated query actions without requiring card fields", async () => {
  const { fake, client } = setup();
  const p = purchase("mixed");
  const receipt = value(await client.sale(p, options));
  const mixed = nmiClient({ ...config, fetch: async (url, init) => {
    const xml = await (await fake.fetch(url, init)).text();
    return new Response(xml.replace("<action>", "<action><action_type>check_return</action_type></action>" +
      "<action><action_type>settle</action_type></action><action>"));
  } });
  assert.equal(value(await mixed.reconcileByOrderId({ ...p, type: "sale" }, options)).transactionId, receipt.transactionId);
});
