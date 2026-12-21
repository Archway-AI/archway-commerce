import assert from "node:assert/strict";
import { test } from "node:test";
import type { StripePort } from "../checkout/stripe.ts";
import { FakeStripe } from "../checkout/test-support.ts";
import type { Route } from "./port.ts";
import { StripeGatewayAdapter } from "./stripe-adapter.ts";

const route: Route = { paymentProvider: "stripe", orgId: "org", accountId: "parent", merchantAccountId: "child", live: false };
const options = { timeoutMs: 5000, retries: 0 } as const;
const write = { paymentId: "pi_1", key: "capture-1" };
const capture = { ...write, amount: { minor: 500n, currency: "USD" } };
const intent = { id: "pi_1", status: "succeeded", amount: 500, amountReceived: 500, currency: "usd", chargeId: "ch_1", livemode: false, metadata: { org_id: route.orgId, checkout_id: "co_1" } };

const authorized = {
  id: intent.id, status: "requires_capture", livemode: false, metadata: intent.metadata,
  customer: null, payment_method: null, latest_charge: null, last_payment_error: null,
};

function gateway(overrides: Partial<StripePort>, live = false) {
  return new StripeGatewayAdapter({ ...route, live }, Object.assign(new FakeStripe(), { retrievePaymentIntent: async () => authorized }, overrides), {});
}

test("Stripe captures full and partial authorizations once, using Stripe currency units and the caller's key", async () => {
  for (const [currency, minor, wire, status, state] of [
    ["USD", 500n, 500, "succeeded", "paid"], ["ISK", 3n, 300, "processing", "processing"],
  ] as const) {
    const calls: unknown[] = [];
    const adapter = gateway({
      async capturePaymentIntent(id, params, key, o) {
        calls.push([id, params, key, o.retries, o.timeoutMs > 0 && o.timeoutMs <= options.timeoutMs]);
        return { ...intent, currency: currency.toLowerCase(), amountReceived: wire, status };
      },
    });
    const amount = { minor, currency };
    assert.equal(adapter.capabilities.supportsManualCapture, true);
    assert.deepEqual(await adapter.capture({ ...write, amount }, options), {
      ok: true, value: { paymentId: write.paymentId, amount, state, chargeId: "ch_1", checkoutId: "co_1", sessionId: null },
    });
    assert.deepEqual(calls, [["pi_1", { amount_to_capture: wire }, "capture-1", 0, true]]);
  }
});

test("Stripe void returns the canceled authorization and preserves the operation key", async () => {
  const calls: unknown[] = [];
  const adapter = gateway({ async cancelPaymentIntent(id, key, o) {
    calls.push([id, key, o.retries]);
    return { ...intent, status: "canceled", amountReceived: 0 };
  } });
  assert.deepEqual(await adapter.void({ ...write, key: "void-1" }, options), {
    ok: true, value: { paymentId: write.paymentId, amount: capture.amount, state: "voided", chargeId: "ch_1", checkoutId: "co_1", sessionId: null },
  });
  assert.deepEqual(calls, [["pi_1", "void-1", 0]]);
});

test("invalid writes and disabled live payments never dispatch", async () => {
  let calls = 0;
  const unexpected = async () => { calls++; return intent; };
  const port = { capturePaymentIntent: unexpected, cancelPaymentIntent: unexpected };
  const adapter = gateway(port);
  const invalid = { ok: false, error: { kind: "provider", code: "invalid", unknown: false } };
  for (const input of [{ ...capture, key: " " }, { ...capture, paymentId: "" }]) {
    assert.deepEqual(await adapter.capture(input, options), invalid);
    assert.deepEqual(await adapter.void(input, options), invalid);
  }
  for (const minor of [0n, -1n, 9007199254740992n]) {
    assert.deepEqual(await adapter.capture({ ...write, amount: { minor, currency: "USD" } }, options), invalid);
  }
  const live = gateway(port, true);
  const disabled = { ok: false, error: { kind: "provider", code: "configuration", unknown: false } };
  assert.deepEqual(await live.capture(capture, options), disabled);
  assert.deepEqual(await live.void(write, options), disabled);
  assert.equal(calls, 0);
});

test("Stripe capture and void classify provider failures without retrying writes", async () => {
  for (const [type, error] of [
    ["StripeCardError", { kind: "decline", code: "funds", final: true }],
    ["StripeConnectionError", { kind: "retryable", code: "timeout", outcome: "unknown" }],
  ] as const) {
    let calls = 0;
    const fail = async () => { calls++; throw { type, decline_code: "insufficient_funds" }; };
    const adapter = gateway({ capturePaymentIntent: fail, cancelPaymentIntent: fail });
    assert.deepEqual(await adapter.capture(capture, options), { ok: false, error });
    assert.deepEqual(await adapter.void(write, options), { ok: false, error });
    assert.equal(calls, 2);
  }
});

