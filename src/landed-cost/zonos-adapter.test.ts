import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeZonos } from "./fake-zonos.ts";
import {
  evaluateLandedCostGate, landedCostHoldHandle, validateLandedCostOperationUpdate, validateWaiveAudit, WAIVE_AUDIT_FIELDS,
  type GateRefund, type LandedCostGateState, type LandedCostOperationRow,
} from "./gate.ts";
import {
  assertNoDoubleTaxation, assertRequoteAllowedOnFrozenCheckout, computeLandedCostOrderTotal, landedCostFingerprint, landedCostModeAtPrepare,
  landedCostQuoteUsable, LandedCostInvariantError, noneLandedCost, planLandedCostRefund,
  type LandedCostCommitRequest, type LandedCostComponents, type LandedCostQuoteInput, type LandedCostRefundPolicy, type LandedCostRefundSituation,
} from "./port.ts";
import { zonosLandedCost, ZONOS_ENDPOINT } from "./zonos-adapter.ts";

const o = { timeoutMs: 2000, retries: 0 } as const;
const stringify = (value: unknown) => JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
const zero: LandedCostComponents = { dutyMinor: 0n, importTaxMinor: 0n, customsFeeMinor: 0n };

/** A deterministic PRNG so the property-style loops replay identically. */
function prng(seed: number) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0; return s; };
}
const bigintBelow = (next: () => number, max: bigint) => (BigInt(next()) * BigInt(next()) * BigInt(next())) % max;

function cart(overrides: Partial<LandedCostQuoteInput> = {}): LandedCostQuoteInput {
  return {
    key: "quote-key-1", scope: "checkout:chk_1", currency: "GBP", shipFromCountry: "US",
    destination: { country: "GB", region: "ENG", postalCode: "SW1A 1AA" },
    lines: [
      { lineId: "line_a", variantId: "var_a", quantity: 2, unitValueMinor: 2500n, hsCode: "6109.10", countryOfOrigin: "PT", weightGrams: 180, description: "Cotton T-shirt" },
      { lineId: "line_b", variantId: "var_b", quantity: 1, unitValueMinor: 19999n, hsCode: "8517.62", countryOfOrigin: "CN", weightGrams: 420, description: "Router" },
    ],
    shippingMinor: 1500n, discountMinor: 0n, incoterm: "DDP",
    ...overrides,
  };
}

function setup(options: { token?: string; adapterToken?: string } = {}) {
  const fake = new FakeZonos(options.token ?? "zonos-secret-credential-123");
  const zonos = zonosLandedCost({ credentialToken: options.adapterToken ?? fake.credentialToken, environment: "sandbox", transport: fake.transport, now: () => fake.now });
  return { fake, zonos };
}

// ---- I-B1 -------------------------------------------------------------------------------------------------------------------------------

test("I-B1: a DDP checkout carries no domestic tax and tax_mode none; a DDP order carries tax_minor 0", () => {
  assertNoDoubleTaxation({ landedCostMode: "ddp", taxMinor: 0n, taxMode: "none", dutyMinor: 600n, importTaxMinor: 5120n, customsFeeMinor: 250n });
  assertNoDoubleTaxation({ landedCostMode: "ddp", taxMinor: null, taxMode: "none", ...zero });
  assertNoDoubleTaxation({ landedCostMode: "ddp", taxMinor: 0n, dutyMinor: 1n, importTaxMinor: 1n, customsFeeMinor: 0n });
  assert.throws(() => assertNoDoubleTaxation({ landedCostMode: "ddp", taxMinor: 1n, taxMode: "none", ...zero }),
    (e: unknown) => e instanceof LandedCostInvariantError && e.code === "double_taxation");
  assert.throws(() => assertNoDoubleTaxation({ landedCostMode: "ddp", taxMinor: 1n, ...zero }), { code: "double_taxation" });
  assert.throws(() => assertNoDoubleTaxation({ landedCostMode: "ddp", taxMinor: 0n, taxMode: "stripe_tax", ...zero }), { code: "tax_mode_not_none" });
  assert.throws(() => assertNoDoubleTaxation({ landedCostMode: "ddp", taxMinor: 0n, taxMode: null, ...zero }), { code: "tax_mode_not_none" });
});

test("I-B1: domestic and DAP rows carry no duty, import tax or customs fee, and no component is negative", () => {
  assertNoDoubleTaxation({ landedCostMode: null, taxMinor: 820n, taxMode: "stripe_tax", ...zero });
  assertNoDoubleTaxation({ landedCostMode: "dap", taxMinor: 0n, taxMode: "none", ...zero });
  for (const field of ["dutyMinor", "importTaxMinor", "customsFeeMinor"] as const) {
    assert.throws(() => assertNoDoubleTaxation({ landedCostMode: "dap", taxMinor: 0n, ...zero, [field]: 1n }), { code: "landed_cost_without_ddp", field });
    assert.throws(() => assertNoDoubleTaxation({ landedCostMode: null, taxMinor: 0n, ...zero, [field]: 1n }), { code: "landed_cost_without_ddp", field });
    assert.throws(() => assertNoDoubleTaxation({ landedCostMode: "ddp", taxMinor: 0n, ...zero, [field]: -1n }), { code: "negative_component", field });
  }
});

// ---- I-B2 -------------------------------------------------------------------------------------------------------------------------------

