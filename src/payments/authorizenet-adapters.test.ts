import { createHmac as webhookHmac } from "node:crypto";
import { verifyAuthorizeNetWebhook } from "./authorizenet-webhook.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { authorizeNetClient } from "./authorizenet-client.ts";
import { authorizeNetFinance } from "./authorizenet-finance.ts";
import { FakeAuthorizeNet } from "./fake-authorizenet.ts";
import type { Result } from "./port.ts";

const opts = { timeoutMs: 1500, retries: 0 } as const;
const money = (minor: bigint) => ({ currency: "USD", minor });
const token = (dataValue: string) => ({ dataValue, dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT" });
const charge = (invoiceNumber: string) => ({ refId: "ref", invoiceNumber, amount: money(1234n), opaqueData: token("opaque-" + invoiceNumber) });
const config = { apiLoginId: "test-login", transactionKey: "test-key", environment: "sandbox", currency: "USD", pageSize: 1 } as const;
const since = new Date(Date.now() - 86400000).toISOString();

function setup() {
  const fake = new FakeAuthorizeNet();
  return { fake, client: authorizeNetClient({ ...config, fetch: fake.fetch }) };
}

async function value<T>(result: Result<T>) {
  const r = await result;
  assert.ok(r.ok);
  return r.value;
}
async function failure<T>(result: Result<T>) {
  const r = await result;
  assert.ok(!r.ok);
  return r.error;
}

test("Authorize.Net manual partial and full capture, unsettled void and settled partial refunds", async () => {
  const { client, fake } = setup();
  for (const minor of [500n, 1234n]) {
    const auth = await value(client.auth(charge(String(minor)), opts));
    assert.equal(auth.state, "authorized");
    const ref = { refId: "cap", refTransId: auth.transId };
    assert.equal((await failure(client.capture({ ...ref, amount: money(1235n) }, opts))).code, "invalid");
    assert.equal((await value(client.capture({ ...ref, amount: money(minor) }, opts))).state, "paid");
    const refund = { ...ref, last4: "4242", amount: money(250n) };
    assert.equal((await failure(client.refund(refund, opts))).code, "unsupported");
    fake.settle();
    await failure(client.void(ref, opts));
    await value(client.refund(refund, opts));
    await value(client.refund(refund, opts));
    await failure(client.refund({ ...refund, amount: money(minor) }, opts));
  }
  const sale = await value(client.sale(charge("void"), opts));
  assert.equal((await value(client.void({ refId: "v", refTransId: sale.transId }, opts))).state, "voided");
});

test("Authorize.Net CIM and subsequent authorization bind the original amount and network transaction", async () => {
  const { client, fake } = setup();
  const customer = await value(client.createCustomerProfile({ refId: "p", merchantCustomerId: "cust", opaqueData: token("customer") }, opts));
  const method = await value(client.createCustomerPaymentProfile({ refId: "m", customerProfileId: customer.customerProfileId, opaqueData: token("method") }, opts));
  const first = await value(client.sale({ ...charge("cit"), store: "recurring" }, opts));
  const subsequentAuthInformation = { originalNetworkTransId: first.networkTransId!, originalAuthAmount: money(1234n), reason: "resubmission" };
  const mit = { ...customer, ...method, invoiceNumber: "mit", refId: "m", amount: money(345n), subsequentAuthInformation };
  await failure(client.sale({ ...mit, subsequentAuthInformation: { ...subsequentAuthInformation, originalAuthAmount: money(100n) } }, opts));
  await failure(client.sale({ ...mit, subsequentAuthInformation: { ...subsequentAuthInformation, originalNetworkTransId: "wrong" } }, opts));
  const sent = fake.calls.length;
  assert.equal((await failure(client.sale({ ...mit, subsequentAuthInformation: { ...subsequentAuthInformation, reason: "unknown" } }, opts))).code, "invalid");
  assert.equal(fake.calls.length, sent);
  for (const reason of ["recurring", "installment", "resubmission", "delayedCharge", "reauthorization", "noShow"]) {
    const sale = { ...mit, invoiceNumber: reason, subsequentAuthInformation: { ...subsequentAuthInformation, reason } };
    assert.equal((await value(client.sale(sale, opts))).state, "paid");
  }
});

test("Authorize.Net FDS stays processing until approved or declined", async () => {
  const { client, fake } = setup();
  for (const approved of [true, false]) {
    fake.holdNext = true;
    const receipt = await value(client.sale(charge(String(approved)), opts));
    assert.equal(receipt.state, "processing");
    assert.equal(receipt.heldForReview, true);
    fake.review(receipt.transId, approved);
    const resolved = await value(client.getTransactionDetails(receipt.transId, opts));
    assert.equal(resolved.heldForReview, false);
    assert.equal(resolved.state, approved ? "paid" : "declined");
  }
  fake.declineNext = true;
  assert.deepEqual(await failure(client.sale(charge("decline"), opts)), { kind: "decline", code: "other", final: true });
});

test("Authorize.Net timeout after commit reconciles unsettled and settled pages, never resends", async () => {
  const { fake, client } = setup();
  const find = (invoiceNumber: string) => client.reconcileByInvoiceNumber({ invoiceNumber, since,
    transactionType: "authCaptureTransaction", amount: money(1234n) }, opts);
  await value(client.sale(charge("before"), opts));
  fake.timeoutNext = true;
  assert.deepEqual(await failure(client.sale(charge("lost"), opts)), { kind: "retryable", code: "timeout", outcome: "unknown" });
  fake.omitInvoice = true;
  assert.equal((await failure(find("missing"))).kind, "retryable");
  const found = await value(find("lost"));
  fake.settle();
  assert.equal((await value(find("lost"))).transId, found.transId);
  assert.equal(fake.calls.filter(c => c === "createTransactionRequest").length, 2);
  const repeat = { ...charge("lost"), opaqueData: token("fresh") };
  await failure(client.sale(repeat, opts));
  fake.now = () => new Date(Date.now() + 121000);
  await value(client.sale(repeat, opts));
  assert.deepEqual(await failure(find("lost")), { kind: "provider", code: "conflict", unknown: true });
});

test("Authorize.Net bounds, BOM, key order, live gate, account currency, and redaction", async () => {
  const { client, fake } = setup();
  const limit = "a".repeat(20);
  await failure(client.sale(charge(limit + "x"), opts));
  await failure(client.sale({ ...charge("a"), refId: limit + "x" }, opts));
  await failure(client.sale({ ...charge("a"), refId: "ø" }, opts));
  for (const extra of [{ currency: "JPY" }, { environment: "production" as const, env: { ARCHWAY_ALLOW_LIVE_PAYMENTS: "true" } }]) {
    await failure(authorizeNetClient({ ...config, ...extra, fetch: fake.fetch }).sale({ ...charge("a"), amount: { currency: extra.currency ?? "USD", minor: 1234n } }, opts));
  }
  assert.equal(fake.calls.length, 0);
  let wire = "";
  const capture = authorizeNetClient({ ...config, fetch: async (url, init) => {
    wire = String(init!.body);
    const result = await fake.fetch(url, init);
    assert.deepEqual([...new Uint8Array(await result.clone().arrayBuffer()).slice(0, 3)], [239, 187, 191]);
    return result;
  } });
  await value(capture.sale({ ...charge(limit), refId: limit }, opts));
  const req = JSON.parse(wire).createTransactionRequest;
  assert.deepEqual(Object.keys(req), ["merchantAuthentication", "refId", "transactionRequest"]);
  assert.deepEqual(Object.keys(req.transactionRequest), ["transactionType", "amount", "payment", "order", "transactionSettings"]);
  assert.equal(req.transactionRequest.amount, "12.34");
  for (const store of ["recurring", "unscheduled"] as const) {
    await value(capture.sale({ ...charge(store), store }, opts));
    assert.deepEqual(JSON.parse(wire).createTransactionRequest.transactionRequest.processingOptions, { isFirstSubsequentAuth: true });
  }
  for (const secret of ["test-key", "opaque-secret"]) {
    const echo = authorizeNetClient({ ...config, fetch: async () => Response.json({ messages: { resultCode: "Ok" },
      transactionResponse: { responseCode: "1", transId: "12", networkTransId: secret } }) });
    assert.deepEqual(await failure(echo.sale(charge("secret"), opts)), { kind: "provider", code: "malformed", unknown: true });
  }
});

test("Authorize.Net finance date windows, transaction pages, exact totals and atomic failures", async () => {
  const { fake, client } = setup();
  const sale = await value(client.sale(charge("one"), opts));
  await value(client.sale(charge("two"), opts));
  const payoutId = fake.settle();
  await value(client.refund({ refId: "r", refTransId: sale.transId, amount: money(52n), last4: "4242" }, opts));
  fake.settle();
  const finance = authorizeNetFinance(client);
  const cursor = { cursor: null, since };
  assert.equal(await value(finance.getBalance(opts)), null);
  const old = new Date(Date.now() - 31 * 86400000).toISOString();
  const first = await value(finance.listPayouts({ ...cursor, since: old }, opts));
  assert.ok(first.next);
  const batches = await value(finance.listPayouts({ since: old, cursor: first.next }, opts));
  assert.deepEqual(batches.rows.map(b => b.amount.minor), [2468n, -52n]);
  const page = await value(finance.listBalanceTransactions({ ...cursor, payoutId }, opts));
  assert.equal(page.next, "2");
  const next = await value(finance.listBalanceTransactions({ ...cursor, payoutId, cursor: page.next }, opts));
  assert.notEqual(next.rows[0].id, page.rows[0].id);
  assert.equal(next.next, null);
  const movements = await value(finance.listBalanceTransactions(cursor, opts));
  assert.deepEqual(movements.rows.map(t => t.gross.minor), [1234n, 1234n, -52n]);
  for (const field of ["settleAmount", "refundAmount"]) {
    const bad = authorizeNetFinance(authorizeNetClient({ ...config, fetch: async (url, init) => {
      const body = await (await fake.fetch(url, init)).text();
      return new Response(body.replace('"' + field + '":"0.52"', '"' + field + '":0.520'));
    }}));
    assert.equal((await failure(field === "settleAmount" ? bad.listBalanceTransactions(cursor, opts) : bad.listPayouts(cursor, opts) as Result<unknown>)).code, "malformed");
  }
});

test("Authorize.Net requires a hex-decoded 64-byte key and preserves signed numeric precision", () => {
  const signatureKey = "1aBc".repeat(32);
  const fake = new FakeAuthorizeNet({ signatureKey });
  const body = Buffer.from(' {"notificationId":"note","eventType":"net.authorize.payment.authcapture.created",' +
    '"payload":{"id":"42","authAmount":9007199254740993.17,"email":"buyer@example.org","opaqueData":{"dataValue":"secret"}}}\n');
  const expected = webhookHmac("sha512", Buffer.from(signatureKey, "hex")).update(body).digest("hex");
  const header = fake.signWebhook(body);
  assert.equal(header.toLowerCase(), "sha512=" + expected);
  const verify = (signature: string | null, key = signatureKey) => verifyAuthorizeNetWebhook(body, signature, key, "USD");
  const good = verify(header);
  assert.deepEqual(good, { ok: true, events: [{ eventId: "note", kind: "payment", state: "paid", providerPaymentId: "42",
    amount: { minor: 900719925474099317n, currency: "USD" }, requiresReread: true }] });
  assert.deepEqual(verify("sha512=" + expected.toUpperCase()), good);
  assert.deepEqual(verify("sha512=" + expected), good);
  const wrongEncoding = webhookHmac("sha512", signatureKey).update(body).digest("hex");
  for (const bad of [null, "", "sha512=" + wrongEncoding, "SHA512=" + expected, header + ", " + header, header.slice(0, -1)]) {
    assert.deepEqual(verify(bad), { ok: false, status: 401 });
  }
  for (const key of ["ff".repeat(64), signatureKey + "00", signatureKey.slice(1), "z".repeat(128)]) assert.equal(verify(header, key).ok, false);
  assert.equal(verifyAuthorizeNetWebhook(body.toString().trim(), header, signatureKey, "USD").ok, false);
});

test("Authorize.Net handles fraud decisions without assuming a capture on approval", () => {
  const signatureKey = "ab".repeat(64);
  const fake = new FakeAuthorizeNet({ signatureKey });
  const now = Date.parse("2026-01-01T00:00:00Z");
  const event = (type: string, skew = 0, authAmount = "3.25", responseCode = 1) => {
    const raw = JSON.stringify({ notificationId: "note", eventType: "net.authorize.payment." + type,
      eventDate: new Date(now + skew).toISOString(), payload: { id: "123", authAmount, responseCode } });
    return verifyAuthorizeNetWebhook(raw, fake.signWebhook(raw), signatureKey, "USD", now);
  };
  for (const [type, expected] of [
    ["authorization.created", "authorized"], ["priorAuthCapture.created", "paid"], ["capture.created", "paid"],
    ["void.created", "voided"], ["refund.created", "refund"], ["fraud.approved", "processing"],
    ["fraud.declined", "declined"], ["fraud.held", "processing"], ["unrecognized", "ignored"],
  ]) {
    const result = event(type);
    assert.ok(result.ok);
    const fact = result.events[0];
    assert.equal(fact.kind === "payment" ? fact.state : fact.kind, expected);
    assert.equal(fact.requiresReread, type === "fraud.approved");
    if (fact.kind === "payment" && type.startsWith("fraud.")) assert.equal(fact.review, type.slice(6));
  }
  const held = event("authcapture.created", 0, "3.25", 4);
  assert.ok(held.ok && held.events[0].kind === "payment" && held.events[0].state === "processing");
  const stale = event("refund.created", -8 * 86_400_000);
  assert.ok(stale.ok && stale.events[0].requiresReread);
  assert.deepEqual(event("capture.created", 300_001), { ok: false, status: 400 });
  assert.deepEqual(event("refund.created", 0, "3.250"), { ok: false, status: 400 });
});

test("Authorize.Net verifies invoice, type and exact amount from details when list entries omit invoices", async () => {
  const calls: string[] = [];
  const transport: typeof fetch = async (url, init) => {
    assert.equal(url, "https://apitest.authorize.net/xml/v1/request.api");
    const body = JSON.parse(String(init?.body));
    const name = Object.keys(body)[0];
    calls.push(name);
    const params = body[name];
    const response = (fields: object) => new Response("\uFEFF" + JSON.stringify({ messages: { resultCode: "Ok" }, ...fields }));
    if (name === "getUnsettledTransactionListRequest") {
      return response({ totalNumInResultSet: 4, transactions: ["1", "2", "3", "4"].map(transId => ({
        transId, submitTimeUTC: since, transactionStatus: "capturedPendingSettlement", settleAmount: "5.00",
      })) });
    }
    if (name === "getSettledBatchListRequest") return response({ batchList: [] });
    if (name !== "getTransactionDetailsRequest") throw new Error("Unexpected request");
    const { transId } = params;
    return response({ transaction: { transId, order: { invoiceNumber: transId === "1" ? "another" : "target" },
      authAmount: transId === "2" ? "5.01" : "5.00", transactionStatus: "capturedPendingSettlement",
      transactionType: transId === "3" ? "authOnlyTransaction" : "authCaptureTransaction" } });
  };
  const client = authorizeNetClient({ environment: "sandbox", currency: "USD", apiLoginId: "offline",
    transactionKey: "offline-key", fetch: transport });
  const result = await client.reconcileByInvoiceNumber({ invoiceNumber: "target", amount: { currency: "USD", minor: 500n },
    transactionType: "authCaptureTransaction", since }, { timeoutMs: 500, retries: 0 });
  assert.ok(result.ok);
  assert.equal(result.value.transId, "4");
  assert.deepEqual(calls, ["getUnsettledTransactionListRequest", ...Array(4).fill("getTransactionDetailsRequest"), "getSettledBatchListRequest"]);
});

test("Authorize.Net fake rejects reordered and oversized requests, even when sent without the client", async () => {
  const fake = new FakeAuthorizeNet();
  const merchantAuthentication = { name: config.apiLoginId, transactionKey: config.transactionKey };
  const transactionRequest = {
    transactionType: "authCaptureTransaction", amount: "2.00",
    payment: { opaqueData: { dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: "offline" } },
    order: { invoiceNumber: "invoice" },
    transactionSettings: { setting: [{ settingName: "duplicateWindow", settingValue: "120" }] },
  };
  const valid = { merchantAuthentication, refId: "ref", transactionRequest };
  async function send(createTransactionRequest: object) {
    const response = await fake.fetch("https://apitest.authorize.net/xml/v1/request.api", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ createTransactionRequest }),
    });
    return (await response.json()).messages.resultCode;
  }
  assert.equal(await send({ refId: "ref", merchantAuthentication, transactionRequest }), "Error");
  assert.equal(await send({ ...valid, transactionRequest: { amount: "2.00", ...Object.fromEntries(Object.entries(transactionRequest)) } }), "Error");
  assert.equal(await send({ ...valid, refId: "x".repeat(21) }), "Error");
  assert.equal(await send({ ...valid, transactionRequest: { ...transactionRequest, order: { invoiceNumber: "x".repeat(21) } } }), "Error");
  for (const processingOptions of [{ isStoredCredentials: true }, { isFirstRecurringPayment: true }, { isFirstSubsequentAuth: false }]) {
    assert.equal(await send({ ...valid, transactionRequest: { ...transactionRequest, processingOptions } }), "Error");
  }
  assert.equal(await send(valid), "Ok");
});

