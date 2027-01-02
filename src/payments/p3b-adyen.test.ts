// P3B (ADR docs/multi-provider-payments-adr.md §8 P3B) against PostgreSQL 18 with forced RLS and the in-process FakeAdyen: atomic HMAC batches,
// delayed capture with CAPTURE_FAILED, partial refund and chargeback reversal, ContAuth network-token renewal through the P2C scheduler,
// multi-currency settlement report replay, and the browser adapter, its policy, the grant and the live endpoint guard.
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { and, eq, sql } from "drizzle-orm";
import { adyenReturnUrl } from "../checkout/adyen.ts";
import { ASSETS, providerAdapterUrl } from "../checkout/asset-names.ts";
import { checkoutCsp, CheckoutCspError } from "../checkout/checkout-page.ts";
import { releaseCheckout } from "../checkout/release.ts";
import { FakeStripe, fakeDeps, newCart, seedShop, testApp } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import * as cm from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { createShopApp } from "../server.ts";
import { adyenConfig, paymentGatewayRegistry, type AdyenShopConfig } from "../shop/payments.ts";
import { expandSettings } from "../shop/settings.ts";
import { dispatchMitClaim, claimMitCycle, mitChallengeToken, completeMitChallengeRecovery, runDueMitCycles } from "../subscriptions/mit-scheduler.ts";
import { fixture } from "../subscriptions/p2c-support.ts";
import { ADYEN_TEST_ENDPOINT, AdyenConfigError, adyenCheckoutEndpoint, adyenCheckoutPurchase, adyenGateway, adyenReference, adyenSessionStatusRef, adyenShopperReference } from "./adyen-adapter.ts";
import { adyenFinance, ingestAdyenSettlementReport, SettlementReportError } from "./adyen-finance.ts";
import { adyenItemSignature, adyenHmacKey, adyenReceiptId, adyenVerifier, normalizeAdyenEvent, type AdyenNotificationItem, type AdyenStoredEvent } from "./adyen-webhooks.ts";
import { withExperimentalEnv } from "./experimental.ts";
import { FakeAdyen, type SettlementLine } from "./fake-adyen.ts";
import { adyenPrimaryShop, useSharedAdyenDb, world } from "./adyen-test-support.ts";
import type { Route } from "./port.ts";

let releaseSharedAdyenDb: (() => Promise<void>) | undefined;
before(() => { releaseSharedAdyenDb = useSharedAdyenDb("p3b_shared"); });
after(async () => { await releaseSharedAdyenDb?.(); });

const CALL = { timeoutMs: 5_000, retries: 0 as const };

type World = Awaited<ReturnType<typeof world>>;

/** An open Adyen checkout on the route: its cart (token and key), and the checkout row a session or payment is found by. */
async function adyenCheckout(w: World, opts: { totalMinor?: bigint; currency?: string; providerSessionId?: string | null; providerPaymentId?: string | null } = {}) {
  const cartId = randomUUID(), id = randomUUID(), token = randomUUID().replaceAll("-", ""), key = randomUUID(), handle = randomBytes(32).toString("hex");
  const currency = opts.currency ?? "EUR";
  await w.admin.db.insert(cm.carts).values({ orgId: w.orgId, id: cartId, token, keySha256: createHash("sha256").update(key).digest("hex"), currency });
  const totalMinor = opts.totalMinor ?? 10_000n;
  const [row] = await w.admin.db.insert(cm.checkouts).values({
    orgId: w.orgId, id, cartId, cartVersion: 1, currency, subtotalMinor: totalMinor, totalMinor, lines: [], expiresAt: new Date(Date.now() + 3_600_000),
    paymentProvider: "adyen", providerAccountId: w.route.accountId, merchantAccountId: w.route.merchantAccountId,
    providerSessionId: opts.providerSessionId ?? null, providerPaymentId: opts.providerPaymentId ?? null, checkoutHandle: handle,
  }).returning();
  return { row, token, key, handle };
}

/** A paid-for authorisation: session, shopper completion, signed AUTHORISATION delivered, PSP reference saved on the checkout. */
async function authorised(w: World, totalMinor = 10_000n) {
  const { row } = await adyenCheckout(w, { totalMinor });
  const session = await w.gateway.createSession({ ...adyenCheckoutPurchase({ ...row, totalMinor }, "http://localhost/return"), capture: "manual" }, CALL);
  assert.ok(session.ok);
  await w.admin.db.update(cm.checkouts).set({ providerSessionId: session.value.id }).where(eq(cm.checkouts.id, row.id));
  const completed = w.fake.completeSession(session.value.id);
  const res = await w.deliver(w.fake.batch([completed.item]));
  assert.equal(res.status, 200);
  await w.admin.db.update(cm.checkouts).set({ providerPaymentId: completed.pspReference }).where(eq(cm.checkouts.id, row.id));
  return { checkout: row, session: session.value, psp: completed.pspReference, item: completed.item };
}

const stored = async (w: World, eventId: string) => {
  const [row] = await w.admin.db.select().from(cm.providerEvents).where(and(eq(cm.providerEvents.orgId, w.orgId), eq(cm.providerEvents.eventId, eventId)));
  return row;
};
const receiptOf = (item: Record<string, unknown>) => adyenReceiptId(item as unknown as AdyenNotificationItem);
const normalized = async (w: World, item: Record<string, unknown>) => {
  const row = await stored(w, receiptOf(item));
  assert.ok(row, "the item was stored");
  return normalizeAdyenEvent(w.route, row.eventId, row.payload as AdyenStoredEvent);
};

describe("1. atomic batch webhook security", () => {
  test("one bad middle signature in a 3-item batch rejects the whole batch: 401, zero rows, never [accepted]", async (t) => {
    const w = await world(t);
    const items = ["A1", "A2", "A3"].map((psp, i) => w.fake.notification({ eventCode: "AUTHORISATION", pspReference: `PSP0000000000${psp}`, merchantReference: `ref-${i}`, amount: { value: 1000 + i, currency: "EUR" } }));
    (items[1].amount as { value: number }).value = 999_999; // signed over 1001: tampered after signing
    const res = await w.deliver(w.fake.batch(items));
    assert.equal(res.status, 401);
    assert.notEqual(await res.text(), "[accepted]");
    assert.equal((await w.events()).length, 0);

    const forged = w.fake.notification({ eventCode: "AUTHORISATION", pspReference: "PSP0000000000B2", merchantAccountCode: "SomeoneElse", amount: { value: 1, currency: "EUR" } });
    const foreign = await w.deliver(w.fake.batch([items[0], forged, items[2]]));
    assert.equal(foreign.status, 401, "a correctly signed item of another merchant account poisons the batch");
    const wrongMode = await w.deliver(w.fake.batch([items[0]], true));
    assert.equal(wrongMode.status, 401, "a live batch on a test route");
    const unsigned = structuredClone(items[0]);
    delete (unsigned.additionalData as Record<string, string>).hmacSignature;
    assert.equal((await w.deliver(w.fake.batch([unsigned]))).status, 401);
    assert.equal((await w.events()).length, 0);
  });

  test("malformed, empty, header-signed and oversized batches are refused before any write", async (t) => {
    const w = await world(t);
    const ok = w.fake.notification({ eventCode: "AUTHORISATION", pspReference: "PSP0000000000C1", amount: { value: 5, currency: "EUR" } });
    for (const body of ["{not json", JSON.stringify({ live: "false" }), JSON.stringify({ live: "false", notificationItems: [] }),
      JSON.stringify({ live: "false", notificationItems: {} }), JSON.stringify({ notificationItems: [{ NotificationRequestItem: ok }] }),
      JSON.stringify({ live: "false", notificationItems: [{ NotificationRequestItem: ok }, { type: "balancePlatform.transfer" }] })]) {
      const res = await w.deliver(body);
      assert.equal(res.status, 400, body.slice(0, 60));
      assert.notEqual(await res.text(), "[accepted]");
    }
    assert.equal((await w.deliver(w.fake.batch([ok]), { hmacsignature: "x" })).status, 400, "header-signed feeds use another endpoint");
    assert.equal((await w.deliver("x".repeat(1024 * 1024 + 1))).status, 413);
    assert.equal((await w.events()).length, 0);
    assert.equal((await w.app.request(`/webhooks/payments/paypal/${w.orgId}`, { method: "POST", body: "{}" })).status, 404);
  });

  test("a valid batch is stored whole in one transaction and answers exactly 200 text/plain [accepted]; replays and in-batch duplicates dedupe", async (t) => {
    const w = await world(t);
    const items = ["D1", "D2", "D3"].map((psp) => w.fake.notification({ eventCode: "AUTHORISATION", pspReference: `PSP0000000000${psp}`, amount: { value: 2500, currency: "EUR" } }));
    const res = await w.deliver(w.fake.batch([...items, items[0]]));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(await res.text(), "[accepted]");
    const rows = await w.events();
    assert.equal(rows.length, 3);
    assert.deepEqual(new Set(rows.map((r) => r.eventId)), new Set(items.map(receiptOf)));
    assert.ok(rows.every((r) => /^[0-9a-f]{64}$/.test(r.eventId) && r.processedAt === null && r.providerAccountId === w.route.accountId));
    const again = await w.deliver(w.fake.batch(items));
    assert.equal(await again.text(), "[accepted]");
    // The same signed tuple with another (unsigned) eventDate is the same receipt.
    const redated = w.fake.notification({ eventCode: "AUTHORISATION", pspReference: "PSP0000000000D1", amount: { value: 2500, currency: "EUR" }, eventDate: "2026-12-01T00:00:00Z" });
    assert.equal(receiptOf(redated), receiptOf(items[0]));
    assert.equal(await (await w.deliver(w.fake.batch([redated]))).text(), "[accepted]");
    assert.equal((await w.events()).length, 3);
    // Another org sees none of them under forced RLS.
    await withOrg(randomUUID(), async () => assert.equal((await w.db.select().from(cm.providerEvents)).length, 0));
  });

  test("an implausible eventDate (over 5 minutes ahead, over 7 days old) is flagged for reread and never changes the receipt identity", async (t) => {
    const w = await world(t);
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    const [future, stale, fresh] = [at(10 * 60_000), at(-8 * 86_400_000), at(-60_000)].map((eventDate, i) =>
      w.fake.notification({ eventCode: "AUTHORISATION", pspReference: `PSP0000000000E${i}`, amount: { value: 100, currency: "EUR" }, eventDate }));
    assert.equal(await (await w.deliver(w.fake.batch([future, stale, fresh]))).text(), "[accepted]");
    const flags = await Promise.all([future, stale, fresh].map(async (item) => (await stored(w, receiptOf(item))).payload as AdyenStoredEvent));
    assert.deepEqual(flags.map((f) => f.requiresReread), [true, true, false]);
    assert.equal((await normalized(w, future)).requiresReread, true);
  });

  // Adyen's published known answer (adyen-node-api-library HmacValidator tests and docs.adyen.com "Verify HMAC signatures").
  const OFFICIAL_KEY = "44782DEF547AAA06C910C43932B1EB0C71FC68D9D0C057550C48EC2ACF6BA056";
  const OFFICIAL_ITEM = { pspReference: "7914073381342284", originalReference: "", merchantAccountCode: "TestMerchant", merchantReference: "TestPayment-1407325143704",
    amount: { value: 1130, currency: "EUR" }, eventCode: "AUTHORISATION", success: "true" } as const;
  const verifyOne = (merchant: string, item: Record<string, unknown>, signature: string) => adyenVerifier(OFFICIAL_KEY, merchant, false).verify(
    Buffer.from(JSON.stringify({ live: "false", notificationItems: [{ NotificationRequestItem: { ...item, additionalData: { hmacSignature: signature } } }] })), new Headers());

  test("the verifier's HMAC is Adyen's HmacValidator: the official known-answer vector, unescaped colon join, strict hex key", async () => {
    const key = adyenHmacKey(OFFICIAL_KEY);
    assert.equal(adyenItemSignature(key, OFFICIAL_ITEM), "coqCmt/IZ4E3CzPvMY8zTjQVL5hYJUiBRg8UU+iCWo0=");
    assert.equal(new FakeAdyen({ hmacKeyHex: OFFICIAL_KEY }).sign(OFFICIAL_ITEM), "coqCmt/IZ4E3CzPvMY8zTjQVL5hYJUiBRg8UU+iCWo0=", "the fake's signer gives the official answer");
    assert.equal((await verifyOne("TestMerchant", OFFICIAL_ITEM, "coqCmt/IZ4E3CzPvMY8zTjQVL5hYJUiBRg8UU+iCWo0=")).ok, true);
    assert.deepEqual(await verifyOne("TestMerchant", OFFICIAL_ITEM, "coqCmt/IZ4E3CzPvMY8zTjQVL5hYJUiBRg8UU+iCWo1="), { ok: false, status: 401 });
    assert.deepEqual(await verifyOne("TestMerchant", OFFICIAL_ITEM, "coqCmt/IZ4E3CzPvMY8zTjQVL5hYJUiBRg8UU+iCWo0"), { ok: false, status: 401 }, "a shorter string never matches");
    for (const bad of ["", "abc", "zz", "0g", "A", "ABC", " 44", "44 ", "0x44"]) assert.throws(() => adyenHmacKey(bad), TypeError, JSON.stringify(bad));
    assert.throws(() => adyenVerifier("ABC", "TestMerchant", false), TypeError, "an odd-length key is refused, never truncated");
  });

  test("a second known answer with a colon in merchantReference: the unescaped signature verifies, an escaped one is refused", async () => {
    const item = { ...OFFICIAL_ITEM, merchantReference: "order:123" };
    const raw = (payload: string) => createHmac("sha256", Buffer.from(OFFICIAL_KEY, "hex")).update(payload, "utf8").digest("base64");
    const unescaped = raw(["7914073381342284", "", "TestMerchant", "order:123", "1130", "EUR", "AUTHORISATION", "true"].join(":"));
    const escaped = raw(["7914073381342284", "", "TestMerchant", "order\\:123", "1130", "EUR", "AUTHORISATION", "true"].join(":"));
    assert.notEqual(unescaped, escaped);
    assert.equal(adyenItemSignature(adyenHmacKey(OFFICIAL_KEY), item), unescaped);
    assert.equal((await verifyOne("TestMerchant", item, unescaped)).ok, true);
    assert.deepEqual(await verifyOne("TestMerchant", item, escaped), { ok: false, status: 401 });
  });
});