test("I-B2: the order total adds every landed-cost component exactly, past 2^53", () => {
  assert.equal(computeLandedCostOrderTotal({ subtotalMinor: 24999n, discountMinor: 1000n, shippingMinor: 1500n, taxMinor: 0n, dutyMinor: 600n, importTaxMinor: 5120n, customsFeeMinor: 250n }), 31469n);
  const big = 2n ** 60n + 7n;
  assert.equal(computeLandedCostOrderTotal({ subtotalMinor: big, discountMinor: 1n, shippingMinor: big, taxMinor: 0n, dutyMinor: 3n, importTaxMinor: 5n, customsFeeMinor: 11n }), 2n * big + 18n);
  assert.throws(() => computeLandedCostOrderTotal({ subtotalMinor: 100n, discountMinor: 101n, shippingMinor: 0n, taxMinor: 0n, ...zero }), { code: "negative_total" });
  for (const field of ["subtotalMinor", "discountMinor", "shippingMinor", "taxMinor", "dutyMinor", "importTaxMinor", "customsFeeMinor"] as const) {
    const input = { subtotalMinor: 1000n, discountMinor: 0n, shippingMinor: 0n, taxMinor: 0n, ...zero, [field]: -1n };
    assert.throws(() => computeLandedCostOrderTotal(input), { code: "negative_component", field });
  }
});

test("I-B2 property: 2,000 random carts match the independent formula and DDP partition", () => {
  const next = prng(0xb2);
  for (let i = 0; i < 2000; i++) {
    const subtotalMinor = bigintBelow(next, 10n ** 12n), shippingMinor = bigintBelow(next, 10n ** 8n);
    const discountMinor = bigintBelow(next, subtotalMinor + 1n);
    const ddp = next() % 2 === 0;
    const c = ddp ? { dutyMinor: bigintBelow(next, 10n ** 9n), importTaxMinor: bigintBelow(next, 10n ** 9n), customsFeeMinor: bigintBelow(next, 10n ** 5n) } : zero;
    const taxMinor = ddp ? 0n : bigintBelow(next, 10n ** 9n);
    assertNoDoubleTaxation({ landedCostMode: ddp ? "ddp" : null, taxMinor, taxMode: ddp ? "none" : "stripe_tax", ...c });
    const total = computeLandedCostOrderTotal({ subtotalMinor, discountMinor, shippingMinor, taxMinor, ...c });
    assert.equal(total, subtotalMinor - discountMinor + shippingMinor + taxMinor + c.dutyMinor + c.importTaxMinor + c.customsFeeMinor);
    assert.ok(total >= 0n);
  }
});

// ---- OD-2 refunds -----------------------------------------------------------------------------------------------------------------------

const collected: LandedCostComponents = { dutyMinor: 600n, importTaxMinor: 5120n, customsFeeMinor: 250n };
const refundInput = (policy: LandedCostRefundPolicy, situation: LandedCostRefundSituation, extra: Partial<Parameters<typeof planLandedCostRefund>[0]> = {}) => ({
  policy, situation, drawbackConfirmed: false, collected, alreadyRefunded: zero, requested: collected, otherMinor: 24999n, ...extra,
});

test("OD-2: cancel before fulfilment refunds every landed-cost component in full under every policy", () => {
  for (const policy of ["refund_on_return", "refund_after_drawback", "non_refundable"] as const) {
    const plan = planLandedCostRefund(refundInput(policy, "cancel_before_fulfillment"));
    assert.deepEqual([plan.dutyMinor, plan.importTaxMinor, plan.customsFeeMinor], [600n, 5120n, 250n]);
    assert.equal(plan.landedCostMinor, 5970n);
    assert.equal(plan.amountMinor, 30969n);
  }
});

test("OD-2: returns follow the refund policy, and customs fees refund only on the shop's opt-in", () => {
  const onReturn = planLandedCostRefund(refundInput("refund_on_return", "return_after_delivery"));
  assert.deepEqual([onReturn.dutyMinor, onReturn.importTaxMinor, onReturn.customsFeeMinor], [600n, 5120n, 0n]);
  const optIn = planLandedCostRefund(refundInput("refund_on_return", "return_after_delivery", { refundCustomsFeeOnReturn: true }));
  assert.equal(optIn.customsFeeMinor, 250n);
  const pending = planLandedCostRefund(refundInput("refund_after_drawback", "return_after_delivery", { refundCustomsFeeOnReturn: true }));
  assert.deepEqual([pending.dutyMinor, pending.importTaxMinor, pending.customsFeeMinor, pending.amountMinor], [0n, 0n, 0n, 24999n]);
  const drawn = planLandedCostRefund(refundInput("refund_after_drawback", "return_after_delivery", { drawbackConfirmed: true }));
  assert.deepEqual([drawn.dutyMinor, drawn.importTaxMinor, drawn.customsFeeMinor], [600n, 5120n, 0n]);
  const none = planLandedCostRefund(refundInput("non_refundable", "return_after_delivery", { drawbackConfirmed: true, refundCustomsFeeOnReturn: true }));
  assert.deepEqual([none.landedCostMinor, none.amountMinor], [0n, 24999n]);
});

test("OD-2: each component is capped by collected less earlier refunds, and an over-refunded order is refused", () => {
  const plan = planLandedCostRefund(refundInput("refund_on_return", "return_after_delivery", {
    alreadyRefunded: { dutyMinor: 500n, importTaxMinor: 5120n, customsFeeMinor: 0n },
    requested: { dutyMinor: 300n, importTaxMinor: 1n, customsFeeMinor: 0n }, otherMinor: 0n,
  }));
  assert.deepEqual([plan.dutyMinor, plan.importTaxMinor, plan.remaining.dutyMinor, plan.remaining.importTaxMinor], [100n, 0n, 100n, 0n]);
  assert.equal(plan.amountMinor, 100n);
  assert.throws(() => planLandedCostRefund(refundInput("refund_on_return", "return_after_delivery", {
    alreadyRefunded: { dutyMinor: 601n, importTaxMinor: 0n, customsFeeMinor: 0n },
  })), { code: "refund_exceeds_collected", field: "dutyMinor" });
  assert.throws(() => planLandedCostRefund(refundInput("refund_on_return", "return_after_delivery", { requested: { ...zero, dutyMinor: -1n } })), { code: "negative_component" });
});