test("Authorize.Net held auth still needs capture after approval and can be voided while held", async () => {
  const { fake, client } = setup();
  for (const approve of [true, false]) {
    fake.holdNext = true;
    const held = await value(client.auth(charge("auth" + approve), opts));
    assert.equal(held.state, "processing");
    const ref = { refId: "resolution", refTransId: held.transId };
    await failure(client.capture({ ...ref, amount: money(500n) }, opts));
    if (approve) {
      fake.review(held.transId, true);
      assert.equal((await value(client.getTransactionDetails(held.transId, opts))).state, "authorized");
      assert.equal((await value(client.capture({ ...ref, amount: money(500n) }, opts))).state, "paid");
    } else {
      assert.equal((await value(client.void(ref, opts))).state, "voided");
      assert.throws(() => fake.review(held.transId, true));
    }
  }
});

test("Authorize.Net reconciles a settled invoice across 62 days with no unsettled records", async () => {
  const fake = new FakeAuthorizeNet();
  const client = authorizeNetClient({ ...config, fetch: async (url, init) => {
    const response = await fake.fetch(url, init);
    if (fake.calls.at(-1) === "getUnsettledTransactionListRequest") {
      assert.deepEqual(await response.clone().json(), { messages: { resultCode: "Ok", message: [{ code: "I00004", text: "No records found" }] } });
    }
    return response;
  } });
  const sale = await value(client.sale(charge("settled"), opts));
  fake.settle();
  const lookup = { invoiceNumber: "settled", amount: money(1234n), transactionType: "authCaptureTransaction",
    since: new Date(Date.now() - 62 * 86400000).toISOString() };
  assert.equal((await value(client.reconcileByInvoiceNumber(lookup, opts))).transId, sale.transId);
  assert.equal(fake.calls.filter(name => name === "getSettledBatchListRequest").length, 3);
  const tooOld = { ...lookup, since: new Date(Date.now() - 91 * 86400000).toISOString() };
  assert.equal((await failure(client.reconcileByInvoiceNumber(tooOld, opts))).kind, "retryable");
});