describe("2. delayed capture, CAPTURE_FAILED, partial refund and chargeback reversal", () => {
  test("AUTHORISATION is authorized (never paid without capture evidence); a manual capture is durable, keyed and bounded; CAPTURE settles", async (t) => {
    const w = await world(t);
    const { psp, item, session } = await authorised(w);
    const auth = await normalized(w, item);
    assert.equal(auth.kind, "payment");
    assert.equal(auth.kind === "payment" && auth.payment.state, "authorized");
    assert.equal(auth.kind === "payment" && auth.payment.sessionId, session.id);
    const evidenced = normalizeAdyenEvent(w.route, "x", (await stored(w, receiptOf(item))).payload as AdyenStoredEvent, { autoCaptured: true });
    assert.equal(evidenced.kind === "payment" && evidenced.payment.state, "paid", "paid only with authoritative auto-capture evidence");

    const before = w.fake.requests.length;
    const over = await w.gateway.capture({ key: "cap-over", paymentId: psp, amount: { minor: 10_001n, currency: "EUR" } }, CALL);
    assert.deepEqual(over, { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
    assert.equal(w.fake.requests.length, before, "overcapture is refused before any I/O");

    const capture = await w.gateway.capture({ key: "cap-1", paymentId: psp, amount: { minor: 10_000n, currency: "EUR" } }, CALL);
    assert.ok(capture.ok);
    assert.equal(capture.value.state, "processing");
    const sent = w.fake.requests.at(-1)!;
    assert.equal(sent.path, `/payments/${psp}/captures`);
    assert.equal(sent.idempotencyKey, "cap-1");
    assert.ok(sent.apiKey);
    assert.deepEqual(sent.body, { merchantAccount: w.fake.merchantAccount, amount: { value: 10_000, currency: "EUR" }, reference: "cap-1" });
    const [op] = (await w.operations()).filter((o) => o.operationKey === "cap-1");
    assert.equal(op.state, "confirmed");
    assert.equal(op.remoteId, capture.value.chargeId);
    const conflict = await w.gateway.capture({ key: "cap-1", paymentId: psp, amount: { minor: 9_000n, currency: "EUR" } }, CALL);
    assert.deepEqual(conflict, { ok: false, error: { kind: "provider", code: "conflict", unknown: false } }, "same key, other facts");

    const failed = w.fake.notification({ eventCode: "CAPTURE_FAILED", pspReference: capture.value.chargeId!, originalReference: psp, amount: { value: 10_000, currency: "EUR" } });
    const declined = w.fake.notification({ eventCode: "CAPTURE", pspReference: "M000000000000099", originalReference: psp, amount: { value: 10_000, currency: "EUR" }, success: false });
    const settled = w.fake.notification({ eventCode: "CAPTURE", pspReference: capture.value.chargeId!, originalReference: psp, amount: { value: 10_000, currency: "EUR" } });
    assert.equal(await (await w.deliver(w.fake.batch([failed, declined, settled]))).text(), "[accepted]");
    for (const hold of [failed, declined]) {
      const e = await normalized(w, hold);
      assert.ok(e.kind === "payment" && e.payment.state === "authorized" && e.review === "capture_failed", "a failed capture is held for review, never paid");
      assert.equal(e.providerPaymentId, psp);
    }
    const paid = await normalized(w, settled);
    assert.ok(paid.kind === "payment" && paid.payment.state === "paid" && paid.payment.paymentId === psp && paid.payment.chargeId === capture.value.chargeId);
  });

  test("a partial refund is pending until REFUND succeeds; REFUND_FAILED fails; chargeback opens, books and reverses for reconciliation", async (t) => {
    const w = await world(t);
    const { psp } = await authorised(w);
    const refund = await w.gateway.refund({ key: "refund-1", paymentId: psp, amount: { minor: 2_500n, currency: "EUR" } }, CALL);
    assert.ok(refund.ok);
    assert.deepEqual({ ...refund.value, id: "" }, { id: "", paymentId: psp, amount: { minor: 2_500n, currency: "EUR" }, status: "pending" });
    assert.equal(w.fake.requests.at(-1)!.idempotencyKey, "refund-1");
    const tooMuch = await w.gateway.refund({ key: "refund-2", paymentId: psp, amount: { minor: 10_001n, currency: "EUR" } }, CALL);
    assert.equal(!tooMuch.ok && tooMuch.error.code, "invalid");

    const amount = { value: 2_500, currency: "EUR" };
    const ok = w.fake.notification({ eventCode: "REFUND", pspReference: refund.value.id, originalReference: psp, amount });
    const bad = w.fake.notification({ eventCode: "REFUND_FAILED", pspReference: "M000000000000098", originalReference: psp, amount });
    const notice = w.fake.notification({ eventCode: "NOTIFICATION_OF_CHARGEBACK", pspReference: "CB00000000000001", originalReference: psp, amount: { value: 10_000, currency: "EUR" } });
    const booked = w.fake.notification({ eventCode: "CHARGEBACK", pspReference: "CB00000000000001", originalReference: psp, amount: { value: 10_000, currency: "EUR" } });
    const reversed = w.fake.notification({ eventCode: "CHARGEBACK_REVERSED", pspReference: "CB00000000000001", originalReference: psp, amount: { value: 10_000, currency: "EUR" } });
    assert.equal(await (await w.deliver(w.fake.batch([ok, bad, notice, booked, reversed]))).text(), "[accepted]");
    const r1 = await normalized(w, ok), r2 = await normalized(w, bad);
    assert.ok(r1.kind === "refund" && r1.refund.status === "succeeded" && r1.refund.paymentId === psp && r1.refund.amount.minor === 2_500n);
    assert.ok(r2.kind === "refund" && r2.refund.status === "failed");
    const states = await Promise.all([notice, booked, reversed].map((i) => normalized(w, i)));
    assert.deepEqual(states.map((e) => e.kind === "dispute" && e.state), ["open", "lost", "won"]);
    assert.equal(states[2].review, "chargeback_reversed", "a reversal after a booked loss opens reconciliation; it never overwrites the fact");
    assert.equal(states[1].review, undefined);
    assert.equal(new Set((await w.events()).map((e) => e.eventId)).size, 6, "three dispute stages are three receipts");
  });

  test("void cancels an uncaptured authorisation; CANCELLATION confirms it", async (t) => {
    const w = await world(t);
    const { psp } = await authorised(w, 4_200n);
    const voided = await w.gateway.void({ key: "void-1", paymentId: psp }, CALL);
    assert.ok(voided.ok);
    assert.equal(voided.value.amount.minor, 4_200n);
    assert.equal(w.fake.requests.at(-1)!.path, `/payments/${psp}/cancels`);
    const cancellation = w.fake.notification({ eventCode: "CANCELLATION", pspReference: "M000000000000097", originalReference: psp, amount: { value: 4_200, currency: "EUR" } });
    await w.deliver(w.fake.batch([cancellation]));
    const e = await normalized(w, cancellation);
    assert.ok(e.kind === "payment" && e.payment.state === "voided");
  });

  test("a write whose answer is lost is unknown, blocks replacement, and resends only the identical request inside the idempotency window", async (t) => {
    const w = await world(t);
    const { psp } = await authorised(w);
    w.fake.faults.push({ path: /captures$/, fault: { hangMs: 400 } });
    const lost = await w.gateway.capture({ key: "cap-lost", paymentId: psp, amount: { minor: 10_000n, currency: "EUR" } }, { timeoutMs: 100, retries: 0 });
    assert.deepEqual(lost, { ok: false, error: { kind: "retryable", code: "timeout", outcome: "unknown" } });
    assert.equal((await w.operations()).find((o) => o.operationKey === "cap-lost")?.state, "unknown");
    const replaced = await w.gateway.capture({ key: "cap-lost", paymentId: psp, amount: { minor: 5_000n, currency: "EUR" } }, CALL);
    assert.equal(!replaced.ok && replaced.error.code, "conflict", "an unknown write is never replaced by other facts");
    const resent = await w.gateway.capture({ key: "cap-lost", paymentId: psp, amount: { minor: 10_000n, currency: "EUR" } }, CALL);
    assert.ok(resent.ok, "Adyen's idempotency answers the identical resend with the first result");
    assert.equal(w.fake.payments.get(psp)!.captures.length, 1, "one capture at Adyen");
    const op = (await w.operations()).find((o) => o.operationKey === "cap-lost")!;
    assert.equal(op.state, "confirmed");
    assert.equal(op.attemptFence, 2);
    for (const [fault, code] of [[{ status: 500 }, "unavailable"], [{ malformed: true as const }, "malformed"], [{ status: 422 }, "invalid"]] as const) {
      w.fake.faults.push({ path: /refunds$/, fault });
      const r = await w.gateway.refund({ key: `refund-${code}`, paymentId: psp, amount: { minor: 100n, currency: "EUR" } }, CALL);
      assert.equal(!r.ok && r.error.code, code);
      assert.equal((await w.operations()).find((o) => o.operationKey === `refund-${code}`)?.state, code === "invalid" ? "refused" : "unknown");
    }
  });

  test("bad call options and foreign or unbound routes are refused before any request; logs carry no secret, session data or PII", async (t) => {
    const w = await world(t);
    const lines: string[] = [];
    t.after(setLogSink((line) => { lines.push(line); }));
    const { psp, session } = await authorised(w);
    const before = w.fake.requests.length;
    for (const o of [{ timeoutMs: 0, retries: 0 }, { timeoutMs: 1.5, retries: 0 }, { timeoutMs: 1000, retries: 1 }] as const) {
      const r = await w.gateway.refund({ key: "r", paymentId: psp, amount: { minor: 1n, currency: "EUR" } }, o as never);
      assert.equal(!r.ok && r.error.code, "invalid");
    }
    // A gateway whose route names this org's merchant child under another org: forced RLS hides the binding, nothing is sent.
    const stranger = adyenGateway(w.db, { ...w.route, orgId: randomUUID() }, { apiKey: w.fake.apiKey, merchantAccount: w.fake.merchantAccount, environment: "test" }, { testEndpoint: w.fake.endpoint });
    const refused = await stranger.createSession(adyenCheckoutPurchase({ id: randomUUID(), version: 1, currency: "EUR", totalMinor: 100n, giftCardMinor: 0n, taxQuoteSnapshotId: null }, "http://localhost/r"), CALL);
    assert.deepEqual(refused, { ok: false, error: { kind: "provider", code: "configuration", unknown: false } });
    const wrongAccount = adyenGateway(w.db, w.route, { apiKey: w.fake.apiKey, merchantAccount: "OtherAccount", environment: "test" }, { testEndpoint: w.fake.endpoint });
    assert.equal((await wrongAccount.void({ key: "v", paymentId: psp }, CALL)).ok, false);
    assert.equal(w.fake.requests.length, before);
    const output = lines.join("\n");
    const calls = lines.map((l) => JSON.parse(l)).filter((l) => l.event === "payments.adyen.call");
    assert.ok(calls.length >= 2);
    for (const c of calls) assert.deepEqual(Object.keys(c).filter((k) => !["time", "level", "event", "requestId", "orgId"].includes(k)).sort(), ["code", "correlationId", "latencyMs", "operation", "provider"]);
    for (const secret of [w.fake.apiKey, w.fake.hmacKeyHex, session.clientRef, "1111", "03/2030"]) assert.ok(!output.includes(secret), secret);
  });

  test("every reference Commerce sends Adyen is free of ':' and '\\', whatever the operation key; a safe key is sent as it is", async (t) => {
    const w = await world(t);
    const purchase = adyenCheckoutPurchase({ id: randomUUID(), version: 3, currency: "EUR", totalMinor: 100n, giftCardMinor: 0n, taxQuoteSnapshotId: null }, "http://localhost/r");
    assert.match(purchase.key, /^adyen-session-[0-9a-f-]{36}-3$/);
    const { psp, checkout } = await authorised(w);
    assert.ok((await w.gateway.capture({ key: "cap:1\\x", paymentId: psp, amount: { minor: 4_000n, currency: "EUR" } }, CALL)).ok);
    assert.ok((await w.gateway.refund({ key: "refund:order:1", paymentId: psp, amount: { minor: 100n, currency: "EUR" } }, CALL)).ok);
    const voidable = await authorised(w, 2_000n);
    assert.ok((await w.gateway.void({ key: "void:1", paymentId: voidable.psp }, CALL)).ok);
    const token = w.fake.storeToken("shopper-1", "method-1");
    const mit = await w.gateway.chargeMit({ key: "mit:cycle:1", checkoutId: checkout.id, amount: { minor: 500n, currency: "EUR" }, cycleId: randomUUID(), snapshotId: randomUUID(),
      attemptNumber: 0, claimFence: 1, vault: { customerId: token.shopperReference, methodId: token.storedPaymentMethodId, mandateRef: null, networkTxId: null, schemeRef: null, consentId: randomUUID() } }, CALL);
    assert.ok(mit.ok);
    const writes = w.fake.requests.filter((r) => r.method === "POST" && r.path !== "/payments/details");
    assert.ok(writes.length >= 6);
    for (const r of writes) assert.match(String(r.body?.reference), /^[^:\\]+$/, `${r.path} reference`);
    assert.equal(writes.find((r) => r.idempotencyKey === "cap:1\\x")!.body!.reference, adyenReference("cap:1\\x"));
    assert.match(adyenReference("cap:1\\x"), /^cm-[0-9a-f]{64}$/);
    assert.equal(adyenReference("cap-1"), "cap-1");
    assert.equal(adyenReference(purchase.key), purchase.key);
  });

  test("an unsupported currency (ISO three-decimal KWD) on a write is a terminal refusal before any operation or request, never unknown", async (t) => {
    const w = await world(t);
    const { psp, checkout } = await authorised(w);
    const before = w.fake.requests.length;
    const ops = (await w.operations()).length;
    const unsupported = { ok: false, error: { kind: "provider", code: "unsupported", unknown: false } };
    const kwd = { minor: 1_005n, currency: "KWD" };
    assert.deepEqual(await w.gateway.capture({ key: "cap-kwd", paymentId: psp, amount: kwd }, CALL), unsupported);
    assert.deepEqual(await w.gateway.refund({ key: "refund-kwd", paymentId: psp, amount: kwd }, CALL), unsupported);
    assert.deepEqual(await w.gateway.chargeMit({ key: "mit-kwd", checkoutId: checkout.id, amount: kwd, cycleId: randomUUID(), snapshotId: randomUUID(), attemptNumber: 0, claimFence: 1,
      vault: { customerId: "s", methodId: "m", mandateRef: null, networkTxId: null, schemeRef: null, consentId: randomUUID() } }, CALL), unsupported);
    assert.deepEqual(await w.gateway.createSession({ ...adyenCheckoutPurchase({ id: randomUUID(), version: 1, currency: "KWD", totalMinor: 1_005n, giftCardMinor: 0n, taxQuoteSnapshotId: null }, "http://localhost/r") }, CALL), unsupported);
    assert.deepEqual(await w.gateway.refund({ key: "refund-xxx", paymentId: psp, amount: { minor: 1n, currency: "XXX" } }, CALL), unsupported);
    assert.equal(w.fake.requests.length, before, "nothing is sent");
    assert.equal((await w.operations()).length, ops, "no operation is recorded, so none is ever unknown");
  });
});

describe("3. ContAuth network-token MIT renewal through P2C", () => {
  async function mitWorld(t: TestContext) {
    const f = await fixture(t);
    const fake = await new FakeAdyen({ merchantAccount: "test" }).start();
    t.after(() => fake.stop());
    const gateway = adyenGateway(f.db, f.route, { apiKey: fake.apiKey, merchantAccount: "test", environment: "test" }, { testEndpoint: fake.endpoint });
    const config: AdyenShopConfig = { merchantAccount: "test", clientKey: "test_CLIENTKEYZQ6abc", apiKey: fake.apiKey, hmacKey: fake.hmacKeyHex, live: false };
    const app = testApp(f.db, fakeDeps(new FakeStripe(), { adyen: () => config }));
    const deliver = (body: string) => withExperimentalEnv({ ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" }, () => app.request(`/webhooks/payments/adyen/${f.orgId}`, { method: "POST", headers: { "content-type": "application/json" }, body }));
    return { ...f, fake, gateway, deliver };
  }

  test("CIT vault keeps shopperReference, storedPaymentMethodId and networkTxReference (no card data); runDueMitCycles renews with ContAuth", async (t) => {
    const m = await mitWorld(t);
    const session = await m.gateway.createSession({ key: "cit-session-1", checkoutId: randomUUID(), amount: { minor: 2_500n, currency: "CAD" }, method: "adyen",
      capture: "auto", returnUrl: "http://localhost/return", consentId: m.consent.id, snapshotId: randomUUID() }, CALL);
    assert.ok(session.ok);
    const created = m.fake.requests.at(-1)!.body!;
    assert.equal(created.storePaymentMethodMode, "enabled");
    assert.equal(created.recurringProcessingModel, "Subscription");
    const shopper = adyenShopperReference(m.orgId, m.consent.customerId);
    assert.equal(created.shopperReference, shopper, "a stored method is always asked for under the consent customer's opaque reference");
    assert.match(shopper, /^cm-shopper-[0-9a-f]{48}$/);
    assert.equal(adyenShopperReference(m.orgId, m.consent.customerId), shopper, "deterministic per org and customer");
    assert.equal((await m.gateway.vault({ key: "v0", sessionId: session.value.id, consentId: m.consent.id }, CALL)).ok, false, "nothing to vault before the signed AUTHORISATION");
    const done = m.fake.completeSession(session.value.id, { storedPaymentMethodId: "original", networkTxReference: "NTX-CIT-0001" });
    assert.equal(await (await m.deliver(m.fake.batch([done.item]))).text(), "[accepted]");
    const vault = await m.gateway.vault({ key: "v1", sessionId: session.value.id, consentId: m.consent.id }, CALL);
    assert.deepEqual(vault, { ok: true, value: { customerId: shopper, methodId: "original", mandateRef: null, networkTxId: "NTX-CIT-0001", schemeRef: null, consentId: m.consent.id } });
    // The P2C fixture's contract renews on the method it saved for shopper "shopper"; the account holds it too.
    m.fake.storeToken("shopper", "original", "NTX-CIT-0001");
    const [receipt] = await m.admin.select().from(cm.providerEvents).where(eq(cm.providerEvents.provider, "adyen"));
    const text = JSON.stringify(receipt.payload);
    for (const card of ["1111", "03/2030", "cardSummary", "expiryDate", "reason", "hmacSignature", "authCode"]) assert.ok(!text.includes(card), card);

    await runDueMitCycles(m.db, m.orgId, new Map([[m.route.merchantAccountId, m.gateway]]), m.now);
    const [claim] = await m.admin.select().from(cm.subscriptionCycleCharges);
    assert.equal(claim.claimState, "paid");
    const mit = m.fake.requests.filter((r) => r.path === "/payments");
    assert.equal(mit.length, 1);
    const body = mit[0].body!;
    assert.equal(body.shopperInteraction, "ContAuth");
    assert.equal(body.recurringProcessingModel, "Subscription");
    assert.equal(body.shopperReference, "shopper");
    assert.deepEqual(body.paymentMethod, { type: "scheme", storedPaymentMethodId: "original" });
    assert.equal(body.merchantAccount, "test");
    assert.equal(body.reference, adyenReference(mit[0].idempotencyKey!));
    assert.match(String(body.reference), /^[^:\\]+$/);
    assert.match(String(body.returnUrl), /^https?:\/\//);
    assert.equal(body.captureDelayHours, 0);
    const [order] = await m.admin.select().from(cm.orders);
    assert.equal(order.mitClaimId, claim.id);
    assert.equal(order.providerPaymentId, claim.providerPaymentId);
    assert.equal(order.paymentProvider, "adyen");
    const [op] = await m.admin.select().from(cm.providerOperations).where(eq(cm.providerOperations.operation, "charge_mit"));
    assert.equal(op.state, "confirmed");
    assert.deepEqual(JSON.parse(op.remoteId!), { pspReference: claim.providerPaymentId, networkTxReference: "NTX-CIT-0001" });
    // The worker again: the cycle is paid, nothing more is sent.
    await runDueMitCycles(m.db, m.orgId, new Map([[m.route.merchantAccountId, m.gateway]]), m.now);
    assert.equal(m.fake.requests.filter((r) => r.path === "/payments").length, 1);
  });

  test("a stored-method session always names its shopper: FakeAdyen refuses one without shopperReference (422), and an unknown consent sends nothing", async (t) => {
    const m = await mitWorld(t);
    const res = await fetch(`${m.fake.endpoint}/sessions`, { method: "POST", headers: { "x-api-key": m.fake.apiKey, "content-type": "application/json" },
      body: JSON.stringify({ merchantAccount: "test", amount: { value: 100, currency: "CAD" }, reference: "r1", returnUrl: "http://localhost/r", storePaymentMethodMode: "enabled" }) });
    assert.equal(res.status, 422);
    assert.match((await res.json() as { message: string }).message, /shopperReference/);
    const before = m.fake.requests.length;
    const unknown = await m.gateway.createSession({ key: "cit-unknown", checkoutId: randomUUID(), amount: { minor: 100n, currency: "CAD" }, method: "adyen",
      capture: "auto", returnUrl: "http://localhost/return", consentId: randomUUID(), snapshotId: randomUUID() }, CALL);
    assert.deepEqual(unknown, { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
    assert.equal(m.fake.requests.length, before);
    const plain = await m.gateway.createSession({ key: "plain-1", checkoutId: randomUUID(), amount: { minor: 100n, currency: "CAD" }, method: "adyen",
      capture: "auto", returnUrl: "http://localhost/return", snapshotId: randomUUID() }, CALL);
    assert.ok(plain.ok);
    const body = m.fake.requests.at(-1)!.body!;
    assert.equal(body.storePaymentMethodMode, undefined);
    assert.equal(body.shopperReference, undefined, "no shopper is named when nothing is stored");
  });

  test("ChallengeShopper on a renewal becomes the P2C challenge: a single-use 15-minute recovery, no automatic retry", async (t) => {
    const m = await mitWorld(t);
    m.fake.storeToken("shopper", "original", "NTX-0002");
    const claim = await claimMitCycle(m.db, m.orgId, m.contract.id, m.now);
    assert.ok(claim?.snapshotId);
    m.fake.mitOutcomes.push({ resultCode: "ChallengeShopper" });
    const challenge = await dispatchMitClaim(m.db, m.gateway, m.orgId, claim.id, m.now);
    assert.ok(challenge?.token);
    const [row] = await m.admin.select().from(cm.subscriptionCycleCharges);
    assert.equal(row.claimState, "challenged");
    assert.deepEqual((await m.admin.select().from(cm.subscriptionBillingAttempts)).map((a) => a.status), ["challenged"]);
    assert.equal(await dispatchMitClaim(m.db, m.gateway, m.orgId, claim.id, m.now), null, "no automatic retry while challenged");
    assert.equal(m.fake.requests.filter((r) => r.path === "/payments").length, 1);
    assert.equal(await mitChallengeToken(m.db, m.orgId, claim.id, m.customerId, m.now), challenge.token);
    const replacement = await m.save("replacement", m.now);
    await assert.rejects(completeMitChallengeRecovery(m.db, m.orgId, challenge.token, m.customerId,
      { kind: "replacement", methodId: replacement.id, definitiveNonCharge: true }, new Date(m.now.getTime() + 15 * 60_000 + 1)), "expired after 15 minutes");
    await completeMitChallengeRecovery(m.db, m.orgId, challenge.token, m.customerId, { kind: "replacement", methodId: replacement.id, definitiveNonCharge: true }, m.now);
    await assert.rejects(completeMitChallengeRecovery(m.db, m.orgId, challenge.token, m.customerId,
      { kind: "replacement", methodId: replacement.id, definitiveNonCharge: true }, m.now), "single use");
  });

  test("a refused renewal maps Adyen's refusal reason: not enough balance retries on day 1, authentication required challenges", async (t) => {
    const m = await mitWorld(t);
    m.fake.storeToken("shopper", "original", "NTX-0003");
    const claim = await claimMitCycle(m.db, m.orgId, m.contract.id, m.now);
    assert.ok(claim);
    m.fake.mitOutcomes.push({ resultCode: "Refused", refusalReasonCode: "12" });
    await dispatchMitClaim(m.db, m.gateway, m.orgId, claim.id, m.now);
    const [row] = await m.admin.select().from(cm.subscriptionCycleCharges);
    assert.equal(row.claimState, "retry_due");
    assert.equal(row.nextAttemptAt?.getTime(), row.originTime!.getTime() + 86_400_000);
    assert.equal((await m.admin.select().from(cm.subscriptionBillingAttempts))[0].errorCode, "funds");
    m.fake.mitOutcomes.push({ resultCode: "Refused", refusalReasonCode: "38" });
    const challenged = await dispatchMitClaim(m.db, m.gateway, m.orgId, claim.id, row.nextAttemptAt!);
    assert.ok(challenged?.token);
  });

  test("Checkout v71 wire contracts: MIT requires returnUrl, expireSession skips invalid bare GET, and all v71 resultCodes fail closed", async (t) => {
    const w = await world(t);
    const token = w.fake.storeToken("shopper-v71", "method-v71");
    const noReturnUrl = await fetch(`${w.fake.endpoint}/payments`, {
      method: "POST",
      headers: { "x-api-key": w.fake.apiKey, "content-type": "application/json" },
      body: JSON.stringify({
        merchantAccount: w.fake.merchantAccount, amount: { value: 500, currency: "EUR" }, reference: "no-return",
        shopperReference: token.shopperReference, paymentMethod: { type: "scheme", storedPaymentMethodId: token.storedPaymentMethodId },
        shopperInteraction: "ContAuth", recurringProcessingModel: "Subscription",
      }),
    });
    assert.equal(noReturnUrl.status, 422);

    const customReturnGateway = adyenGateway(
      w.db, w.route,
      { apiKey: w.fake.apiKey, merchantAccount: w.fake.merchantAccount, environment: "test" },
      { testEndpoint: w.fake.endpoint, mitReturnUrl: "https://shop.example.test/checkout/adyen/return" },
    );
    const { row } = await adyenCheckout(w, { totalMinor: 10_000n });
    const mitOk = await customReturnGateway.chargeMit({
      key: "mit-v71-return", checkoutId: row.id, amount: { minor: 500n, currency: "EUR" }, cycleId: randomUUID(), snapshotId: randomUUID(),
      attemptNumber: 0, claimFence: 1,
      vault: { customerId: token.shopperReference, methodId: token.storedPaymentMethodId, mandateRef: null, networkTxId: null, schemeRef: null, consentId: randomUUID() },
    }, CALL);
    assert.ok(mitOk.ok);
    assert.equal(w.fake.requests.at(-1)!.body!.returnUrl, "https://shop.example.test/checkout/adyen/return");

    const session = await w.gateway.createSession(adyenCheckoutPurchase({
      ...row, totalMinor: 10_000n, paymentSelection: { paymentCatalog: "provider",
        paymentMethods: [{ key: "card", id: "card", name: "Card" }, { key: "paypal", id: "paypal", name: "PayPal" }],
      },
    }, "http://localhost/return"), CALL);
    assert.ok(session.ok);
    assert.deepEqual(w.fake.requests.at(-1)!.body!.blockedPaymentMethods, ["applepay", "googlepay"]);
    await w.admin.db.update(cm.checkouts).set({ providerSessionId: session.value.id }).where(eq(cm.checkouts.id, row.id));
    const reqsBefore = w.fake.requests.length;
    assert.deepEqual(await w.gateway.retrieveSessionStatus(session.value.id, CALL), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
    assert.deepEqual(await w.gateway.expireSession({ key: "exp-bare", sessionId: session.value.id }, CALL), { ok: false, error: { kind: "provider", code: "unsupported", unknown: false } });
    assert.equal(w.fake.requests.length, reqsBefore);

    for (const [resultCode, expected] of [
      ["AuthenticationFinished", "processing"],
      ["AuthenticationNotRequired", "processing"],
      ["Success", "processing"],
      ["Pending", "processing"],
      ["Received", "processing"],
      ["PartiallyAuthorised", "declined"],
      ["Cancelled", "voided"],
    ] as const) {
      w.fake.detailsOutcomes.push(resultCode);
      const res = await w.gateway.confirm({ key: `confirm-${resultCode}`, sessionId: session.value.id, token: "redir-v71" }, CALL);
      assert.ok(res.ok, resultCode);
      assert.equal(res.value.state, expected, resultCode);
    }

    w.fake.detailsOutcomes.push("AuthenticationRequired");
    assert.deepEqual(await w.gateway.confirm({ key: "confirm-invalid-enum", sessionId: session.value.id, token: "redir-v71" }, CALL),
      { ok: false, error: { kind: "provider", code: "malformed", unknown: true } });

    for (const unknownMitCode of ["PartiallyAuthorised", "AuthenticationRequired"] as const) {
      w.fake.mitOutcomes.push({ resultCode: unknownMitCode });
      const res = await w.gateway.chargeMit({
        key: `mit-v71-${unknownMitCode}`, checkoutId: row.id, amount: { minor: 500n, currency: "EUR" }, cycleId: randomUUID(), snapshotId: randomUUID(),
        attemptNumber: 0, claimFence: 1,
        vault: { customerId: token.shopperReference, methodId: token.storedPaymentMethodId, mandateRef: null, networkTxId: null, schemeRef: null, consentId: randomUUID() },
      }, CALL);
      assert.deepEqual(res, { ok: false, error: { kind: "provider", code: "malformed", unknown: true } }, unknownMitCode);
    }

    for (const processingMitCode of ["AuthenticationFinished", "AuthenticationNotRequired", "Success"] as const) {
      w.fake.mitOutcomes.push({ resultCode: processingMitCode });
      const res = await w.gateway.chargeMit({
        key: `mit-v71-${processingMitCode}`, checkoutId: row.id, amount: { minor: 500n, currency: "EUR" }, cycleId: randomUUID(), snapshotId: randomUUID(),
        attemptNumber: 0, claimFence: 1,
        vault: { customerId: token.shopperReference, methodId: token.storedPaymentMethodId, mandateRef: null, networkTxId: null, schemeRef: null, consentId: randomUUID() },
      }, CALL);
      assert.ok(res.ok, processingMitCode);
      assert.equal(res.value.state, "processing", processingMitCode);
    }
  });
});

describe("4. multi-currency settlement details report", () => {
  const LINES = (overrides: Partial<SettlementLine> = {}): SettlementLine[] => [
    { batchNumber: 42, journalType: "Settled", pspReference: "PSPEUR0000000001", modificationReference: "MODEUR0000000001", grossCurrency: "EUR", grossCredit: "100.00",
      exchangeRate: "1.0850", netCurrency: "USD", netCredit: "105.00", commission: "2.00", markup: "0.50", schemeFees: "1.00", bookingDate: "2027-03-02 10:00:00", ...overrides },
    { batchNumber: 42, journalType: "Refunded", pspReference: "PSPEUR0000000001", modificationReference: "MODEUR0000000002", grossCurrency: "EUR", grossDebit: "20.00",
      exchangeRate: "1.0850", netCurrency: "USD", netDebit: "21.95", commission: "0.25", bookingDate: "2027-03-02 11:00:00" },
    { batchNumber: 42, journalType: "Settled", pspReference: "PSPUSD0000000003", modificationReference: "MODUSD0000000003", grossCurrency: "USD", grossCredit: "50.00",
      netCurrency: "USD", netCredit: "48.50", commission: "1.50", bookingDate: "2027-03-02 12:00:00" },
    { batchNumber: 42, journalType: "Settled", pspReference: "PSPGBP0000000004", modificationReference: "MODGBP0000000004", grossCurrency: "GBP", grossCredit: "10.00",
      netCurrency: "GBP", netCredit: "9.70", commission: "0.30", bookingDate: "2027-03-02 13:00:00" },
  ];

  test("EUR presentment settled in USD keeps its FX rate and fee signs, never nets currencies, replays idempotently and refuses a conflicting batch", async (t) => {
    const w = await world(t);
    const orderId = randomUUID();
    await w.admin.db.insert(cm.orders).values({ orgId: w.orgId, id: orderId, legacyId: 7001n, number: 7001, currency: "EUR", subtotalMinor: 10_000n, totalMinor: 10_000n,
      financialStatus: "paid", placedAt: new Date(), providerAmountTotalMinor: 10_000n, paymentProvider: "adyen", providerAccountId: w.route.accountId, merchantAccountId: w.route.merchantAccountId,
      providerPaymentId: "PSPEUR0000000001" });
    const report = Buffer.from(w.fake.settlementReport(LINES()));
    const now = new Date("2027-03-03T00:00:00Z");
    const first = await ingestAdyenSettlementReport(w.db, w.route, report, now);
    assert.equal(first.status, "ingested");
    assert.ok(first.status === "ingested");
    assert.deepEqual(first.payouts, [{ currency: "GBP", netMinor: 970n }, { currency: "USD", netMinor: 10_500n - 2_195n + 4_850n }]);
    assert.equal(first.movements, 4);
    assert.equal(first.unmatched, 2);
    const rows = await w.admin.db.select().from(cm.providerBalanceTransactions).where(eq(cm.providerBalanceTransactions.orgId, w.orgId));
    const by = (mod: string) => rows.find((r) => r.sourceId === mod)!;
    const sale = by("MODEUR0000000001");
    assert.deepEqual([sale.presentmentMinor, sale.presentmentCurrency, sale.grossMinor, sale.feeMinor, sale.netMinor, sale.currency, sale.fxRate],
      [10_000n, "EUR", 10_850n, 350n, 10_500n, "USD", "1.0850"], "presentment in EUR; gross, fee and net in USD; the rate exactly as reported");
    const refund = by("MODEUR0000000002");
    assert.deepEqual([refund.presentmentMinor, refund.grossMinor, refund.feeMinor, refund.netMinor, refund.sourceKind, refund.providerRefundId],
      [-2_000n, -2_170n, 25n, -2_195n, "refund", "MODEUR0000000002"], "a refund is a debit; its fee stays a cost");
    assert.equal(sale.orderId, orderId, "linked through the route's own scoped PSP reference");
    assert.equal(refund.orderId, orderId);
    assert.equal(by("MODUSD0000000003").orderId, null, "unmatched stays open");
    const payouts = await w.admin.db.select().from(cm.providerPayouts).where(eq(cm.providerPayouts.orgId, w.orgId));
    assert.deepEqual(payouts.map((p) => [p.providerPayoutId, p.kind, p.amountMinor, p.currency]).sort(), [["42:GBP", "batch", 970n, "GBP"], ["42:USD", "batch", 13_155n, "USD"]]);
    for (const p of payouts) {
      const sum = rows.filter((r) => r.providerPayoutId === p.providerPayoutId).reduce((total, r) => {
        assert.equal(r.currency, p.currency, "every movement of a payout is in its settlement currency");
        return total + r.netMinor;
      }, 0n);
      assert.equal(sum, p.amountMinor);
    }

    assert.deepEqual(await ingestAdyenSettlementReport(w.db, w.route, report, now), { status: "duplicate", batchNumber: 42, checksum: first.checksum });
    const corrected = Buffer.from(w.fake.settlementReport(LINES({ netCredit: "104.99" })));
    assert.equal((await ingestAdyenSettlementReport(w.db, w.route, corrected, now)).status, "conflict");
    assert.equal((await w.admin.db.select().from(cm.providerBalanceTransactions).where(eq(cm.providerBalanceTransactions.orgId, w.orgId))).length, 4);
    assert.equal((await w.admin.db.select().from(cm.providerBalanceTransactions).where(and(eq(cm.providerBalanceTransactions.orgId, w.orgId), eq(cm.providerBalanceTransactions.netMinor, 10_499n)))).length, 0);

    const port = adyenFinance(w.db, w.route, { pending: async () => [report] });
    assert.deepEqual(await port.getBalance(CALL), { ok: true, value: null }, "no balance read: unavailable, never zero");
    const listed = await port.listBalanceTransactions({ since: "2027-01-01T00:00:00Z", cursor: null, payoutId: "42:USD" }, CALL);
    assert.ok(listed.ok);
    assert.equal(listed.value.rows.length, 3);
    const eur = listed.value.rows.find((r) => r.id.startsWith("42:PSPEUR0000000001:MODEUR0000000001"))!;
    assert.deepEqual([eur.presentment, eur.gross, eur.fee, eur.net, eur.fx], [{ minor: 10_000n, currency: "EUR" }, { minor: 10_850n, currency: "USD" },
      { minor: 350n, currency: "USD" }, { minor: 10_500n, currency: "USD" }, "1.0850"]);
    const conflicted = adyenFinance(w.db, w.route, { pending: async () => [corrected] });
    assert.deepEqual(await conflicted.listPayouts({ since: "2027-01-01T00:00:00Z", cursor: null }, CALL), { ok: false, error: { kind: "provider", code: "conflict", unknown: false } });
    await withOrg(randomUUID(), async () => assert.equal((await w.db.select().from(cm.providerBalanceTransactions)).length, 0));
  });

  test("a report for another merchant account, mixed batches or a cross-currency line without its rate is refused whole", async (t) => {
    const w = await world(t);
    for (const lines of [LINES().map((l) => ({ ...l, merchantAccount: "OtherAccount" })), [...LINES(), { ...LINES()[2], batchNumber: 43 }], LINES({ exchangeRate: "" })]) {
      await assert.rejects(ingestAdyenSettlementReport(w.db, w.route, Buffer.from(w.fake.settlementReport(lines))), SettlementReportError);
    }
    assert.equal((await w.admin.db.select().from(cm.providerBalanceTransactions).where(eq(cm.providerBalanceTransactions.orgId, w.orgId))).length, 0);
    assert.equal((await w.admin.db.select().from(cm.providerFinanceState).where(eq(cm.providerFinanceState.orgId, w.orgId))).length, 0);
  });
});

describe("5. browser adapter, CSP, grant and the live endpoint", () => {
  test("providers/adyen.<hash>.js is served immutable from the closed registry; checkout.js names it by the strict pattern", async (t) => {
    const w = await world(t);
    const url = providerAdapterUrl("adyen")!;
    assert.match(url, /^\/checkout-assets\/providers\/adyen\.[0-9a-f]{12}\.js$/);
    const res = await w.app.request(url);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.equal(res.headers.get("content-type"), "text/javascript; charset=utf-8");
    assert.equal(await res.text(), ASSETS["providers/adyen.js"].body);
    assert.equal((await w.app.request("/checkout-assets/providers/adyen.000000000000.js")).headers.get("cache-control"), "public, max-age=300");
    assert.equal((await w.app.request("/checkout-assets/providers/braintree.js")).status, 200);
    assert.equal((await w.app.request("/checkout-assets/providers/unknown.js")).status, 404);
    const shell = ASSETS["checkout.js"].body;
    assert.ok(shell.includes(String.raw`adyen: { hashed: /^\/checkout-assets\/providers\/adyen\.[0-9a-f]{12}\.js$/`));
    const adapter = ASSETS["providers/adyen.js"].body;
    for (const banned of ["eval(", "new Function", "innerHTML", "document.write", "http://", "console."]) assert.ok(!adapter.includes(banned), banned);
    const origins = new Set(adapter.match(/https:\/\/[a-z0-9.-]+/g));
    assert.deepEqual([...origins].sort(), ["https://checkoutshopper-live.cdn.adyen.com", "https://checkoutshopper-test.cdn.adyen.com"]);
  });

  test("the adapter takes only allowlisted CDNs, refuses a config that is not Adyen's, and keeps submit disabled when the SDK cannot load", async () => {
    const { createAdapter, sdkOrigin } = await import(new URL("../checkout/assets/providers/adyen.js", import.meta.url).href) as {
      createAdapter: (o: unknown) => { ready: (ms?: number) => Promise<void>; update: (r: string) => Promise<void>; session: () => { canConfirm: boolean } };
      sdkOrigin: (live: boolean, named?: string) => string;
    };
    assert.equal(sdkOrigin(false, "https://checkoutshopper-live-us.cdn.adyen.com"), "https://checkoutshopper-test.cdn.adyen.com");
    assert.equal(sdkOrigin(true, "https://checkoutshopper-live-us.cdn.adyen.com"), "https://checkoutshopper-live-us.cdn.adyen.com");
    assert.equal(sdkOrigin(true, "https://evil.example"), "https://checkoutshopper-live.cdn.adyen.com");
    const g = globalThis as Record<string, unknown>;
    const saved = { window: g.window, document: g.document };
    const scripts: { src: string }[] = [];
    g.window = globalThis;
    g.document = {
      head: { appendChild(el: EventTarget & { src?: string; rel?: string }) { if (el.src) { scripts.push({ src: el.src }); queueMicrotask(() => el.dispatchEvent(new Event("error"))); } } },
      createElement: () => Object.assign(new EventTarget(), { remove() {} }),
    };
    try {
      const config = (provider: string) => ({ dataset: { providerConfig: JSON.stringify({ provider, live: false, locale: "en", grantPath: "/checkouts/cn/abc/grant", handle: null }) } });
      await assert.rejects(createAdapter({ root: config("stripe"), loadError: "LOAD" }).ready(), /LOAD/);
      assert.equal(scripts.length, 0, "a config that is not Adyen's loads nothing");
      const adapter = createAdapter({ root: config("adyen"), loadError: "LOAD" });
      await assert.rejects(adapter.ready(), /LOAD/);
      assert.deepEqual(scripts, [{ src: "https://checkoutshopper-test.cdn.adyen.com/checkoutshopper/sdk/6.6.0/adyen.js" }]);
      assert.equal(adapter.session().canConfirm, false, "submit stays disabled");
      await assert.rejects(adapter.update("1"), /changed/, "a revision the adapter was not granted is stale");
    } finally {
      g.window = saved.window;
      g.document = saved.document;
    }
  });

  test("Adyen express filters session methods, checks availability and gates wallet authorization through checkout", async (t) => {
    type Confirm = (extra: unknown) => Promise<{ error?: { message: string } }>;
    type WalletOptions = {
      isExpress: boolean;
      cspNonce?: string;
      onAuthorized: (data: unknown, actions: { resolve(): void; reject(): void }) => Promise<void>;
    };
    const { createAdapter } = await import(new URL("../checkout/assets/providers/adyen.js", import.meta.url).href) as {
      createAdapter: (options: unknown) => {
        mount(): Promise<{ onExpressConfirm(fn: (extra: unknown) => unknown): void }>;
        handle: string; confirm: Confirm; destroy(): void;
      };
    };
    const g = globalThis as Record<string, unknown>;
    const saved = { document: g.document, window: g.window, location: g.location, fetch: g.fetch };
    const slots = new Set<unknown>();
    const mounted = new Map<string, WalletOptions>();
    const visible: boolean[] = [];
    const methods = ["applepay", "googlepay", "paypal"];
    const checkout = { paymentMethodsResponse: { paymentMethods: methods.map(type => ({ type })) } };
    let complete: () => void;
    let dropin = false;
    let submits = 0;
    let apple = Promise.withResolvers<void>();
    const checked: string[] = [];
    let googleAvailable = false;
    const wallet = (type: string) => class {
      options: WalletOptions;
      constructor(core: unknown, options: WalletOptions) {
        assert.equal(core, checkout);
        assert.equal(options.isExpress, true);
        this.options = options;
      }
      async isAvailable() {
        checked.push(type);
        if (type === "applepay") await apple.promise;
        if (type === "googlepay" && !googleAvailable) throw new Error("unsupported browser");
      }
      mount(slot: unknown) { assert.ok(slots.has(slot)); mounted.set(type, this.options); }
      unmount() { mounted.delete(type); }
    };
    const sdk = {
      AdyenCheckout: async (options: { session: unknown; onPaymentCompleted(): void }) => {
        assert.deepEqual(options.session, { id: "cs", sessionData: "data" });
        complete = options.onPaymentCompleted;
        return checkout;
      },
      Dropin: class {
        mount(target: string) { assert.equal(target, "#payment-element"); dropin = true; return this; }
        submit() { submits++; }
        unmount() { dropin = false; }
      },
      ApplePay: wallet("applepay"), GooglePay: wallet("googlepay"), PayPal: wallet("paypal"),
    };
    const handle = "a".repeat(64);
    const root = { dataset: { sessionId: "cs", cspNonce: "nonce", expressWallets: "apple_pay,google_pay,paypal", providerConfig: JSON.stringify({
      provider: "adyen", live: false, grantPath: "/checkouts/cn/abc/grant", handle,
    }) } };
    const options = { root, hooks: { expressAvailable: (any: boolean) => visible.push(any) } };
    try {
      g.document = {
        querySelector: (selector: string) => selector === "#express-element" ? { append: (slot: unknown) => slots.add(slot) } : null,
        createElement: () => ({ remove() { slots.delete(this); } }),
      };
      g.location = { search: "" };
      g.window = { AdyenWeb: sdk };
      g.fetch = async (path: string, request: RequestInit) => {
        assert.equal(path, "/checkouts/cn/abc/grant");
        assert.equal(request.method, "POST");
        assert.deepEqual(JSON.parse(String(request.body)), { h: handle, sessionId: "cs" });
        return Response.json({ provider: "adyen", sessionId: "cs", sessionData: "data", clientKey: "key", environment: "test", revision: "1" });
      };
      const adapter = createAdapter({ ...options, root: { dataset: {
        ...root.dataset, expressWallets: "paypal,google_pay,apple_pay", dropinMethods: "google_pay,paypal",
      } } });
      const controls = await adapter.mount();
      assert.equal(adapter.handle, handle);
      assert.ok(dropin);
      assert.deepEqual(visible, []);
      apple.resolve();
      await nextTurn();
      assert.deepEqual(visible, [true]);
      assert.deepEqual([...mounted.keys()], ["paypal", "applepay"]);
      assert.deepEqual(checkout.paymentMethodsResponse.paymentMethods.map(method => method.type), ["googlepay", "paypal"]);
      assert.equal(mounted.get("paypal")?.cspNonce, "nonce");
      assert.equal(slots.size, 2);
      const { onAuthorized } = mounted.get("applepay")!;
      const decisions: string[] = [];
      const actions = { resolve() { decisions.push("resolve"); complete(); }, reject() { decisions.push("reject"); } };
      controls.onExpressConfirm(() => undefined);
      await onAuthorized({}, actions);
      controls.onExpressConfirm(adapter.confirm);
      await onAuthorized({}, actions);
      await onAuthorized({}, actions);
      assert.deepEqual(decisions, ["reject", "resolve", "reject"]);
      assert.equal(submits, 0);
      adapter.destroy();
      assert.ok(!dropin);
      assert.equal(mounted.size, 0);
      assert.equal(slots.size, 0);
      checkout.paymentMethodsResponse.paymentMethods = [{ type: "googlepay" }];
      googleAvailable = true;
      const google = createAdapter(options);
      await google.mount();
      await nextTurn();
      assert.deepEqual([...mounted.keys()], ["googlepay"]);
      assert.equal(visible.at(-1), true);
      google.destroy();
      checkout.paymentMethodsResponse.paymentMethods = [{ type: "scheme" }];
      const cardOnly = createAdapter(options);
      await cardOnly.mount();
      await nextTurn();
      assert.equal(visible.at(-1), false);
      assert.ok(dropin);
      assert.equal(slots.size, 0);
      cardOnly.destroy();
      checkout.paymentMethodsResponse.paymentMethods = [{ type: "applepay" }];
      g.window = { AdyenWeb: { AdyenCheckout: sdk.AdyenCheckout, Dropin: sdk.Dropin } };
      const older = createAdapter(options);
      await older.mount();
      await nextTurn();
      assert.ok(dropin);
      assert.equal(visible.at(-1), false);
      older.destroy();

      g.window = { AdyenWeb: sdk };
      checkout.paymentMethodsResponse.paymentMethods = methods.map(type => ({ type }));
      checked.length = 0;
      const manual = createAdapter({ ...options, root: { dataset: { ...root.dataset, cspNonce: undefined } } });
      await manual.mount();
      await nextTurn();
      assert.ok(dropin);
      assert.equal(slots.size, 0);
      assert.deepEqual(visible, [true, true, false, false, false]);
      manual.destroy();
      assert.deepEqual(checked, []);

      const restricted = createAdapter({ ...options, root: { dataset: { ...root.dataset, expressWallets: "apple_pay" } } });
      await restricted.mount();
      await nextTurn();
      assert.deepEqual(checked, ["applepay"]);
      assert.deepEqual([...mounted.keys()], ["applepay"]);
      restricted.destroy();

      t.mock.timers.enable({ apis: ["setTimeout"] });
      apple = Promise.withResolvers<void>();
      const stalled = createAdapter(options);
      await stalled.mount();
      t.mock.timers.tick(2500);
      await nextTurn();
      assert.deepEqual([...mounted.keys()], ["googlepay", "paypal"]);
      apple.resolve();
      await nextTurn();
      assert.equal(mounted.has("applepay"), false);
      stalled.destroy();
    } finally {
      Object.assign(g, saved);
    }
  });

  test("Adyen Drop-in enables Pay via hasActions, awaits paymentResult on confirm, and signals paymentReady on 3DS redirect return", async () => {
    const { createAdapter } = await import(new URL("../checkout/assets/providers/adyen.js", import.meta.url).href) as {
      createAdapter: (options: unknown) => {
        mount(): Promise<unknown>;
        hasActions(): boolean;
        session(): { email: string; canConfirm: boolean };
        updateEmail(email: string): Promise<unknown>;
        confirm(): Promise<{ error?: { message: string } }>;
        outcome(): string | null;
        destroy(): void;
      };
    };
    const g = globalThis as Record<string, unknown>;
    const saved = { document: g.document, window: g.window, location: g.location, history: g.history, fetch: g.fetch };
    const handle = "b".repeat(64);
    const root = {
      dataset: {
        sessionId: "cs_dropin",
        providerConfig: JSON.stringify({
          provider: "adyen", live: false, locale: "en", grantPath: "/checkouts/cn/tok/grant", handle,
        }),
      },
    };
    let onCompleted!: (r: unknown) => void;
    let onFailed!: (r: unknown) => void;
    let dropinOnReady!: () => void;
    let submits = 0;
    let isValid: boolean | undefined = true;
    const sdk = {
      AdyenCheckout: async (opts: { onPaymentCompleted(r: unknown): void; onPaymentFailed(r: unknown): void }) => {
        onCompleted = opts.onPaymentCompleted;
        onFailed = opts.onPaymentFailed;
        return { paymentMethodsResponse: { paymentMethods: [{ type: "scheme" }] } };
      },
      Dropin: class {
        constructor(_core: unknown, opts: { onReady?: () => void }) { dropinOnReady = opts.onReady!; }
        get isValid() { return isValid; }
        mount() { return this; }
        submit() { submits++; }
        unmount() {}
      },
    };
    try {
      g.document = { querySelector: () => null, createElement: () => ({ remove() {} }) };
      g.window = { AdyenWeb: sdk };
      g.location = { pathname: "/checkouts/cn/tok", search: "", assign() {} };
      g.history = { replaceState() {} };
      g.fetch = async (url: string) => {
        if (url === "/checkouts/cn/tok/grant") {
          return Response.json({ provider: "adyen", sessionId: "cs_dropin", sessionData: "data", clientKey: "test_key", environment: "test", revision: "1" });
        }
        if (url === "/checkouts/cn/tok/adyen-confirm") return Response.json({ state: "pending" });
        return Response.json({ state: "processing" });
      };

      let readyCalls = 0;
      const adapter = createAdapter({ root, loadError: "LOAD", hooks: { paymentReady: () => { readyCalls++; } } });
      assert.equal(adapter.hasActions(), false, "no actions before Drop-in mounts");
      await adapter.mount();
      assert.equal(adapter.hasActions(), false, "no actions until Drop-in onReady fires");
      dropinOnReady();
      assert.equal(readyCalls, 1);
      assert.equal(adapter.hasActions(), true, "Pay button enabled once Drop-in is ready");
      await adapter.updateEmail("buyer@example.com");
      assert.equal(adapter.session().email, "buyer@example.com");

      // Invalid Drop-in form unlocks immediately with a validation error rather than hanging.
      isValid = false;
      const invalidRes = await adapter.confirm();
      assert.ok(invalidRes.error?.message);
      assert.equal(submits, 1);

      // Failed Drop-in submit awaits onPaymentFailed instead of returning {} immediately.
      isValid = true;
      let resolvedFailed = false;
      const failedPromise = adapter.confirm().then((r) => { resolvedFailed = true; return r; });
      await nextTurn();
      assert.equal(submits, 2);
      assert.equal(resolvedFailed, false, "confirm() must await paymentResult() instead of returning immediately");
      onFailed({ resultCode: "Refused" });
      const failedRes = await failedPromise;
      assert.ok(failedRes.error?.message);
      assert.equal(adapter.outcome(), "retry");

      // Completed Drop-in submit awaits onPaymentCompleted and resolves {}.
      let resolvedOk = false;
      const okPromise = adapter.confirm().then((r) => { resolvedOk = true; return r; });
      await nextTurn();
      assert.equal(resolvedOk, false);
      onCompleted({ resultCode: "Authorised" });
      assert.deepEqual(await okPromise, {});
      assert.equal(adapter.outcome(), "pending");
      assert.equal(adapter.hasActions(), false, "actions disable once payment is pending settlement");
      adapter.destroy();
      assert.equal(adapter.hasActions(), false);

      // 3DS redirect return (?h=...&redirectResult=...) signals paymentReady so the 10s watchdog does not fire.
      let redirectReady = 0;
      g.location = { pathname: "/checkouts/cn/tok", search: `?h=${handle}&redirectResult=opaque3ds`, assign() {} };
      const returned = createAdapter({ root, loadError: "LOAD", hooks: { paymentReady: () => { redirectReady++; } } });
      await returned.mount();
      assert.equal(redirectReady, 1, "3DS redirect return must call on.paymentReady()");
      assert.equal(returned.outcome(), "pending");
      assert.equal(returned.hasActions(), false);
      returned.destroy();
    } finally {
      Object.assign(g, saved);
    }
  });

  test("redirect 3DS policy: form-action 'self', the test CDN or one allowlisted live CDN, never both and never another provider", () => {
    const test = checkoutCsp(new Map(), { provider: "adyen", live: false });
    assert.match(test, /form-action 'self'/);
    assert.match(test, /script-src 'self' https:\/\/checkoutshopper-test\.cdn\.adyen\.com/);
    assert.ok(!/checkoutshopper-live|stripe|braintree|paypal/.test(test), test);
    const live = checkoutCsp(new Map(), { provider: "adyen", live: true, adyenCdnOrigin: "https://checkoutshopper-live-us.cdn.adyen.com" });
    assert.match(live, /checkoutshopper-live-us\.cdn\.adyen\.com/);
    assert.ok(!live.includes("checkoutshopper-test"));
    assert.throws(() => checkoutCsp(new Map(), { provider: "adyen", live: true, adyenCdnOrigin: "https://evil.example" }), CheckoutCspError);
    assert.throws(() => checkoutCsp(new Map(), { provider: "adyen", live: false, adyenCdnOrigin: "https://checkoutshopper-live.cdn.adyen.com" }), CheckoutCspError);
  });

  test("POST /grant returns the checkout's own Adyen session data after origin, body, key or handle, session and shop checks, uncached and unlogged", async (t) => {
    const w = await world(t);
    const app = testApp(w.admin.db, w.deps);
    const { row, token, key, handle } = await adyenCheckout(w);
    const created = await w.gateway.createSession(adyenCheckoutPurchase({ ...row, totalMinor: row.totalMinor! }, adyenReturnUrl(w.deps.checkoutOrigin, token, handle)), CALL);
    assert.ok(created.ok);
    await w.admin.db.update(cm.checkouts).set({ providerSessionId: created.value.id }).where(eq(cm.checkouts.id, row.id));
    const post = (body: unknown, headers: Record<string, string> = {}, path = token) => app.request(`/checkouts/cn/${path}/grant`, {
      method: "POST", headers: { "content-type": "application/json", origin: "http://localhost", ...headers }, body: JSON.stringify(body) });
    const lines: string[] = [];
    t.after(setLogSink((line) => { lines.push(line); }));
    const sessions = w.fake.sessions.size;
    const res = await post({ key, sessionId: created.value.id });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.deepEqual(await res.json(), { provider: "adyen", sessionId: created.value.id, sessionData: created.value.clientRef,
      clientKey: "test_CLIENTKEYZQ6abc", environment: "test", revision: "1" });
    assert.equal(w.fake.sessions.size, sessions, "the same session again, through Adyen's idempotency");
    assert.ok(!lines.join("\n").includes(created.value.clientRef) && !lines.join("\n").includes(key), "neither session data nor the cart key is logged");
    // The page Adyen returned the shopper to proves the checkout by its handle; the grant's session request names the handle, never the key.
    const byHandle = await post({ h: handle, sessionId: created.value.id });
    assert.equal(byHandle.status, 200);
    assert.equal((await byHandle.json() as { sessionId: string }).sessionId, created.value.id);
    assert.equal(w.fake.sessions.size, sessions);
    const regrant = w.fake.requests.at(-1)!;
    assert.equal(regrant.body!.returnUrl, `${w.deps.checkoutOrigin}/checkouts/cn/${token}?h=${handle}`);
    assert.ok(!regrant.raw.includes(key));

    const requests = w.fake.requests.length;
    assert.equal((await post({ key, sessionId: created.value.id }, { origin: "https://evil.example" })).status, 403);
    assert.equal((await post({ key: "wrong", sessionId: created.value.id })).status, 404);
    assert.equal((await post({ key, sessionId: "CS_not_this_one" })).status, 404);
    assert.equal((await post({ h: "0".repeat(64), sessionId: created.value.id })).status, 404, "another handle");
    assert.equal((await post({ h: handle, sessionId: created.value.id }, {}, "not-the-token")).status, 404, "the handle with another cart's token");
    assert.equal((await post({ key, h: handle, sessionId: created.value.id })).status, 400, "one proof, never both");
    assert.equal((await post({ h: "short", sessionId: created.value.id })).status, 400);
    const other = await seedShop(w.admin.db);
    await w.admin.db.insert(cm.shopDomains).values({ orgId: other.orgId, host: "other.shop.test", verified: true });
    assert.equal((await app.request(`https://other.shop.test/checkouts/cn/${token}/grant`, { method: "POST",
      headers: { "content-type": "application/json", origin: "https://other.shop.test" }, body: JSON.stringify({ key, sessionId: created.value.id }) })).status, 404,
      "the right key and session on another shop's verified domain");
    assert.equal(w.fake.requests.length, requests, "nothing reaches Adyen before ownership is proved");
    // A newer revision of the checkout is a different session request: the page's session is stale.
    await w.admin.db.update(cm.checkouts).set({ version: 2 }).where(eq(cm.checkouts.id, row.id));
    assert.equal((await post({ key, sessionId: created.value.id })).status, 409);
    const unconfigured = testApp(w.admin.db, { ...w.deps, adyen: () => undefined });
    await w.admin.db.update(cm.checkouts).set({ version: 1 }).where(eq(cm.checkouts.id, row.id));
    assert.equal((await unconfigured.request(`/checkouts/cn/${token}/grant`, { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" },
      body: JSON.stringify({ key, sessionId: created.value.id }) })).status, 503);
  });

  test("the endpoint is built from constants and a validated live prefix only: SSRF-shaped prefixes, mixed modes and live without the switch are refused", () => {
    const route = (live: boolean): Route => ({ orgId: randomUUID(), paymentProvider: "adyen", accountId: randomUUID(), merchantAccountId: randomUUID(), live });
    const creds = (environment: "test" | "live", livePrefix?: string) => ({ apiKey: "k", merchantAccount: "M", environment, livePrefix });
    const allowed = { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1", ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" };
    assert.equal(adyenCheckoutEndpoint(route(false), creds("test"), {}), ADYEN_TEST_ENDPOINT);
    assert.equal(adyenCheckoutEndpoint(route(true), creds("live", "1797a841fbb37ca7-adyendemo"), allowed),
      "https://1797a841fbb37ca7-adyendemo-checkout-live.adyenpayments.com/checkout/v71");
    for (const prefix of [undefined, "", "evil.example", "evil.example/", "a@b", "-lead", "UPPER", "x:443", "a/b", "a".repeat(64), "évil"]) {
      assert.throws(() => adyenCheckoutEndpoint(route(true), creds("live", prefix), allowed), AdyenConfigError, String(prefix));
    }
    assert.throws(() => adyenCheckoutEndpoint(route(true), creds("live", "prefix"), {}), AdyenConfigError, "live needs ARCHWAY_ALLOW_LIVE_PAYMENTS");
    assert.throws(() => adyenCheckoutEndpoint(route(true), creds("live", "prefix"), { ARCHWAY_ALLOW_LIVE_STRIPE: "1" }), AdyenConfigError, "the Stripe-only switch is not enough");
    assert.throws(() => adyenCheckoutEndpoint(route(true), creds("test"), allowed), AdyenConfigError, "test credentials on a live route");
    assert.throws(() => adyenCheckoutEndpoint(route(false), creds("live", "prefix"), allowed), AdyenConfigError, "live credentials on a test route");
    assert.throws(() => adyenCheckoutEndpoint(route(true), creds("live", "prefix"), allowed, "http://127.0.0.1:1"), AdyenConfigError, "no override on live");
    for (const override of ["https://evil.example", "http://10.0.0.1:80", "http://127.0.0.1.evil.example:80", "file:///etc/passwd"]) {
      assert.throws(() => adyenCheckoutEndpoint(route(false), creds("test"), {}, override), AdyenConfigError, override);
    }
    const settings = (adyen: Record<string, string>) => expandSettings(Object.fromEntries(Object.entries(adyen).map(([k, v]) => [`adyen.${k}`, v])));
    const full = { merchantAccount: "M", clientKey: "live_ABC", apiKey: "k", hmacKey: "aa", environment: "live", livePrefix: "evil.example" };
    assert.equal(adyenConfig(settings(full), allowed), undefined, "an invalid stored prefix is no account");
    assert.equal(adyenConfig(settings({ ...full, livePrefix: "prefix" }), {}), undefined, "live without the switch is no account");
    assert.equal(adyenConfig(settings({ ...full, livePrefix: "prefix", clientKey: "test_ABC" }), allowed), undefined, "mixed-mode client key");
    assert.deepEqual(adyenConfig(settings({ ...full, livePrefix: "prefix" }), allowed), { merchantAccount: "M", clientKey: "live_ABC", apiKey: "k", hmacKey: "aa", live: true, livePrefix: "prefix" });
  });
});

describe("6. replay: the worker settles Adyen receipts under its fenced lease and drains the health backlog", () => {
  test("AUTHORISATION holds, CAPTURE places a provider-neutral order, refunds and REFUND_FAILED, a chargeback books once and its reversal keeps review", async (t) => {
    const w = await adyenPrimaryShop(t);
    assert.equal((await w.page()).status, 200);
    const started = await w.checkoutRow();
    assert.equal(started.totalMinor, 2_500n);
    // A delayed-capture session for this checkout: AUTHORISATION alone must keep the hold, never settle.
    const manual = await w.gateway.createSession({ ...adyenCheckoutPurchase({ ...started, totalMinor: started.totalMinor! }, "http://localhost/return"),
      capture: "manual", key: `manual-${started.id}` }, CALL);
    assert.ok(manual.ok);
    await w.admin.db.update(cm.checkouts).set({ providerSessionId: manual.value.id }).where(eq(cm.checkouts.id, started.id));
    const completed = w.fake.completeSession(manual.value.id);
    const psp = completed.pspReference;
    assert.equal(await (await w.deliver(w.fake.batch([completed.item]))).text(), "[accepted]");
    assert.deepEqual(await w.backlog(), { pending: 1, retrying: 0, deadLettered: 0 }, "an unprocessed Adyen receipt is backlog");
    assert.equal((await w.drain()).processed, 1);
    const held = await w.checkoutRow();
    assert.equal(held.status, "open");
    assert.equal(held.providerPaymentId, psp);
    assert.equal(await withTx(w.db, (tx) => releaseCheckout(tx, w.orgId, started.id), { orgId: w.orgId }), false, "an authorised checkout keeps its stock hold");
    assert.equal((await w.admin.db.select().from(cm.orders).where(eq(cm.orders.orgId, w.orgId))).length, 0, "authorized is never paid");

    const capture = await w.gateway.capture({ key: "cap-replay", paymentId: psp, amount: { minor: 2_500n, currency: "CAD" } }, CALL);
    assert.ok(capture.ok);
    const amount = { value: 2_500, currency: "CAD" };
    await w.deliver(w.fake.batch([w.fake.notification({ eventCode: "CAPTURE", pspReference: capture.value.chargeId!, originalReference: psp, amount })]));
    assert.deepEqual(await w.backlog(), { pending: 1, retrying: 0, deadLettered: 0 });
    assert.equal((await w.drain()).processed, 1);
    const [order] = await w.admin.db.select().from(cm.orders).where(eq(cm.orders.orgId, w.orgId));
    assert.ok(order, "CAPTURE placed the order");
    assert.equal(order.paymentProvider, "adyen");
    assert.equal(order.providerAccountId, w.route.accountId);
    assert.equal(order.merchantAccountId, w.route.merchantAccountId);
    assert.equal(order.providerSessionId, manual.value.id);
    assert.equal(order.providerPaymentId, psp);
    assert.equal(order.providerAmountTotalMinor, 2_500n);
    assert.equal(order.stripeCheckoutSessionId, null);
    assert.equal(order.stripeAmountTotalMinor, null);
    assert.equal(order.capturedMinor, 2_500n);
    assert.equal(order.financialStatus, "paid");
    assert.equal((await w.checkoutRow()).status, "completed");
    const [sale] = await w.admin.db.select().from(cm.paymentTransactions).where(and(eq(cm.paymentTransactions.orgId, w.orgId), eq(cm.paymentTransactions.orderId, order.id)));
    assert.equal(sale.provider, "adyen");
    assert.equal(sale.stripeObjectId, null);
    assert.equal(sale.providerObjectId, psp);
    assert.equal(sale.amountMinor, 2_500n);

    const refund = await w.gateway.refund({ key: "refund-replay", paymentId: psp, amount: { minor: 1_000n, currency: "CAD" } }, CALL);
    assert.ok(refund.ok);
    const refundAmount = { value: 1_000, currency: "CAD" };
    await w.deliver(w.fake.batch([w.fake.notification({ eventCode: "REFUND", pspReference: refund.value.id, originalReference: psp, amount: refundAmount })]));
    assert.equal((await w.drain()).processed, 1);
    await w.deliver(w.fake.batch([w.fake.notification({ eventCode: "REFUND_FAILED", pspReference: "M000000000000201", originalReference: psp, amount: refundAmount })]));
    assert.equal((await w.drain()).processed, 1);
    const refundRows = await w.admin.db.select().from(cm.refunds).where(eq(cm.refunds.orgId, w.orgId));
    assert.deepEqual(refundRows.map((r) => [r.providerRefundId, r.status, r.paymentProvider, r.stripeRefundId]).sort(),
      [["M000000000000201", "failed", "adyen", null], [refund.value.id, "succeeded", "adyen", null]].sort());
    const [refunded] = await w.admin.db.select().from(cm.orders).where(eq(cm.orders.id, order.id));
    assert.equal(refunded.refundedMinor, 1_000n, "only the succeeded refund counts");
    assert.equal(refunded.financialStatus, "partially_refunded");
    assert.match(refunded.attentionReason ?? "", /Adyen refund M000000000000201 failed/);

    const chargeback = { pspReference: "CB00000000000201", originalReference: psp, amount };
    await w.deliver(w.fake.batch([w.fake.notification({ eventCode: "CHARGEBACK", ...chargeback })]));
    assert.equal((await w.drain()).processed, 1);
    await w.deliver(w.fake.batch([w.fake.notification({ eventCode: "CHARGEBACK_REVERSED", ...chargeback })]));
    assert.deepEqual(await w.backlog(), { pending: 1, retrying: 0, deadLettered: 0 });
    assert.equal((await w.drain()).processed, 1);
    const [dispute] = await w.admin.db.select().from(cm.disputes).where(eq(cm.disputes.orgId, w.orgId));
    assert.equal(dispute.paymentProvider, "adyen");
    assert.equal(dispute.providerDisputeId, "CB00000000000201");
    assert.equal(dispute.providerPaymentId, psp);
    assert.equal(dispute.stripeDisputeId, null);
    assert.equal(dispute.outcome, "won");
    const losses = await w.admin.db.select().from(cm.paymentTransactions).where(and(eq(cm.paymentTransactions.orgId, w.orgId), eq(cm.paymentTransactions.kind, "dispute")));
    assert.equal(losses.length, 1, "the loss is booked once and the reversal books nothing");
    assert.equal(losses[0].provider, "adyen");
    assert.equal(losses[0].stripeObjectId, null);
    const [reviewed] = await w.admin.db.select().from(cm.orders).where(eq(cm.orders.id, order.id));
    assert.match(reviewed.attentionReason ?? "", /Dispute CB00000000000201 outcome changed to won after loss was booked: review and reverse prior dispute loss/);
    assert.match(reviewed.attentionReason ?? "", /Adyen refund M000000000000201 failed/, "the refund review is kept alongside");
    const topics = (await w.admin.db.select({ topic: cm.outbox.topic }).from(cm.outbox).where(eq(cm.outbox.orgId, w.orgId))).map((r) => r.topic);
    assert.ok(topics.includes("disputes/create") && topics.includes("disputes/update"));

    assert.deepEqual(await w.backlog(), { pending: 0, retrying: 0, deadLettered: 0 }, "the drained backlog is empty");
    const receipts = await w.events();
    assert.equal(receipts.length, 6);
    assert.ok(receipts.every((r) => r.processedAt !== null && r.leaseUntil === null && r.terminalDisposition === null));
  });

  test("a receipt whose order does not exist yet retries (parent_missing) and shows as retrying, never processed", async (t) => {
    const w = await adyenPrimaryShop(t);
    await w.deliver(w.fake.batch([w.fake.notification({ eventCode: "REFUND", pspReference: "M000000000000301", originalReference: "P000000000000301", amount: { value: 100, currency: "CAD" } })]));
    const lines: string[] = [];
    t.after(setLogSink((line) => { lines.push(line); }));
    const counts = await w.drain();
    assert.equal(counts.failed, 1);
    assert.deepEqual(await w.backlog(), { pending: 0, retrying: 1, deadLettered: 0 });
    assert.ok(lines.some((l) => l.includes("provider.replay.failed") && l.includes("parent_missing")));
    const [row] = await w.events();
    assert.equal(row.processedAt, null);
    assert.equal(row.attemptCount, 1);
  });
});

describe("7. Adyen start, page, grant, redirect confirmation and sessionResult", () => {
  test("TAX-02 a shop whose prices include tax asks Adyen once for the gross it shows, and the checkout keeps that its prices hold the tax", async (t) => {
    const w = await adyenPrimaryShop(t);
    await w.admin.db.update(cm.shops).set({ pricesIncludeTax: true }).where(eq(cm.shops.orgId, w.orgId));
    assert.equal((await w.page()).status, 200);
    const row = await w.checkoutRow();
    assert.deepEqual([row.taxesIncluded, row.totalMinor, row.taxMinor], [true, 2_500n, 0n]);
    const sessions = w.fake.requests.filter((r) => r.path === "/sessions");
    assert.deepEqual(sessions.map((r) => (r.body as { amount: { value: number; currency: string } }).amount), [{ value: 2_500, currency: "CAD" }]);
  });

  test("disabled express buttons serve card-only Adyen checkout on start and resume", async (t) => {
    const w = await adyenPrimaryShop(t);
    await w.admin.db.insert(cm.shopSettingsRows).values({ orgId: w.orgId, settings: { "checkout.expressButtonsEnabled": "false" } });
    const start = await w.page();
    const row = await w.checkoutRow();
    assert.equal(row.captureMethod, "automatic");
    for (const response of [start, await w.returnPage(`h=${row.checkoutHandle}`)]) {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-security-policy"), checkoutCsp(new Map(), { provider: "adyen", live: false }));
      assert.doesNotMatch(await response.text(), /data-csp-nonce|data-express-wallets/);
    }
  });

  test("manual capture serves the card-only Adyen policy without the express nonce", async (t) => {
    const w = await adyenPrimaryShop(t);
    await w.admin.db.update(cm.shops).set({ captureMethod: "manual" }).where(eq(cm.shops.orgId, w.orgId));
    const response = await w.page();
    assert.equal(response.status, 200);
    assert.equal((await w.checkoutRow()).captureMethod, "manual");
    assert.doesNotMatch(await response.text(), /data-csp-nonce/);
    assert.equal(response.headers.get("content-security-policy"), checkoutCsp(new Map(), { provider: "adyen", live: false }));
  });

  test("start persists the route and session only; the page has Adyen's CSP, the hashed adapter and public fields; grant, confirm and sessionResult follow", async (t) => {
    const w = await adyenPrimaryShop(t);
    const lines: string[] = [];
    t.after(setLogSink((line) => { lines.push(line); }));
    const res = await w.page();
    assert.equal(res.status, 200);
    const html = await res.text();
    const row = await w.checkoutRow();
    assert.equal(row.paymentProvider, "adyen");
    assert.equal(row.providerAccountId, w.route.accountId);
    assert.equal(row.merchantAccountId, w.route.merchantAccountId);
    assert.ok(row.providerSessionId?.startsWith("CS"));
    assert.equal(row.stripeSessionId, null);
    const sessionReq = w.fake.requests.find((r) => r.path === "/sessions")!;
    assert.equal((sessionReq.body as { captureDelayHours?: number }).captureDelayHours, 0, "an auto-capture session captures at authorisation");
    const handle = row.checkoutHandle!;
    assert.match(handle, /^[0-9a-f]{64}$/);
    assert.equal((sessionReq.body as { returnUrl: string }).returnUrl, adyenReturnUrl(w.deps.checkoutOrigin, w.cart.token, handle));
    assert.equal((sessionReq.body as { returnUrl: string }).returnUrl, `${w.deps.checkoutOrigin}/checkouts/cn/${w.cart.token}?h=${handle}`);
    assert.ok(!sessionReq.raw.includes(w.cart.key), "the cart's key never goes to Adyen");
    const session = w.fake.sessions.get(row.providerSessionId!)!;

    const csp = res.headers.get("content-security-policy") ?? "";
    const cspNonce = /data-csp-nonce="([^"]+)"/.exec(html)?.[1];
    assert.ok(cspNonce);
    assert.equal(csp, checkoutCsp(new Map(), { provider: "adyen", live: false, cspNonce }));
    assert.ok(csp.includes(`'nonce-${cspNonce}'`));
    for (const directive of ["script-src", "frame-src", "connect-src"]) {
      const sources = csp.split("; ").find(value => value.startsWith(directive + " "))?.split(" ");
      for (const host of ["https://applepay.cdn-apple.com", "https://pay.google.com", "https://*.paypal.com", "https://*.paypalobjects.com"])
        assert.ok(sources?.includes(host), `${directive} must allow ${host}`);
    }
    assert.ok(!/unsafe-inline|venmo|braintree/.test(csp));
    assert.match(csp, /form-action 'self'/);
    assert.ok(!csp.includes("stripe.com"));
    assert.match(html, new RegExp(`data-provider-src="${providerAdapterUrl("adyen")!.replaceAll(".", "\\.")}"`));
    assert.match(providerAdapterUrl("adyen")!, /providers\/adyen\.[0-9a-f]{12}\.js$/);
    const config = JSON.parse(/data-provider-config="([^"]+)"/.exec(html)![1].replaceAll("&quot;", "\""));
    assert.equal(config.provider, "adyen");
    assert.equal(config.clientKey, w.config.clientKey);
    assert.equal(config.environment, "test");
    assert.equal(config.grantPath, `/checkouts/cn/${w.cart.token}/grant`);
    assert.equal(config.handle, handle, "the page proves its checkout by the handle");
    for (const secret of [w.config.apiKey, w.config.hmacKey, session.sessionData, "pk_test_fake_publishable_key"]) {
      assert.ok(!html.includes(secret), "no API key, HMAC key, session data or Stripe key in the page");
      assert.ok(!lines.join("\n").includes(secret), "nor in the logs");
    }

    const post = (path: string, body: unknown, headers: Record<string, string> = {}) => withOrg(w.orgId, () => w.app.request(`/checkouts/cn/${w.cart.token}/${path}`, {
      method: "POST", headers: { "content-type": "application/json", origin: "http://localhost", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }));
    const grant = await post("grant", { key: w.cart.key, sessionId: row.providerSessionId });
    assert.equal(grant.status, 200);
    assert.equal(grant.headers.get("cache-control"), "no-store");
    const granted = await grant.json() as { sessionId: string; sessionData: string };
    assert.equal(granted.sessionId, row.providerSessionId, "the grant answers the start's own session");
    assert.equal(granted.sessionData, session.sessionData);

    // The shopper returns from a redirect 3DS to Adyen's return address: the token and the handle, no key. The same checkout and session again.
    const sessions = w.fake.sessions.size;
    const back = await w.returnPage(`h=${handle}&sessionId=${row.providerSessionId}&redirectResult=X6XtfGC3%21Y3`);
    assert.equal(back.status, 200);
    assert.equal(back.headers.get("cache-control"), "no-store");
    assert.equal(back.headers.get("referrer-policy"), "no-referrer");
    const backHtml = await back.text();
    assert.ok(backHtml.includes(`data-session-id="${row.providerSessionId}"`) || backHtml.includes(row.providerSessionId!), "the page names its own session");
    assert.equal(w.fake.sessions.size, sessions);
    assert.equal((await w.checkoutRow()).providerSessionId, row.providerSessionId);
    assert.equal((await w.returnPage(`h=${handle}`)).status, 200, "a reload of the return page, its result already taken off the address");
    assert.notEqual((await w.returnPage(`h=${"0".repeat(64)}&redirectResult=x`)).status, 200, "another handle opens nothing");
    assert.notEqual((await w.returnPage(`h=short&redirectResult=x`)).status, 200);
    assert.equal(w.fake.sessions.size, sessions);

    const requests = w.fake.requests.length;
    const h = handle;
    assert.equal((await post("adyen-confirm", { h, sessionId: row.providerSessionId, redirectResult: "r" }, { origin: "https://evil.example" })).status, 403);
    assert.equal((await post("adyen-confirm", { h, sessionId: row.providerSessionId, redirectResult: "r" }, { "content-type": "text/plain" })).status, 415);
    assert.equal((await post("adyen-confirm", { h, sessionId: row.providerSessionId, redirectResult: "x".repeat(17 * 1024) })).status, 413);
    assert.equal((await post("adyen-confirm", { h })).status, 400);
    assert.equal((await post("adyen-confirm", { h, sessionId: row.providerSessionId, redirectResult: "r", sessionResult: "s" })).status, 400);
    assert.equal((await post("adyen-confirm", { h, key: w.cart.key, sessionId: row.providerSessionId, redirectResult: "r" })).status, 400);
    assert.equal((await post("adyen-confirm", { h: "0".repeat(64), sessionId: row.providerSessionId, redirectResult: "r" })).status, 404);
    assert.equal((await post("adyen-confirm", { key: "wrong", sessionId: row.providerSessionId, redirectResult: "r" })).status, 404);
    assert.equal((await post("adyen-confirm", { h, sessionId: "CS_not_this_one", redirectResult: "r" })).status, 404);
    assert.equal(w.fake.requests.length, requests, "nothing reaches Adyen before ownership is proved");

    const confirmed = await post("adyen-confirm", { h, sessionId: row.providerSessionId, redirectResult: "X6XtfGC3!Y3" });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.headers.get("cache-control"), "no-store");
    assert.equal(confirmed.headers.get("referrer-policy"), "no-referrer");
    assert.deepEqual(await confirmed.json(), { state: "pending" }, "the webhook settles, the page only waits");
    const details = w.fake.requests.at(-1)!;
    assert.equal(details.path, "/payments/details");
    assert.match(details.idempotencyKey ?? "", /^adyen-confirm-[0-9a-f]{32}-[0-9a-f]{16}$/);
    assert.ok(!lines.join("\n").includes("X6XtfGC3!Y3"), "the redirect result is not logged");
    const psp = [...w.fake.payments.keys()].at(-1)!;

    // sessionResult: GET /sessions/{id}?sessionResult=, the session's own result only.
    const sessionResult = w.fake.sessionResultOf(row.providerSessionId!)!;
    assert.ok(sessionResult);
    assert.deepEqual(await (await post("adyen-confirm", { h, sessionId: row.providerSessionId, sessionResult })).json(), { state: "pending" });
    const statusReq = w.fake.requests.at(-1)!;
    assert.equal(statusReq.path, `/sessions/${row.providerSessionId}?sessionResult=${encodeURIComponent(sessionResult)}`);
    const status = await w.gateway.retrieveSessionStatus(adyenSessionStatusRef(row.providerSessionId!, sessionResult), CALL);
    assert.ok(status.ok, "the session's own result is accepted");
    assert.equal(status.value.state, "paid");
    const wrong = await w.gateway.retrieveSessionStatus(adyenSessionStatusRef(row.providerSessionId!, "not-the-result"), CALL);
    assert.ok(!wrong.ok, "another result is refused by Adyen");
    const missing = await w.gateway.retrieveSessionStatus(row.providerSessionId!, CALL);
    assert.ok(!missing.ok, "v71 needs the result");
    assert.throws(() => adyenSessionStatusRef(row.providerSessionId!, "bad result\n"));
    const refused = await post("adyen-confirm", { h, sessionId: row.providerSessionId, sessionResult: "not-the-result" });
    assert.equal(refused.status, 409);

    const preWebhookStatus = await withOrg(w.orgId, () => w.app.request(`/orders/status?checkout_handle=${handle}`));
    assert.equal(preWebhookStatus.status, 200, "open Adyen checkout awaiting webhook reports processing instead of 404");
    assert.deepEqual(await preWebhookStatus.json(), { state: "processing" });
    // The signed AUTHORISATION of the auto-capture session is paid: the worker places the order with no Stripe identity.
    await w.deliver(w.fake.batch([w.fake.authorisation(psp)]));
    assert.equal((await w.drain()).processed, 1);
    const [order] = await w.admin.db.select().from(cm.orders).where(eq(cm.orders.orgId, w.orgId));
    assert.equal(order.providerPaymentId, psp);
    assert.equal(order.providerSessionId, row.providerSessionId);
    assert.equal(order.stripeCheckoutSessionId, null);
    assert.equal(order.financialStatus, "paid");
    assert.equal(order.email?.toLowerCase(), "buyer@example.com");

    // Back on the return address after the webhook completed the checkout: on to the order's confirmation, still without the cart's key.
    const after = await w.returnPage(`h=${handle}&sessionId=${row.providerSessionId}&sessionResult=${encodeURIComponent(sessionResult)}`);
    assert.equal(after.status, 303);
    const thanks = after.headers.get("location") ?? "";
    assert.equal(thanks, `${w.deps.checkoutOrigin}/orders/thanks?checkout_handle=${handle}`, "the confirmation is keyed by the handle");
    assert.ok(!thanks.includes(w.cart.key));
    const open = (path: string) => withOrg(w.orgId, () => w.app.request(path));
    const thanksPage = await open(`/orders/thanks?checkout_handle=${handle}`);
    assert.equal(thanksPage.status, 200, "the order confirmation opens");
    assert.match(await thanksPage.text(), new RegExp(String(order.number)));
    assert.deepEqual(await (await open(`/orders/status?checkout_handle=${handle}`)).json(), { state: "ready", orderNumber: order.number });
    assert.equal((await open(`/orders/thanks?checkout_handle=${"0".repeat(64)}`)).status, 404, "another handle opens nothing");
    assert.equal((await open(`/orders/thanks?checkout_handle=${handle}&session_id=cs_x`)).status, 404, "never two keys");
    assert.equal((await open(`/orders/thanks?session_id=${row.providerSessionId}`)).status, 404, "Adyen's own session id is no receipt key");
  });

  test("the cart's secret key never appears in any request sent to Adyen: session, grant, 3DS return, confirm, capture, refund and MIT", async (t) => {
    const w = await adyenPrimaryShop(t);
    const key = w.cart.key;
    const forms = [key, encodeURIComponent(key), createHash("sha256").update(key).digest("hex")];
    assert.equal((await w.page()).status, 200);
    const row = await w.checkoutRow();
    const handle = row.checkoutHandle!;
    const post = (path: string, body: unknown) => withOrg(w.orgId, () => w.app.request(`/checkouts/cn/${w.cart.token}/${path}`, {
      method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify(body) }));
    assert.equal((await post("grant", { key, sessionId: row.providerSessionId })).status, 200, "the page opened from the cart link");
    assert.equal((await post("grant", { h: handle, sessionId: row.providerSessionId })).status, 200, "the page opened from Adyen's return");
    assert.equal((await w.returnPage(`h=${handle}&sessionId=${row.providerSessionId}&redirectResult=X6XtfGC3%21Y3`)).status, 200);
    assert.equal((await post("adyen-confirm", { h: handle, sessionId: row.providerSessionId, redirectResult: "X6XtfGC3!Y3" })).status, 200);
    const sessionResult = w.fake.sessionResultOf(row.providerSessionId!)!;
    assert.equal((await post("adyen-confirm", { h: handle, sessionId: row.providerSessionId, sessionResult })).status, 200);
    const psp = [...w.fake.payments.keys()].at(-1)!;
    await w.deliver(w.fake.batch([w.fake.authorisation(psp)]));
    await w.drain();
    // Capture and refund on a manual-capture authorisation, a refund of the paid order, and a merchant-initiated renewal on a stored method.
    const manual = await authorised(w);
    assert.ok((await w.gateway.capture({ key: "cap-leak", paymentId: manual.psp, amount: { minor: 10_000n, currency: "EUR" } }, CALL)).ok);
    assert.ok((await w.gateway.refund({ key: "refund-leak", paymentId: manual.psp, amount: { minor: 500n, currency: "EUR" } }, CALL)).ok);
    const token = w.fake.storeToken("shopper-leak", "method-leak");
    assert.ok((await w.gateway.chargeMit({ key: "mit-leak", checkoutId: row.id, amount: { minor: 900n, currency: "CAD" }, cycleId: randomUUID(), snapshotId: randomUUID(),
      attemptNumber: 0, claimFence: 1, vault: { customerId: token.shopperReference, methodId: token.storedPaymentMethodId, mandateRef: null, networkTxId: null, schemeRef: null, consentId: randomUUID() } }, CALL)).ok);

    const paths = new Set(w.fake.requests.map((r) => r.path.replace(/\/payments\/[^/]+\//, "/payments/{psp}/").replace(/\?.*$/, "").replace(/\/sessions\/.+$/, "/sessions/{id}")));
    for (const expected of ["/sessions", "/sessions/{id}", "/payments/details", "/payments/{psp}/captures", "/payments/{psp}/refunds", "/payments"]) assert.ok(paths.has(expected), expected);
    assert.ok(w.fake.requests.filter((r) => r.path === "/sessions").length >= 3, "the start and both grants");
    for (const r of w.fake.requests) {
      const wire = [r.url, JSON.stringify(r.headers), r.raw].join("\n");
      for (const form of forms) assert.ok(!wire.includes(form), `${r.method} ${r.path} carries the cart key`);
    }
  });

  test("an Adyen-primary shop without Adyen settings refuses before any session is made", async (t) => {
    const w = await adyenPrimaryShop(t);
    const unconfigured = testApp(w.db, { ...w.deps, adyen: () => undefined });
    const res = await withOrg(w.orgId, () => unconfigured.request(`/checkouts/cn/${w.cart.token}?key=${encodeURIComponent(w.cart.key)}`));
    assert.notEqual(res.status, 200);
    assert.equal(w.fake.requests.filter((r) => r.path === "/sessions").length, 0);
    assert.equal((await w.checkoutRow())?.providerSessionId ?? null, null);
  });
});

/**
 * The production app (src/server.ts createShopApp: routeRequest, then withShop) on the restricted NOSUPERUSER NOBYPASSRLS role under forced RLS, with
 * no outer withOrg: only the router binds a shop. An Adyen-primary shop on a.shop.test and a Stripe shop on s.shop.test, each on its verified domain.
 */
async function productionShops(t: TestContext) {
  const w = await world(t, { merchantCurrency: "CAD" });
  await w.admin.db.update(cm.shops).set({ defaultPaymentProvider: "adyen", defaultPaymentAccountId: w.route.accountId }).where(eq(cm.shops.orgId, w.orgId));
  const stripeShop = await seedShop(w.admin.db);
  await w.admin.db.insert(cm.shopSettingsRows).values({ orgId: stripeShop.orgId, settings: { "stripe.publishableKey": "pk_test_fixture" } });
  await w.admin.pool.query("delete from base.cm__domains where host in ('a.shop.test', 's.shop.test')");
  await w.admin.pool.query("insert into base.cm__domains (host, org_id, verified) values ('a.shop.test', $1, true), ('s.shop.test', $2, true)", [w.orgId, stripeShop.orgId]);
  t.after(() => w.admin.pool.query("delete from base.cm__domains where host in ('a.shop.test', 's.shop.test')"));
  const stripe = new FakeStripe();
  const app = await createShopApp(w.db, { env: {}, forShop(orgId, checkout) {
    if (orgId === w.orgId) {
      checkout.adyenPrimary = true;
      checkout.adyen = () => w.config;
      checkout.registry = (o) => paymentGatewayRegistry(o, [w.gateway]);
    } else checkout.stripe = stripe;
  } });
  const delivery = { address1: "1 Main St", city: "Toronto", province: "ON", country: "CA", zip: "M5V 1A1" };
  const adyenCart = await newCart(w.shop, [{ variant: w.shop.B, quantity: 2 }], [], "buyer@example.com", delivery);
  const stripeCart = await newCart(stripeShop, [{ variant: stripeShop.B, quantity: 1 }], [], "buyer@example.com");
  const get = (host: string, path: string) => app.request(`https://${host}${path}`);
  const post = (host: string, path: string, body: unknown, headers: Record<string, string> = {}) => app.request(`https://${host}${path}`, {
    method: "POST", headers: { "content-type": "application/json", origin: `https://${host}`, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const checkoutOf = async (orgId: string, cartId: string) => {
    const [row] = await w.admin.db.select().from(cm.checkouts).where(and(eq(cm.checkouts.orgId, orgId), eq(cm.checkouts.cartId, cartId), eq(cm.checkouts.status, "open")));
    return row;
  };
  return { ...w, stripeShop, stripe, app, adyenCart, stripeCart, get, post, checkoutOf };
}

describe("8. the production router binds the grant and the Adyen return to their shop under forced RLS (no outer withOrg)", () => {
  test("GET page by key, POST /grant by key and by handle, the handle return page and POST /adyen-confirm; Stripe's key grant; cross-shop 404", async (t) => {
    const w = await productionShops(t);
    // The app's own connection, with no shop bound, sees no tenant row: only the router's binding can open the cart.
    const unbound = await w.db.execute(sql`select count(*)::int as n from base.cm__carts`);
    assert.equal((unbound.rows[0] as { n: number }).n, 0);
    const A = "a.shop.test", S = "s.shop.test";
    const { token, key } = w.adyenCart;

    // The Adyen page by the cart's key.
    const page = await w.get(A, `/checkouts/cn/${token}?key=${encodeURIComponent(key)}`);
    assert.equal(page.status, 200, await page.clone().text().then((x) => x.slice(0, 300)));
    await page.arrayBuffer();
    const row = await w.checkoutOf(w.orgId, w.adyenCart.id);
    assert.equal(row.paymentProvider, "adyen");
    const sessionId = row.providerSessionId!, h = row.checkoutHandle!;
    assert.match(h, /^[0-9a-f]{64}$/);
    const sessionData = w.fake.sessions.get(sessionId)!.sessionData;

    // POST /grant with { key } and with { h }: same-origin JSON, no-store, no-referrer, the start's own session.
    for (const proof of [{ key }, { h }]) {
      const grant = await w.post(A, `/checkouts/cn/${token}/grant`, { ...proof, sessionId });
      assert.equal(grant.status, 200, JSON.stringify(proof));
      assert.equal(grant.headers.get("cache-control"), "no-store");
      assert.equal(grant.headers.get("referrer-policy"), "no-referrer");
      const body = await grant.json() as { provider: string; sessionId: string; sessionData: string };
      assert.deepEqual([body.provider, body.sessionId, body.sessionData], ["adyen", sessionId, sessionData]);
    }
    const grantPath = `/checkouts/cn/${token}/grant`;
    assert.equal((await w.post(A, grantPath, { h, sessionId }, { origin: "https://evil.example" })).status, 403);
    assert.equal((await w.post(A, grantPath, { h, sessionId }, { "content-type": "text/plain" })).status, 415);
    assert.equal((await w.post(A, grantPath, { h, sessionId, pad: "x".repeat(5 * 1024) })).status, 413);
    assert.equal((await w.post(A, grantPath, { h, key, sessionId })).status, 400);
    assert.equal((await w.post(A, grantPath, { h, sessionId: "CS_other" })).status, 404);

    // Adyen's return address: token and handle, no key, through the router's handle lookup.
    const back = await w.get(A, `/checkouts/cn/${token}?h=${h}&sessionId=${sessionId}&redirectResult=X6XtfGC3%21Y3`);
    assert.equal(back.status, 200);
    assert.equal(back.headers.get("cache-control"), "no-store");
    assert.equal(back.headers.get("referrer-policy"), "no-referrer");
    await back.arrayBuffer();

    // POST /adyen-confirm with { h }.
    const confirmPath = `/checkouts/cn/${token}/adyen-confirm`;
    const requests = w.fake.requests.length;
    assert.equal((await w.post(A, confirmPath, { h, sessionId, redirectResult: "r" }, { origin: "https://evil.example" })).status, 403);
    assert.equal((await w.post(A, confirmPath, { h, sessionId, redirectResult: "r" }, { "content-type": "text/plain" })).status, 415);
    assert.equal((await w.post(A, confirmPath, { h, sessionId, redirectResult: "x".repeat(17 * 1024) })).status, 413);
    assert.equal((await w.post(A, confirmPath, { h: "0".repeat(64), sessionId, redirectResult: "r" })).status, 404);
    assert.equal(w.fake.requests.length, requests, "nothing reaches Adyen before ownership is proved");
    const confirmed = await w.post(A, confirmPath, { h, sessionId, redirectResult: "X6XtfGC3!Y3" });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.headers.get("cache-control"), "no-store");
    assert.equal(confirmed.headers.get("referrer-policy"), "no-referrer");
    assert.deepEqual(await confirmed.json(), { state: "pending" });
    assert.equal(w.fake.requests.at(-1)!.path, "/payments/details");

    // The Stripe shop: its page and its { key } grant through the same router.
    const stripePage = await w.get(S, `/checkouts/cn/${w.stripeCart.token}?key=${encodeURIComponent(w.stripeCart.key)}`);
    assert.equal(stripePage.status, 200);
    await stripePage.arrayBuffer();
    const stripeRow = await w.checkoutOf(w.stripeShop.orgId, w.stripeCart.id);
    assert.ok(stripeRow.stripeSessionId?.startsWith("cs_"));
    const stripeGrant = await w.post(S, `/checkouts/cn/${w.stripeCart.token}/grant`, { key: w.stripeCart.key, sessionId: stripeRow.stripeSessionId });
    assert.equal(stripeGrant.status, 200);
    assert.equal(stripeGrant.headers.get("cache-control"), "no-store");
    assert.equal((await stripeGrant.json() as { provider: string }).provider, "stripe");

    // Cross-tenant: each shop's token, key or handle on the other shop's verified domain fails closed with 404, and reads nothing.
    const before = w.fake.requests.length;
    assert.equal((await w.get(S, `/checkouts/cn/${token}?key=${encodeURIComponent(key)}`)).status, 404);
    assert.equal((await w.get(S, `/checkouts/cn/${token}?h=${h}`)).status, 404);
    assert.equal((await w.post(S, grantPath, { key, sessionId })).status, 404);
    assert.equal((await w.post(S, grantPath, { h, sessionId })).status, 404);
    assert.equal((await w.post(S, confirmPath, { h, sessionId, redirectResult: "r" })).status, 404);
    assert.equal((await w.post(A, `/checkouts/cn/${w.stripeCart.token}/grant`, { key: w.stripeCart.key, sessionId: stripeRow.stripeSessionId })).status, 404);
    assert.equal((await w.get(A, `/checkouts/cn/${w.stripeCart.token}?key=${encodeURIComponent(w.stripeCart.key)}`)).status, 404);
    assert.equal(w.fake.requests.length, before);
    // An unknown suffix is still no route.
    assert.equal((await w.post(A, `/checkouts/cn/${token}/other`, { key, sessionId })).status, 404);
  });

  test("N1: a page link with both ?key= and ?h= is refused 400, on the production router and on the shop's routes", async (t) => {
    const w = await productionShops(t);
    const { token, key } = w.adyenCart;
    assert.equal((await w.get("a.shop.test", `/checkouts/cn/${token}?key=${encodeURIComponent(key)}`)).status, 200);
    const { checkoutHandle: h } = await w.checkoutOf(w.orgId, w.adyenCart.id);
    const sessions = w.fake.sessions.size;
    const both = await w.get("a.shop.test", `/checkouts/cn/${token}?key=${encodeURIComponent(key)}&h=${h}`);
    assert.equal(both.status, 400);
    assert.equal(both.headers.get("cache-control"), "no-store");
    assert.equal(both.headers.get("referrer-policy"), "no-referrer");
    const routes = testApp(w.db, fakeDeps(new FakeStripe(), { adyen: () => w.config, adyenPrimary: true, registry: (o) => paymentGatewayRegistry(o, [w.gateway]) }));
    assert.equal((await withOrg(w.orgId, () => routes.request(`/checkouts/cn/${token}?key=${encodeURIComponent(key)}&h=${h}`))).status, 400);
    assert.equal((await withOrg(w.orgId, () => routes.request(`/checkouts/cn/${token}?key=&h=`))).status, 400, "empty values are still two proofs");
    assert.equal(w.fake.sessions.size, sessions, "no session is made for a refused link");
  });

  test("N2: a Stripe checkout's handle opens nothing: /grant, /orders/thanks and /orders/status answer 404", async (t) => {
    const w = await productionShops(t);
    const S = "s.shop.test";
    assert.equal((await w.get(S, `/checkouts/cn/${w.stripeCart.token}?key=${encodeURIComponent(w.stripeCart.key)}`)).status, 200);
    const row = await w.checkoutOf(w.stripeShop.orgId, w.stripeCart.id);
    // Give the Stripe checkout a handle, as if one had been minted for it: only an Adyen checkout's handle is a proof or a receipt key.
    const h = randomBytes(32).toString("hex");
    await w.admin.db.update(cm.checkouts).set({ checkoutHandle: h }).where(eq(cm.checkouts.id, row.id));
    const grant = await w.post(S, `/checkouts/cn/${w.stripeCart.token}/grant`, { h, sessionId: row.stripeSessionId });
    assert.equal(grant.status, 404);
    assert.equal((await w.get(S, `/orders/thanks?checkout_handle=${h}`)).status, 404);
    assert.equal((await w.get(S, `/orders/status?checkout_handle=${h}`)).status, 404);
    // And on the shop's own routes, bound to the shop.
    const routes = testApp(w.db, fakeDeps(w.stripe));
    const bound = (path: string, init?: RequestInit) => withOrg(w.stripeShop.orgId, () => routes.request(path, init));
    assert.equal((await bound(`/checkouts/cn/${w.stripeCart.token}/grant`, { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" },
      body: JSON.stringify({ h, sessionId: row.stripeSessionId }) })).status, 404);
    assert.equal((await bound(`/orders/thanks?checkout_handle=${h}`)).status, 404);
    assert.equal((await bound(`/orders/status?checkout_handle=${h}`)).status, 404);
    // The Stripe session id still opens its own pages: the handle is what is refused.
    assert.notEqual((await w.get(S, `/orders/status?session_id=${row.stripeSessionId}`)).status, 404);
  });
});

describe("Adyen DisputeService v30", () => {
  const p = { disputeId: "PSP0000000000D1", key: "evidence:dispute:a1", shippingTrackingNumber: "TK123" };
  test("supplies each digest once, includes text as a PDF and reconciles a lost final answer without resubmission", async t => {
    const { fake, gateway } = await world(t);
    fake.seedDispute(p.disputeId);
    const bytes = Buffer.from("%PDF-document");
    const file = { filename: "proof.pdf", mimeType: "application/pdf" as const, bytes };
    const input = { ...p, attachments: [{ ...file, field: "receipt" as const }, { ...file, field: "shipping_documentation" as const }] };
    fake.faults.push({ path: /defendDispute$/, fault: { hangMs: 600 } });
    const result = await gateway.submitEvidence(input, { ...CALL, timeoutMs: 300 });
    assert.equal(result.ok, false);
    assert.ok((await gateway.submitEvidence({ ...input, reconcile: true }, CALL)).ok);
    assert.deepEqual(fake.requests.map(r => r.url), ["retrieveApplicableDefenseReasons", "supplyDefenseDocument", "supplyDefenseDocument",
      "defendDispute", "retrieveApplicableDefenseReasons"].map(action => "/ca/services/DisputeService/v30/" + action));
    const documents = fake.disputes.get(p.disputeId)!.documents;
    assert.equal(documents.size, 2);
    assert.equal(documents.get(bytes.toString("base64")), "TIDorInvoice");
    const summary = [...documents.keys()].find(content => documents.get(content) === "DefenseMaterial");
    assert.ok(summary && Buffer.from(summary, "base64").includes(Buffer.from("TK123").toString("hex")));
    assert.ok([...documents.keys()].every(content => Buffer.from(content, "base64").toString().startsWith("%PDF-")));
  });

  test("expired and reconcile-only refuse without uploads, already defended succeeds only on reconciliation", async t => {
    const { fake, gateway } = await world(t);
    for (const status of ["open", "expired", "defended"] as const) {
      fake.seedDispute(p.disputeId, status);
      const response = await gateway.submitEvidence({ ...p, reconcileOnly: status === "open" }, CALL);
      assert.deepEqual(response, { ok: false, error: { kind: "provider", code: status === "defended" ? "conflict" : "invalid", unknown: false } });
    }
    assert.ok((await gateway.submitEvidence({ ...p, reconcile: true }, CALL)).ok);
    assert.ok(fake.requests.every(r => r.path.endsWith("/retrieveApplicableDefenseReasons")));
  });

  test("in-flight conflicts stay unknown and a fresh attempt cannot submit documents from a saved draft", async t => {
    const { fake, gateway } = await world(t);
    fake.seedDispute(p.disputeId);
    fake.faults.push({ path: /supplyDefenseDocument$/, fault: { status: 422, body: { errorCode: "704" } } });
    assert.deepEqual(await gateway.submitEvidence(p, CALL), { ok: false, error: { kind: "provider", code: "conflict", unknown: true } });
    fake.faults.push({ path: /defendDispute$/, fault: { status: 409 } });
    assert.deepEqual(await gateway.submitEvidence(p, CALL), { ok: false, error: { kind: "provider", code: "conflict", unknown: true } });
    assert.deepEqual(await gateway.submitEvidence({ ...p, key: "another" }, CALL), { ok: false, error: { kind: "provider", code: "saved_draft", unknown: false } });
    assert.ok((await gateway.submitEvidence({ ...p, reconcile: true }, CALL)).ok);
    assert.equal(fake.disputes.get(p.disputeId)!.documents.size, 1);
  });

  test("text-only defense reuses persisted documents on a 503, with definitive refusal on 422", async t => {
    const { fake, gateway } = await world(t);
    fake.seedDispute(p.disputeId);
    fake.faults.push({ path: /supplyDefenseDocument$/, fault: { status: 422 } });
    assert.deepEqual(await gateway.submitEvidence(p, CALL), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
    const saved = new Map<string, string>();
    const input = { ...p, key: "evidence:dispute:a2", persistFile: async (key: string, sha: string, upload: () => Promise<string>) => {
      assert.equal(key, "evidence_file:dispute:a2:0");
      assert.match(sha, /^[0-9a-f]{64}$/);
      if (!saved.has(sha)) saved.set(sha, await upload());
      return saved.get(sha)!;
    } };
    fake.faults.push({ path: /defendDispute$/, fault: { status: 503 } });
    assert.deepEqual(await gateway.submitEvidence(input, CALL), { ok: false, error: { kind: "retryable", code: "unavailable", outcome: "unknown" } });
    assert.ok((await gateway.submitEvidence({ ...input, reconcile: true }, CALL)).ok);
    assert.equal(fake.requests.filter(r => r.path.endsWith("supplyDefenseDocument")).length, 2);
    assert.equal(fake.disputes.get(p.disputeId)!.status, "defended");
  });
});