test("OD-2 property: 2,000 random refunds never exceed a component's remainder and sum exactly into amount_minor", () => {
  const next = prng(0x0d2);
  const policies = ["refund_on_return", "refund_after_drawback", "non_refundable"] as const;
  const situations = ["cancel_before_fulfillment", "return_after_delivery"] as const;
  for (let i = 0; i < 2000; i++) {
    const col = { dutyMinor: bigintBelow(next, 10n ** 7n), importTaxMinor: bigintBelow(next, 10n ** 7n), customsFeeMinor: bigintBelow(next, 10n ** 4n) };
    const prior = { dutyMinor: bigintBelow(next, col.dutyMinor + 1n), importTaxMinor: bigintBelow(next, col.importTaxMinor + 1n), customsFeeMinor: bigintBelow(next, col.customsFeeMinor + 1n) };
    const requested = { dutyMinor: bigintBelow(next, 10n ** 7n), importTaxMinor: bigintBelow(next, 10n ** 7n), customsFeeMinor: bigintBelow(next, 10n ** 4n) };
    const otherMinor = bigintBelow(next, 10n ** 6n);
    const plan = planLandedCostRefund({
      policy: policies[next() % 3], situation: situations[next() % 2], drawbackConfirmed: next() % 2 === 0, refundCustomsFeeOnReturn: next() % 2 === 0,
      collected: col, alreadyRefunded: prior, requested, otherMinor,
    });
    for (const f of ["dutyMinor", "importTaxMinor", "customsFeeMinor"] as const) {
      assert.ok(plan[f] >= 0n && plan[f] <= requested[f] && plan[f] <= col[f] - prior[f] && plan[f] <= plan.remaining[f]);
      assert.ok(prior[f] + plan[f] <= col[f]);
    }
    assert.equal(plan.amountMinor, otherMinor + plan.dutyMinor + plan.importTaxMinor + plan.customsFeeMinor);
  }
});

// ---- Frozen-checkout requote --------------------------------------------------------------------------------------------------------------

test("a frozen DDP checkout refuses a failed or timed-out requote under both fail modes and never falls back to DAP", () => {
  for (const failMode of ["fail_closed", "fallback_dap"] as const) {
    for (const requote of ["failed", "timeout"] as const) {
      assert.throws(() => assertRequoteAllowedOnFrozenCheckout({ frozenMode: "ddp", requote, failMode }), { code: "landed_cost_unavailable", field: "requote" });
    }
    assert.throws(() => assertRequoteAllowedOnFrozenCheckout({ frozenMode: "ddp", requote: "ok", failMode, proposedMode: "dap" }), { code: "landed_cost_unavailable", field: "landedCostMode" });
    assert.throws(() => assertRequoteAllowedOnFrozenCheckout({ frozenMode: "ddp", requote: "not_needed", failMode, proposedMode: null }), { code: "landed_cost_unavailable" });
    assertRequoteAllowedOnFrozenCheckout({ frozenMode: "ddp", requote: "ok", failMode, proposedMode: "ddp" });
    assertRequoteAllowedOnFrozenCheckout({ frozenMode: "ddp", requote: "not_needed", failMode });
    assertRequoteAllowedOnFrozenCheckout({ frozenMode: null, requote: "failed", failMode });
    assertRequoteAllowedOnFrozenCheckout({ frozenMode: "dap", requote: "timeout", failMode });
  }
  assert.equal(landedCostModeAtPrepare("ok", "fail_closed"), "ddp");
  assert.equal(landedCostModeAtPrepare("failed", "fail_closed"), "refuse");
  assert.equal(landedCostModeAtPrepare("timeout", "fallback_dap"), "dap");
});

// ---- Gate ---------------------------------------------------------------------------------------------------------------------------------

const T = (minute: number) => new Date(Date.UTC(2026, 11, 2, 10, minute)).toISOString();
const row = (overrides: Partial<LandedCostOperationRow>): LandedCostOperationRow => ({
  operation: "commit", state: "prepared", orderId: "ord_1", remoteId: null, confirmedAt: null, createdAt: T(0),
  waivedBy: null, waiveReason: null, waiveRefundId: null, dapDisclosedAt: null, dapDisclosureNotificationId: null, ...overrides,
});
const waiveRow = (overrides: Partial<LandedCostOperationRow> = {}) => row({
  operation: "waive", state: "confirmed", createdAt: T(30), waivedBy: "staff:ops@example.test", waiveReason: "Zonos commit refused twice",
  waiveRefundId: "ref_1", dapDisclosedAt: T(20), dapDisclosureNotificationId: "notif_dap_1", ...overrides,
});
const fullRefund: GateRefund = { id: "ref_1", orderId: "ord_1", status: "succeeded", ...collected };
const gateState = (overrides: Partial<LandedCostGateState> = {}): LandedCostGateState => ({
  orderId: "ord_1", landedCostMode: "ddp", collected, operations: [], refunds: [], fulfillmentCreatedAts: [], ...overrides,
});