test("Authorize.Net finance advances past empty windows and skips unsuccessful settlements", async () => {
  const { fake, client } = setup();
  const finance = authorizeNetFinance(client, () => new Date("2026-02-10"));
  const start = { since: "2026-01-01", cursor: null };
  fake.now = () => new Date("2026-02-02");
  fake.settle("settlementError");
  await value(client.sale(charge("settled"), opts));
  const batch = fake.settle();
  fake.settle("pendingSettlement");
  const next = { ...start, cursor: "2026-01-31T00:00:00.000Z" };
  const empty = { rows: [], next: next.cursor };
  assert.deepEqual(await value(finance.listPayouts(start, opts)), empty);
  assert.deepEqual(await value(finance.listBalanceTransactions(start, opts)), empty);
  const payouts = await value(finance.listPayouts(next, opts));
  const movements = await value(finance.listBalanceTransactions(next, opts));
  assert.deepEqual(payouts.rows.map(row => row.id), [batch]);
  assert.deepEqual(movements.rows.map(row => row.payoutId), [batch]);
  assert.equal(payouts.next, null);
  assert.equal(movements.next, null);
  assert.equal(fake.calls.filter(name => name === "getTransactionListRequest").length, 1);
});

test("Authorize.Net rejects defined non-array lists on successful responses", async () => {
  for (const bad of [null, {}, "bad"]) {
    const client = authorizeNetClient({ ...config, fetch: async () => Response.json({
      messages: { resultCode: "Ok" }, batchList: bad, transactions: bad,
    }) });
    assert.equal((await failure(client.settledBatches(since, since, opts))).code, "malformed");
    assert.equal((await failure(client.transactions(null, 1, opts))).code, "malformed");
  }
});

test("Authorize.Net accepts seven fractional event digits and normalizes webhook currency", () => {
  const fake = new FakeAuthorizeNet();
  const raw = JSON.stringify({ notificationId: "note", eventType: "net.authorize.payment.authcapture.created",
    eventDate: "2026-12-19T14:22:02.0080095Z", payload: { id: "42", authAmount: "1.23", currencyCode: "usd" } });
  const result = verifyAuthorizeNetWebhook(raw, fake.signWebhook(raw), "ab".repeat(64), "USD", Date.parse("2026-12-19T14:22:03Z"));
  assert.deepEqual(result, { ok: true, events: [{ eventId: "note", kind: "payment", state: "paid", providerPaymentId: "42",
    amount: money(123n), requiresReread: false }] });
});