const malformed = { ok: false, error: { kind: "provider", code: "malformed", unknown: true } };

test("Stripe refuses a foreign intent before capture or void", async () => {
  let writes = 0;
  const writeIntent = async () => { writes++; return intent; };
  const adapter = gateway({
    retrievePaymentIntent: async () => ({ ...authorized, metadata: { ...intent.metadata, org_id: "other" } }),
    capturePaymentIntent: writeIntent, cancelPaymentIntent: writeIntent,
  });
  const invalid = { ok: false, error: { kind: "provider", code: "invalid", unknown: false } };
  assert.deepEqual(await adapter.capture(capture, options), invalid);
  assert.deepEqual(await adapter.void(write, options), invalid);
  assert.equal(writes, 0);
});

test("Stripe capture and void reject receipts outside the route or without a checkout", async () => {
  const patches: { livemode?: boolean; metadata?: Record<string, string> }[] = [
    { livemode: true },
    { metadata: { ...intent.metadata, org_id: "other" } },
    { metadata: { checkout_id: "co_1" } },
    { metadata: { org_id: route.orgId } },
    { metadata: { ...intent.metadata, checkout_id: " " } },
    { metadata: { ...intent.metadata, checkout_id: "co_other" } },
  ];
  for (const patch of patches) {
    const adapter = gateway({
      capturePaymentIntent: async () => ({ ...intent, ...patch }),
      cancelPaymentIntent: async () => ({ ...intent, ...patch, status: "canceled", amountReceived: 0 }),
    });
    assert.deepEqual(await adapter.capture(capture, options), malformed);
    assert.deepEqual(await adapter.void(write, options), malformed);
  }
});

test("Stripe treats unparseable amounts on completed voids as uncertain", async () => {
  for (const patch of [{ currency: "bogus" }, { currency: "isk", amount: 501 }, { amount: NaN }]) {
    const adapter = gateway({ cancelPaymentIntent: async () => ({ ...intent, ...patch, status: "canceled", amountReceived: 0 }) });
    assert.deepEqual(await adapter.void(write, options), malformed);
  }
});

test("Stripe rejects inconsistent capture and cancel receipts", async () => {
  for (const patch of [{ id: "pi_other" }, { currency: "eur" }, { amountReceived: 499 }, { amount: 600, amountReceived: 501 }, { amountReceived: NaN }, { status: "unknown" }]) {
    const adapter = gateway({ capturePaymentIntent: async () => ({ ...intent, ...patch }) });
    assert.deepEqual(await adapter.capture(capture, options), malformed);
  }
  for (const response of [intent, { ...intent, id: "pi_other", status: "canceled" }]) {
    assert.deepEqual(await gateway({ cancelPaymentIntent: async () => response }).void(write, options), malformed);
  }
});

test("Stripe reconciles the original intent, its UTC cutoff, final capture and release", async () => {
  const base = { ...authorized, amount: 500, amount_capturable: 500, currency: "usd", amount_received: 0, created: 1800000000 };
  const read = (patch: Partial<typeof base> & { capture_before?: number }) =>
    gateway({ retrievePaymentIntent: async () => ({ ...base, ...patch }) }).retrievePayment(write.paymentId, options);
  for (const capture_before of [undefined, 1800010000]) {
    const auth = await read({ capture_before });
    assert.ok(auth.ok);
    assert.equal(auth.value.state, "authorized");
    assert.equal(auth.value.authorizationExpiresAt?.getTime(), (capture_before ?? 1800432000) * 1000);
    assert.deepEqual(auth.value.amount, capture.amount);
  }
  assert.deepEqual(await read({ amount_capturable: 499 }), malformed);
  assert.deepEqual(await read({ status: "succeeded", amount_received: 400, amount_capturable: 100 }), malformed);
  const paid = await read({ status: "succeeded", amount_received: 400, amount_capturable: 0 });
  assert.ok(paid.ok);
  assert.deepEqual([paid.value.state, paid.value.amount.minor], ["paid", 400n]);
  const canceled = await read({ status: "canceled", amount_capturable: 0 });
  assert.ok(canceled.ok);
  assert.deepEqual([canceled.value.state, canceled.value.amount.minor], ["voided", 500n]);
  assert.deepEqual(await read({ status: "canceled", amount_received: 100 }), malformed);
});

test("Stripe refuses stale, wrong-currency and insufficient authorizations before capture", async () => {
  let writes = 0;
  for (const patch of [{ status: "succeeded" }, { currency: "cad" }, { amount_capturable: 499 }]) {
    const adapter = gateway({
      retrievePaymentIntent: async () => ({ ...authorized, ...patch }),
      capturePaymentIntent: async () => { writes++; return intent; },
    });
    assert.deepEqual(await adapter.capture(capture, options), malformed);
  }
  assert.equal(writes, 0);
});