test("gate: domestic and DAP orders have no gate; an unconfirmed DDP order holds landed_cost:zonos", () => {
  assert.equal(landedCostHoldHandle("zonos"), "landed_cost:zonos");
  assert.deepEqual(evaluateLandedCostGate(gateState({ landedCostMode: null })), { status: "none", reason: "not_ddp", satisfiedAt: null, holdHandle: null, violations: [] });
  assert.equal(evaluateLandedCostGate(gateState({ landedCostMode: "dap" })).status, "none");
  const pending = evaluateLandedCostGate(gateState({ operations: [row({ state: "prepared" })] }));
  assert.deepEqual([pending.status, pending.reason, pending.holdHandle], ["active", "awaiting_commit", "landed_cost:zonos"]);
  assert.equal(evaluateLandedCostGate(gateState({ operations: [row({ state: "unknown" }), row({ state: "sent" })] })).reason, "awaiting_commit");
  assert.equal(evaluateLandedCostGate(gateState({ operations: [row({ state: "refused" })] })).reason, "commit_refused");
  // A confirmed row without its confirmation instant is not proof: fail closed.
  assert.equal(evaluateLandedCostGate(gateState({ operations: [row({ state: "confirmed", remoteId: "order_1" })] })).reason, "commit_confirmation_unrecorded");
  // Another order's confirmed commit never satisfies this order's gate.
  assert.equal(evaluateLandedCostGate(gateState({ operations: [row({ state: "confirmed", orderId: "ord_2", confirmedAt: T(5) })] })).status, "active");
});

test("gate: unconfirmed → confirmed commit satisfies, including a choice (a) re-commit after a refusal", () => {
  const confirmed = evaluateLandedCostGate(gateState({ operations: [row({ state: "confirmed", remoteId: "order_1", confirmedAt: T(5) })] }));
  assert.deepEqual([confirmed.status, confirmed.reason, confirmed.satisfiedAt, confirmed.holdHandle], ["satisfied", "commit_confirmed", T(5), null]);
  const recommit = evaluateLandedCostGate(gateState({ operations: [row({ state: "refused" }), row({ state: "confirmed", remoteId: "order_2", confirmedAt: T(40) })] }));
  assert.deepEqual([recommit.status, recommit.reason], ["satisfied", "commit_confirmed"]);
});

test("gate: unconfirmed → audited waive with a succeeded full refund and a DAP disclosure notification satisfies", () => {
  const gate = evaluateLandedCostGate(gateState({ operations: [row({ state: "refused" }), waiveRow()], refunds: [fullRefund] }));
  assert.deepEqual([gate.status, gate.reason, gate.satisfiedAt, gate.violations], ["satisfied", "waived", T(30), []]);
  // Split refunds that together cover every component count too.
  const split = evaluateLandedCostGate(gateState({ operations: [waiveRow()], refunds: [
    { id: "ref_1", orderId: "ord_1", status: "succeeded", dutyMinor: 600n, importTaxMinor: 0n, customsFeeMinor: 0n },
    { id: "ref_0", orderId: "ord_1", status: "succeeded", dutyMinor: 0n, importTaxMinor: 5120n, customsFeeMinor: 250n },
  ] }));
  assert.equal(split.status, "satisfied");
});

test("gate: a waive missing any audit field, or blank, keeps the gate active", () => {
  for (const field of WAIVE_AUDIT_FIELDS) {
    for (const value of [null, "", "   "]) {
      const gate = evaluateLandedCostGate(gateState({ operations: [waiveRow({ [field]: value })], refunds: [fullRefund] }));
      assert.deepEqual([gate.status, gate.reason], ["active", "waive_audit_invalid"], `${field}=${JSON.stringify(value)}`);
      assert.deepEqual(validateWaiveAudit(waiveRow({ [field]: value })), { ok: false, code: "audit_incomplete", field });
    }
  }
});

test("gate: the waive's refund must be this order's, succeeded, and cover the collected landed cost; disclosure comes first", () => {
  const cases: [Partial<LandedCostGateState>, string][] = [
    [{ refunds: [] }, "waive_refund_missing"],
    [{ refunds: [{ ...fullRefund, orderId: "ord_2" }] }, "waive_refund_missing"],
    [{ refunds: [{ ...fullRefund, status: "pending" }] }, "waive_refund_not_succeeded"],
    [{ refunds: [{ ...fullRefund, status: "failed" }] }, "waive_refund_not_succeeded"],
    [{ refunds: [{ ...fullRefund, customsFeeMinor: 249n }] }, "waive_refund_incomplete"],
    [{ operations: [waiveRow({ dapDisclosedAt: T(31) })], refunds: [fullRefund] }, "waive_disclosure_after_waive"],
    [{ operations: [waiveRow({ createdAt: "bad date" })], refunds: [fullRefund] }, "waive_audit_invalid"],
    [{ operations: [waiveRow({ dapDisclosedAt: "bad date" })], refunds: [fullRefund] }, "waive_audit_invalid"],
    [{ operations: [waiveRow({ orderId: "ord_2" })], refunds: [fullRefund] }, "waive_wrong_order"],
    [{ operations: [waiveRow(), waiveRow({ createdAt: T(35) })], refunds: [fullRefund] }, "waive_audit_invalid"],
    [{ operations: [waiveRow({ remoteId: "zonos_x" })], refunds: [fullRefund] }, "waive_audit_invalid"],
    [{ operations: [waiveRow({ state: "prepared" })], refunds: [fullRefund] }, "waive_audit_invalid"],
  ];
  for (const [overrides, reason] of cases) {
    const gate = evaluateLandedCostGate(gateState({ operations: [waiveRow()], ...overrides }));
    assert.deepEqual([gate.status, gate.reason], ["active", reason]);
  }
});

test("gate timing: a fulfilment before the confirmation or the waive is a violation, never laundered by it", () => {
  const confirmed = row({ state: "confirmed", remoteId: "order_1", confirmedAt: T(10) });
  assert.deepEqual(evaluateLandedCostGate(gateState({ operations: [confirmed], fulfillmentCreatedAts: [T(10), T(11)] })).violations, []);
  assert.deepEqual(evaluateLandedCostGate(gateState({ operations: [confirmed], fulfillmentCreatedAts: [T(9)] })).violations, ["fulfilled_before_gate_satisfied"]);
  const shippedThenWaived = evaluateLandedCostGate(gateState({ operations: [waiveRow()], refunds: [fullRefund], fulfillmentCreatedAts: [T(25)] }));
  assert.deepEqual([shippedThenWaived.status, shippedThenWaived.violations], ["satisfied", ["fulfilled_before_gate_satisfied"]]);
  assert.deepEqual(evaluateLandedCostGate(gateState({ fulfillmentCreatedAts: [T(1)] })).violations, ["fulfilled_before_gate_satisfied"]);
  assert.deepEqual(evaluateLandedCostGate(gateState({ operations: [confirmed], fulfillmentCreatedAts: ["not a time"] })).violations, ["fulfilled_before_gate_satisfied"]);
});

test("waive audit is all-or-nothing and append-only: no audit on other rows, no update into or out of a waive", () => {
  assert.deepEqual(validateWaiveAudit(row({})), { ok: true });
  assert.deepEqual(validateWaiveAudit(waiveRow()), { ok: true });
  assert.deepEqual(validateWaiveAudit(row({ waiveReason: "stray" })), { ok: false, code: "audit_on_non_terminal_row", field: "waiveReason" });
  assert.deepEqual(validateWaiveAudit(row({ dapDisclosureNotificationId: "notif" })), { ok: false, code: "audit_on_non_terminal_row", field: "dapDisclosureNotificationId" });
  assert.deepEqual(validateWaiveAudit(waiveRow({ dapDisclosedAt: "yesterday" })), { ok: false, code: "bad_timestamp", field: "dapDisclosedAt" });
  assert.deepEqual(validateWaiveAudit(waiveRow({ orderId: null })), { ok: false, code: "not_local", field: "orderId" });
  assert.deepEqual(validateLandedCostOperationUpdate(waiveRow(), waiveRow({ waiveReason: "edited" })), { ok: false, code: "waive_immutable" });
  assert.deepEqual(validateLandedCostOperationUpdate(waiveRow(), waiveRow()), { ok: false, code: "waive_immutable" });
  assert.deepEqual(validateLandedCostOperationUpdate(row({ state: "refused" }), waiveRow()), { ok: false, code: "waive_insert_only" });
  assert.deepEqual(validateLandedCostOperationUpdate(row({}), row({ operation: "cancel" })), { ok: false, code: "operation_changed" });
  assert.deepEqual(validateLandedCostOperationUpdate(row({ state: "sent" }), row({ state: "confirmed", confirmedAt: T(3), remoteId: "o" })), { ok: true });
});

// ---- Zonos adapter --------------------------------------------------------------------------------------------------------------------------

test("Zonos quote: exact DDP duties, import VAT and fees by destination and HS code, bound to the cart fingerprint", async () => {
  const { fake, zonos } = setup();
  const result = await zonos.quote(cart(), o);
  assert.ok(result.ok);
  const q = result.value;
  // line_a: 2 × 25.00 at 12% duty = 6.00; VAT 20% of 56.00 = 11.20. line_b: 199.99 at 0% duty; VAT 20% = 40.00 (39.998 half up). Fee 2.50.
  assert.deepEqual([q.dutyMinor, q.importTaxMinor, q.customsFeeMinor], [600n, 5120n, 250n]);
  assert.deepEqual(q.lineDuties, { line_a: { dutyMinor: 600n, importTaxMinor: 1120n }, line_b: { dutyMinor: 0n, importTaxMinor: 4000n } });
  assert.equal(q.currency, "GBP");
  assert.equal(q.incoterm, "DDP");
  assert.equal(q.guaranteed, true);
  assert.equal(q.expiresAt, new Date(fake.now + fake.quoteTtlMs).toISOString());
  assert.equal(q.fingerprint, landedCostFingerprint(cart()));
  assert.equal(fake.requests[0].operationName, "LandedCostCalculate");
  assert.deepEqual(landedCostQuoteUsable(q, { fingerprint: landedCostFingerprint(cart()), now: fake.now }), { usable: true });
  // Any customs input change breaks the binding.
  const changes: Partial<LandedCostQuoteInput>[] = [
    { lines: cart().lines.map((l, i) => (i ? l : { ...l, quantity: 3 })) },
    { lines: cart().lines.map((l, i) => (i ? l : { ...l, hsCode: "6109.90" })) },
    { lines: cart().lines.map((l, i) => (i ? l : { ...l, countryOfOrigin: "BD" })) },
    { lines: cart().lines.map((l, i) => (i ? l : { ...l, weightGrams: 181 })) },
    { destination: { country: "GB", region: "ENG", postalCode: "EC1A 1BB" } },
    { shippingMinor: 1501n }, { currency: "EUR" }, { incoterm: "DAP" },
  ];
  for (const change of changes) {
    assert.deepEqual(landedCostQuoteUsable(q, { fingerprint: landedCostFingerprint(cart(change)), now: fake.now }), { usable: false, reason: "fingerprint_mismatch" });
  }
  assert.deepEqual(landedCostQuoteUsable(q, { fingerprint: q.fingerprint, now: fake.now + fake.quoteTtlMs }), { usable: false, reason: "expired" });
  assert.deepEqual(landedCostQuoteUsable({ ...q, quoteId: null }, { fingerprint: q.fingerprint, now: fake.now }), { usable: false, reason: "unpriced" });
  // Line order does not change the fingerprint.
  assert.equal(landedCostFingerprint(cart({ lines: [...cart().lines].reverse() })), q.fingerprint);
});

test("Zonos quote: line_snapshot holds item data only, and no party data or credential is stored or leaked", async () => {
  const { fake, zonos } = setup();
  const result = await zonos.quote(cart(), o);
  assert.ok(result.ok);
  for (const line of result.value.lineSnapshot) {
    assert.deepEqual(Object.keys(line).sort(), ["countryOfOrigin", "hsCode", "lineId", "quantity", "unitValueMinor", "variantId", "weightGrams"]);
  }
  const snapshot = stringify(result.value.lineSnapshot);
  for (const forbidden of ["SW1A", "ENG", "postalCode", "destination", "region"]) assert.ok(!snapshot.includes(forbidden), forbidden);
  assert.ok(!result.value.fingerprint.includes("SW1A"));
  assert.ok(!stringify(result).includes(fake.credentialToken));
  for (const request of fake.requests) assert.ok(!stringify(request.variables).includes(fake.credentialToken));
  // Wrong credential: a configuration failure that names no secret.
  const wrong = zonosLandedCost({ credentialToken: "wrong-token-456", environment: "sandbox", transport: fake.transport });
  const refused = await wrong.quote(cart(), o);
  assert.deepEqual(refused, { ok: false, error: { kind: "provider", code: "configuration", unknown: false } });
  assert.ok(!stringify(refused).includes("wrong-token-456"));
  assert.deepEqual(await wrong.status(o), { ok: true, value: { state: "blocked", reasonCode: "configuration" } });
  assert.deepEqual(await zonos.status(o), { ok: true, value: { state: "ready", reasonCode: null } });
});

test("Zonos quote: incomplete customs data, domestic carts and bad inputs are refused before any call", async () => {
  const { fake, zonos } = setup();
  const bad: LandedCostQuoteInput[] = [
    cart({ lines: cart().lines.map((l, i) => (i ? l : { ...l, hsCode: null })) }),
    cart({ lines: cart().lines.map((l, i) => (i ? l : { ...l, countryOfOrigin: null })) }),
    cart({ lines: cart().lines.map((l, i) => (i ? l : { ...l, hsCode: "61" })) }),
    cart({ lines: cart().lines.map((l, i) => (i ? l : { ...l, countryOfOrigin: "pt" })) }),
    cart({ lines: cart().lines.map((l, i) => (i ? l : { ...l, quantity: 0 })) }),
    cart({ lines: cart().lines.map((l, i) => (i ? l : { ...l, weightGrams: 0 })) }),
    cart({ lines: cart().lines.map((l, i) => (i ? l : { ...l, unitValueMinor: -1n })) }),
    cart({ lines: [cart().lines[0], { ...cart().lines[1], lineId: "line_a" }] }),
    cart({ destination: { country: "US", region: "NY", postalCode: "10001" } }),
    cart({ currency: "XXX" }), cart({ lines: [] }), cart({ key: "" }), cart({ shippingMinor: -1n }),
  ];
  for (const input of bad) assert.deepEqual(await zonos.quote(input, o), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
  assert.equal(fake.calls, 0);
  const classifying = zonosLandedCost({ credentialToken: fake.credentialToken, environment: "sandbox", transport: fake.transport, allowProviderClassification: true });
  const classified = await classifying.quote(cart({ lines: cart().lines.map((l, i) => (i ? l : { ...l, hsCode: null, countryOfOrigin: null })) }), o);
  assert.ok(classified.ok);
  // An unserved destination is the provider's refusal.
  assert.deepEqual(await zonos.quote(cart({ destination: { country: "BR", region: null, postalCode: null } }), o), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
});

test("Zonos quote: a malformed decimal refuses the whole response atomically; JPY amounts stay whole", async () => {
  const { fake, zonos } = setup();
  fake.failNext = "malformed_decimal";
  assert.deepEqual(await zonos.quote(cart(), o), { ok: false, error: { kind: "provider", code: "malformed", unknown: true } });
  fake.failNext = "malformed_decimal";
  assert.deepEqual(await zonos.quote(cart({ currency: "JPY", destination: { country: "JP", region: null, postalCode: null },
    lines: [{ ...cart().lines[0], unitValueMinor: 3000n }], shippingMinor: 1200n }), o), { ok: false, error: { kind: "provider", code: "malformed", unknown: true } });
  const jpy = await zonos.quote(cart({ currency: "JPY", destination: { country: "JP", region: null, postalCode: null },
    lines: [{ ...cart().lines[0], unitValueMinor: 3000n }], shippingMinor: 1200n }), o);
  assert.ok(jpy.ok);
  // 2 × ¥3,000 at 10.9% = ¥654; consumption tax 10% of ¥6,654 = ¥665 (665.4 rounded). Fee ¥200.
  assert.deepEqual([jpy.value.dutyMinor, jpy.value.importTaxMinor, jpy.value.customsFeeMinor], [654n, 665n, 200n]);
});

test("Zonos quote: reads retry once on a transient failure; HTTP failures map to the payments vocabulary", async () => {
  const { fake, zonos } = setup();
  fake.failNext = 503;
  assert.ok((await zonos.quote(cart(), { timeoutMs: 2000, retries: 1 })).ok);
  assert.equal(fake.calls, 2);
  fake.failNext = 429;
  assert.deepEqual(await zonos.quote(cart(), o), { ok: false, error: { kind: "retryable", code: "rate", outcome: "unknown" } });
  fake.failNext = "graphql_internal";
  assert.deepEqual(await zonos.quote(cart(), o), { ok: false, error: { kind: "retryable", code: "unavailable", outcome: "unsent" } });
  assert.deepEqual(await zonos.quote(cart(), { timeoutMs: 0, retries: 0 }), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
});

test("Zonos commit: duplicate-safe order creation bound to one quote, with local and provider-side expiry checks", async () => {
  const { fake, zonos } = setup();
  const quote = await zonos.quote(cart(), o);
  assert.ok(quote.ok && quote.value.quoteId && quote.value.expiresAt);
  const commit = { key: "commit:ord_1", orderId: "ord_1", quoteId: quote.value.quoteId, snapshotId: "snap_1", quoteExpiresAt: quote.value.expiresAt };
  const first = await zonos.commit(commit, o);
  assert.ok(first.ok && first.value.orderRef);
  assert.equal(first.value.guaranteed, true);
  assert.deepEqual(await zonos.commit(commit, o), first);
  assert.equal(fake.orders.size, 1);
  // A second quote cannot be committed for the same order.
  const other = await zonos.quote(cart({ key: "quote-key-2" }), o);
  assert.ok(other.ok && other.value.quoteId && other.value.expiresAt);
  assert.deepEqual(await zonos.commit({ ...commit, quoteId: other.value.quoteId, quoteExpiresAt: other.value.expiresAt }, o), { ok: false, error: { kind: "provider", code: "conflict", unknown: true } });
  assert.equal(fake.orders.size, 1);
  // Locally expired: refused before any network call.
  const calls = fake.calls;
  fake.now += fake.quoteTtlMs;
  assert.deepEqual(await zonos.commit({ ...commit, orderId: "ord_2", quoteId: other.value.quoteId, quoteExpiresAt: other.value.expiresAt }, o), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
  assert.equal(fake.calls, calls);
  const untypedCommit = (fields: Record<string, unknown>) => zonos.commit(fields as unknown as LandedCostCommitRequest, o);
  assert.deepEqual(await untypedCommit({ key: "commit:ord_2", orderId: "ord_2", quoteId: other.value.quoteId, snapshotId: "snap_2" }), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
  assert.deepEqual(await untypedCommit({ ...commit, quoteExpiresAt: null }), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
  assert.equal(fake.calls, calls);
  assert.deepEqual(await zonos.commit({ ...commit, recovering: true }, o), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
  assert.equal(fake.calls, calls);
  assert.deepEqual(await zonos.commit({ ...commit, snapshotId: "" }, o), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
});

test("Zonos commit: missing or unfamiliar GraphQL codes require reconciliation even alongside a known refusal", async () => {
  for (const codes of [[undefined], ["NEW_CODE"], ["FORBIDDEN", "NEW_CODE"]]) {
    let calls = 0;
    const zonos = zonosLandedCost({
      credentialToken: "test", environment: "sandbox",
      transport: async () => {
        calls++;
        return Response.json({ errors: codes.map(code => ({ extensions: { code } })) });
      },
    });
    const result = await zonos.commit({ key: "commit:ord_1", orderId: "ord_1", quoteId: "quote_1", snapshotId: "snap_1", quoteExpiresAt: new Date(Date.now() + 60000).toISOString() }, { ...o, retries: 1 });
    assert.deepEqual(result, { ok: false, error: { kind: "provider", code: "invalid", unknown: true } });
    assert.equal(calls, 1);
  }
});

test("Zonos commit timeout: retryable/timeout/unknown, never retried blindly; reconciliation finds the order instead of re-creating it", async () => {
  const { fake, zonos } = setup();
  const quote = await zonos.quote(cart(), o);
  assert.ok(quote.ok && quote.value.quoteId && quote.value.expiresAt);
  const commit = { key: "commit:ord_1", orderId: "ord_1", quoteId: quote.value.quoteId, snapshotId: "snap_1", quoteExpiresAt: quote.value.expiresAt };
  // Timed out before the provider wrote anything.
  fake.failNext = "timeout";
  let calls = fake.calls;
  assert.deepEqual(await zonos.commit(commit, { timeoutMs: 40, retries: 1 }), { ok: false, error: { kind: "retryable", code: "timeout", outcome: "unknown" } });
  assert.equal(fake.calls, calls + 1);
  assert.equal(fake.orders.size, 0);
  // The provider wrote the order and the response was lost.
  fake.failNext = "lose_response";
  calls = fake.calls;
  assert.deepEqual(await zonos.commit(commit, { timeoutMs: 40, retries: 1 }), { ok: false, error: { kind: "retryable", code: "timeout", outcome: "unknown" } });
  assert.equal(fake.calls, calls + 1);
  assert.equal(fake.orders.size, 1);
  const [written] = fake.orders.values();
  const found = await zonos.findOrder({ orderId: "ord_1" }, o);
  assert.ok(found.ok && found.value);
  assert.equal(found.value.orderRef, written.id);
  const before = fake.requests.filter(r => r.operationName === "OrderCreate").length;
  const recovered = await zonos.commit({ ...commit, recovering: true }, o);
  assert.deepEqual(recovered, { ok: true, value: { orderRef: written.id, guaranteed: true } });
  assert.equal(fake.requests.filter(r => r.operationName === "OrderCreate").length, before);
  assert.equal(fake.orders.size, 1);
  // A recovering commit for an order Zonos never saw creates it exactly once.
  const q2 = await zonos.quote(cart({ key: "k2" }), o);
  assert.ok(q2.ok && q2.value.quoteId && q2.value.expiresAt);
  const fresh = await zonos.commit({ key: "commit:ord_9", orderId: "ord_9", quoteId: q2.value.quoteId, snapshotId: "snap_9", quoteExpiresAt: q2.value.expiresAt, recovering: true }, o);
  assert.ok(fresh.ok);
  assert.equal(fake.orders.size, 2);
  fake.failNext = "malformed_decimal";
  const q3 = await zonos.quote(cart({ key: "k3" }), o);
  assert.equal(q3.ok, false);
});

test("Zonos cancel and drawback: idempotent cancel, drawback capped by collected duty and import tax, deduped by refund", async () => {
  const { fake, zonos } = setup();
  const quote = await zonos.quote(cart(), o);
  assert.ok(quote.ok && quote.value.quoteId && quote.value.expiresAt);
  const committed = await zonos.commit({ key: "c", orderId: "ord_1", quoteId: quote.value.quoteId, snapshotId: "s", quoteExpiresAt: quote.value.expiresAt }, o);
  assert.ok(committed.ok && committed.value.orderRef);
  const orderRef = committed.value.orderRef;
  const drawback = { key: "d1", orderRef, refundId: "ref_1", currency: "GBP", dutyMinor: 600n, importTaxMinor: 1120n };
  const first = await zonos.requestDrawback(drawback, o);
  assert.ok(first.ok);
  assert.equal(first.value.state, "requested");
  assert.deepEqual(await zonos.requestDrawback(drawback, o), first);
  assert.deepEqual(await zonos.requestDrawback({ ...drawback, key: "d2", refundId: "ref_2", dutyMinor: 1n, importTaxMinor: 0n }, o),
    { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
  fake.confirmDrawback(first.value.drawbackRef);
  const confirmed = await zonos.requestDrawback(drawback, o);
  assert.ok(confirmed.ok);
  assert.equal(confirmed.value.state, "confirmed");
  assert.deepEqual(await zonos.requestDrawback({ ...drawback, dutyMinor: 0n, importTaxMinor: 0n }, o), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
  assert.deepEqual(await zonos.cancel({ key: "x", orderRef }, o), { ok: true, value: undefined });
  assert.deepEqual(await zonos.cancel({ key: "x", orderRef }, o), { ok: true, value: undefined });
  assert.deepEqual(await zonos.cancel({ key: "y", orderRef: "order_missing" }, o), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
  assert.deepEqual(await zonos.requestDrawback({ ...drawback, refundId: "ref_3" }, o), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
  // A cancelled order frees the order number for a fresh commit.
  assert.deepEqual(await zonos.findOrder({ orderId: "ord_1" }, o), { ok: true, value: null });
});

test("Zonos live gating, configuration and the inert none provider", async () => {
  const fake = new FakeZonos();
  assert.throws(() => zonosLandedCost({ credentialToken: "t", environment: "production", transport: fake.transport, env: {} }), /unavailable/);
  assert.throws(() => zonosLandedCost({ credentialToken: "t", environment: "production", transport: fake.transport, env: { ARCHWAY_ALLOW_LIVE_PAYMENTS: "0" } }), /unavailable/);
  assert.throws(() => zonosLandedCost({ credentialToken: "t", environment: "production", transport: fake.transport, env: { ARCHWAY_ALLOW_LIVE_STRIPE: "1" } }), /unavailable/);
  const env = { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" };
  const live = zonosLandedCost({ credentialToken: fake.credentialToken, environment: "production", transport: fake.transport, env });
  assert.equal(live.live, true);
  env.ARCHWAY_ALLOW_LIVE_PAYMENTS = "0";
  assert.deepEqual(await live.quote(cart(), o), { ok: false, error: { kind: "provider", code: "configuration", unknown: false } });
  assert.equal(fake.calls, 0);
  assert.throws(() => zonosLandedCost({ credentialToken: " ", environment: "sandbox" }), /Invalid Zonos configuration/);
  assert.throws(() => zonosLandedCost({ credentialToken: "a\nb", environment: "sandbox" }), /Invalid Zonos configuration/);
  const sandbox = zonosLandedCost({ credentialToken: "abc", environment: "sandbox", transport: fake.transport });
  assert.match(sandbox.accountRef!, /^zonos-token-sha256:[0-9a-f]{24}$/);
  assert.ok(!sandbox.accountRef!.includes("abc"));
  assert.equal(ZONOS_ENDPOINT, "https://api.zonos.com/graphql");
  const none = await noneLandedCost.quote(cart(), o);
  assert.deepEqual(none, { ok: true, value: { quoteId: null, expiresAt: null, incoterm: "DDP", currency: "GBP", dutyMinor: 0n, importTaxMinor: 0n, customsFeeMinor: 0n, lineDuties: {}, guaranteed: false } });
  assert.deepEqual(await noneLandedCost.status(o), { ok: true, value: { state: "off", reasonCode: null } });
});

test("Zonos rejects oversized and invalid UTF-8 responses before interpreting JSON", async () => {
  const prefix = Buffer.from('{"errors":[{"extensions":{"code":"CONFLICT"}}],"note":"');
  for (const payload of [Buffer.alloc(4 * 1024 * 1024, 97), Buffer.from([0xff])]) {
    const transport = async () => new Response(Buffer.concat([prefix, payload, Buffer.from('"}')]));
    const port = zonosLandedCost({ credentialToken: "test", environment: "sandbox", transport });
    assert.deepEqual(await port.quote(cart(), o), {
      ok: false, error: { kind: "provider", code: "malformed", unknown: true },
    });
  }
});
