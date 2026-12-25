import assert from "node:assert/strict";
import { test } from "node:test";
import { HOLD_LIMIT } from "../fulfillment/holds.ts";
import { landedCostHoldHandle } from "../landed-cost/gate.ts";
import { FakeNoFraud } from "./fake-nofraud.ts";
import { FakeSignifyd } from "./fake-signifyd.ts";
import {
  applyFraudFact, canPlaceUserHold, combinedRiskLevel, evaluateFraudGate, fraudHoldHandle, isGateHolding, isManagedGateHoldHandle, isNewerRevision,
  isUserFacingHold, OVERRIDE_AUDIT_FIELDS, overrideFraudEvaluation, preAuthDeadline, riskReady, runPreAuthCheck, shouldApplyOrderLevelDeclineHold,
  unnamedReleaseCandidates, USER_HOLD_LIMIT, validateExternalHoldHandle, validateFraudOverride, validateFraudTransition, validatePublicRelease,
  type FraudEvaluation, type PreAuthPolicy, type RiskAssessmentRow,
} from "./gate.ts";
import { NOFRAUD_HOSTS, noFraudDecision, noFraudFraudProvider, verifyNoFraudWebhook } from "./nofraud-adapter.ts";
import {
  closedReasonCodes, decisionRiskLevel, type FraudDecision, type FraudEvaluationState, type FraudProviderPort, type FraudResult, type FraudSubject, type FraudWebhookFact,
} from "./port.ts";
import { SIGNIFYD_SIGNATURE_HEADER, signifydDecision, signifydFraudProvider, signifydSignature, verifySignifydWebhook } from "./signifyd-adapter.ts";

const o = { timeoutMs: 2000, retries: 0 } as const;
const stringify = (value: unknown) => JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
const PII = ["buyer+pii@example.test", "+44 20 7946 0000", "203.0.113.77", "10 Downing Street", "SW1A 2AA", "Ada", "Lovelace", "411111"];

function subject(overrides: Partial<FraudSubject> = {}, email = "buyer+pii@example.test"): FraudSubject {
  const address = {
    name: "Ada Lovelace", firstName: "Ada", lastName: "Lovelace", company: null, address1: "10 Downing Street", address2: null,
    city: "London", province: null, provinceCode: "ENG", zip: "SW1A 2AA", country: "United Kingdom", countryCode: "GB", phone: "+44 20 7946 0000",
  };
  return {
    key: "fraud:sale:chk_1", orderId: "ord_1", checkoutId: "chk_1", amount: { minor: 24999n, currency: "GBP" }, createdAt: "2026-12-01T12:00:00.000Z",
    paymentSignals: { avs: "Y", cvv: "M", bin: "411111", last4: "1111", gateway: "braintree", providerPaymentId: "txn_1" },
    deviceSessionId: "dev_0123456789abcdef", buyerIp: "203.0.113.77",
    buyer: { email, phone: "+44 20 7946 0000" }, billing: address, shipping: address,
    lines: [{ sku: "TEE-1", title: "Cotton T-shirt", quantity: 2, unitMinor: 2500n }, { sku: null, title: "Router", quantity: 1, unitMinor: 19999n }],
    ...overrides,
  };
}

const evaluation = (overrides: Partial<FraudEvaluation> = {}): FraudEvaluation => ({
  id: "eval_1", provider: "signifyd", mode: "post_auth", state: "queued", decision: null, holdUntilDecision: true, guarantee: null,
  revision: 0, providerRevision: null, providerCaseId: null, overrideActor: null, overrideReason: null, overriddenAt: null, ...overrides,
});
const overridden = (overrides: Partial<FraudEvaluation> = {}) => evaluation({
  state: "overridden", decision: "decline", overrideActor: "staff:risk@example.test", overrideReason: "Verified by phone", overriddenAt: "2026-12-02T10:00:00.000Z", revision: 3, ...overrides,
});
const fact = (overrides: Partial<FraudWebhookFact> = {}): FraudWebhookFact => ({
  provider: "signifyd", eventId: "evt_1", caseId: "chk_1", decision: "decline", guarantee: null, claimId: null,
  providerRevision: "2026-12-02T11:00:00.000Z", score: 900, reasonCodes: [], ...overrides,
});

// ---- Gate-holding matrix ----------------------------------------------------------------------------------------------------------------------

test("evaluateFraudGate: every state × decision × holdUntilDecision follows the gate-holding table", () => {
  const states: FraudEvaluationState[] = ["queued", "submitted", "decided", "failed", "cancelled", "overridden"];
  const decisions: (FraudDecision | null)[] = [null, "approve", "review", "decline"];
  const expected = (state: FraudEvaluationState, decision: FraudDecision | null, hold: boolean) => {
    if (state === "queued" || state === "submitted" || state === "failed") return hold;
    if (state === "decided") return decision === "decline" || decision === null ? true : decision === "review" ? hold : false;
    return false;
  };
  let checked = 0;
  for (const state of states) for (const decision of decisions) for (const holdUntilDecision of [true, false]) {
    const e = evaluation({ state, decision, holdUntilDecision });
    assert.equal(isGateHolding(e), expected(state, decision, holdUntilDecision), `${state}/${decision}/${holdUntilDecision}`);
    const gate = evaluateFraudGate([e]);
    assert.equal(gate.status, expected(state, decision, holdUntilDecision) ? "active" : "satisfied");
    checked++;
  }
  assert.equal(checked, 48);
});

test("evaluateFraudGate: failed holds under holdUntilDecision (fail closed), decline always holds, approve and overridden never do", () => {
  assert.equal(isGateHolding(evaluation({ state: "failed", holdUntilDecision: true })), true);
  assert.equal(isGateHolding(evaluation({ state: "failed", holdUntilDecision: false })), false);
  for (const hold of [true, false]) {
    assert.equal(isGateHolding(evaluation({ state: "decided", decision: "decline", holdUntilDecision: hold })), true);
    assert.equal(isGateHolding(evaluation({ state: "decided", decision: "approve", holdUntilDecision: hold })), false);
    assert.equal(isGateHolding(overridden({ holdUntilDecision: hold })), false);
  }
  assert.deepEqual(evaluateFraudGate([]), { status: "none", holding: [], handles: [] });
  const gate = evaluateFraudGate([
    evaluation({ id: "a", state: "decided", decision: "decline", holdUntilDecision: false }),
    evaluation({ id: "b", state: "submitted" }),
    evaluation({ id: "c", provider: "nofraud", state: "failed" }),
    evaluation({ id: "d", state: "decided", decision: "approve" }),
  ]);
  assert.deepEqual(gate, { status: "active", holding: ["a", "b", "c"], handles: ["fraud:nofraud", "fraud:signifyd"] });
  assert.equal(riskReady(false, [evaluation({ state: "queued", holdUntilDecision: false })]), true);
  assert.equal(riskReady(false, [evaluation({ state: "queued" })]), false);
  assert.equal(riskReady(false, [overridden()]), true);
  assert.equal(riskReady(false, []), false);
  assert.equal(riskReady(true, [evaluation({ state: "queued" })]), true);
});

// ---- Audited override ---------------------------------------------------------------------------------------------------------------------------

test("validateFraudOverride: actor, reason and time all present exactly when overridden (all-or-nothing)", () => {
  assert.deepEqual(validateFraudOverride(overridden()), { ok: true });
  assert.deepEqual(validateFraudOverride(evaluation()), { ok: true });
  for (const field of OVERRIDE_AUDIT_FIELDS) {
    for (const value of [null, "", "  "]) {
      assert.deepEqual(validateFraudOverride(overridden({ [field]: value })), { ok: false, code: "audit_incomplete", field });
    }
    assert.deepEqual(validateFraudOverride(evaluation({ state: "decided", decision: "decline", [field]: "2026-12-02T10:00:00.000Z" })),
      { ok: false, code: "audit_on_non_overridden_row", field });
  }
  assert.deepEqual(validateFraudOverride(overridden({ overriddenAt: "soon" })), { ok: false, code: "bad_timestamp", field: "overriddenAt" });
});

test("override transitions: only from a gate-holding evaluation, terminal, immutable audit, snapshot and revision fenced", () => {
  const declined = evaluation({ state: "decided", decision: "decline", holdUntilDecision: false, revision: 2 });
  const done = overrideFraudEvaluation(declined, { actor: "staff:risk@example.test", reason: "Verified by phone", at: "2026-12-02T10:00:00.000Z" });
  assert.ok(done.ok);
  assert.equal(done.evaluation.state, "overridden");
  assert.equal(done.evaluation.revision, 3);
  assert.equal(evaluateFraudGate([done.evaluation]).status, "satisfied");
  assert.ok(overrideFraudEvaluation(evaluation({ state: "failed", holdUntilDecision: true }), { actor: "a", reason: "r", at: "2026-12-02T10:00:00.000Z" }).ok);
  assert.deepEqual(overrideFraudEvaluation(declined, { actor: "  ", reason: "r", at: "2026-12-02T10:00:00.000Z" }), { ok: false, code: "audit_invalid" });
  assert.deepEqual(overrideFraudEvaluation(declined, { actor: "a", reason: "", at: "2026-12-02T10:00:00.000Z" }), { ok: false, code: "audit_invalid" });
  assert.deepEqual(overrideFraudEvaluation(evaluation({ state: "decided", decision: "approve" }), { actor: "a", reason: "r", at: "2026-12-02T10:00:00.000Z" }), { ok: false, code: "override_not_gate_holding" });
  assert.deepEqual(overrideFraudEvaluation(evaluation({ state: "failed", holdUntilDecision: false }), { actor: "a", reason: "r", at: "2026-12-02T10:00:00.000Z" }), { ok: false, code: "override_not_gate_holding" });
  const o1 = overridden();
  for (const state of ["queued", "submitted", "decided", "failed", "cancelled"] as const) {
    assert.deepEqual(validateFraudTransition(o1, { ...o1, state, revision: 9, overrideActor: null, overrideReason: null, overriddenAt: null }), { ok: false, code: "overridden_terminal" });
  }
  assert.deepEqual(validateFraudTransition(o1, { ...o1, overrideReason: "edited", revision: 4 }), { ok: false, code: "override_audit_changed" });
  assert.deepEqual(validateFraudTransition(o1, { ...o1, holdUntilDecision: false }), { ok: false, code: "hold_until_decision_changed" });
  assert.deepEqual(validateFraudTransition(evaluation({ revision: 2 }), evaluation({ state: "submitted", revision: 2 })), { ok: false, code: "revision_regressed" });
  assert.deepEqual(validateFraudTransition(evaluation({ revision: 2 }), evaluation({ revision: 1 })), { ok: false, code: "revision_regressed" });
  assert.deepEqual(validateFraudTransition(evaluation(), evaluation({ state: "submitted", revision: 1 })), { ok: true });
  assert.deepEqual(validateFraudTransition(o1, { ...o1, guarantee: "lost", revision: 4 }), { ok: true });
});

// ---- Late declines and result application -----------------------------------------------------------------------------------------------------------

test("shouldApplyOrderLevelDeclineHold: never after a resolved order hold, never with holds off, never once overridden", () => {
  const decline = evaluation({ state: "decided", decision: "decline" });
  assert.equal(shouldApplyOrderLevelDeclineHold({ holdResolution: null, holdHighRiskOrders: true }, decline), true);
  assert.equal(shouldApplyOrderLevelDeclineHold({ holdResolution: "released", holdHighRiskOrders: true }, decline), false);
  assert.equal(shouldApplyOrderLevelDeclineHold({ holdResolution: null, holdHighRiskOrders: false }, decline), false);
  assert.equal(shouldApplyOrderLevelDeclineHold({ holdResolution: null, holdHighRiskOrders: true }, overridden()), false);
  assert.equal(shouldApplyOrderLevelDeclineHold({ holdResolution: null, holdHighRiskOrders: true }, evaluation({ state: "decided", decision: "review" })), false);
});

test("applyFraudFact: an overridden evaluation stays terminal; a late decline is appended and flagged but never re-gates", () => {
  const order = { holdResolution: null, holdHighRiskOrders: true };
  const applied = applyFraudFact(overridden({ providerRevision: "2026-12-02T09:00:00.000Z", providerCaseId: "chk_1" }), fact(), order);
  assert.equal(applied.applied, true);
  assert.equal(applied.reason, "overridden_terminal");
  assert.equal(applied.evaluation.state, "overridden");
  assert.equal(applied.appendAssessment, "HIGH");
  assert.equal(applied.orderLevelHold, false);
  assert.equal(applied.attention, true);
  assert.equal(evaluateFraudGate([applied.evaluation]).status, "satisfied");
  assert.deepEqual(validateFraudTransition(overridden({ providerRevision: "2026-12-02T09:00:00.000Z", providerCaseId: "chk_1" }), applied.evaluation), { ok: true });
  // A decline after a person resolved the order hold keeps its fulfilment hold but writes no holdReason.
  const late = applyFraudFact(evaluation({ state: "decided", decision: "approve", providerCaseId: "chk_1", providerRevision: "2026-12-02T09:00:00.000Z" }), fact(), { holdResolution: "released", holdHighRiskOrders: true });
  assert.deepEqual([late.evaluation.state, late.evaluation.decision, late.orderLevelHold, late.attention], ["decided", "decline", false, true]);
  assert.equal(evaluateFraudGate([late.evaluation]).status, "active");
  const fresh = applyFraudFact(evaluation({ state: "submitted" }), fact(), order);
  assert.deepEqual([fresh.orderLevelHold, fresh.attention, fresh.evaluation.providerCaseId], [true, false, "chk_1"]);
});

test("applyFraudFact: out-of-order and duplicate events are stored and ignored; won/lost never regress", () => {
  const order = { holdResolution: null, holdHighRiskOrders: true };
  let e = evaluation({ state: "submitted", providerCaseId: "chk_1" });
  const older = fact({ eventId: "evt_old", decision: "review", providerRevision: "2026-12-02T10:00:00.000Z" });
  const newer = fact({ eventId: "evt_new", decision: "approve", providerRevision: "2026-12-02T10:05:00.000Z", guarantee: "approved" });
  e = applyFraudFact(e, newer, order).evaluation;
  const stale = applyFraudFact(e, older, order);
  assert.deepEqual([stale.applied, stale.reason, stale.evaluation], [false, "stale", e]);
  assert.equal(applyFraudFact(e, newer, order, new Set(["evt_new"])).reason, "duplicate");
  assert.equal(applyFraudFact(e, { ...newer, eventId: "x", providerRevision: newer.providerRevision }, order).reason, "stale");
  assert.equal(applyFraudFact(e, fact({ caseId: "chk_other", providerRevision: "2026-12-03T00:00:00.000Z" }), order).reason, "stale");
  assert.equal(applyFraudFact(e, fact({ provider: "nofraud", providerRevision: "2026-12-03T00:00:00.000Z" }), order).reason, "stale");
  e = applyFraudFact(e, fact({ eventId: "c1", decision: null, guarantee: "won", providerRevision: "2026-12-02T11:00:00.000Z" }), order).evaluation;
  assert.deepEqual([e.state, e.decision, e.guarantee], ["decided", "approve", "won"]);
  e = applyFraudFact(e, fact({ eventId: "c2", decision: "approve", guarantee: "pending", providerRevision: "2026-12-02T12:00:00.000Z" }), order).evaluation;
  assert.equal(e.guarantee, "won");
  assert.equal(isNewerRevision("9", "10"), true);
  assert.equal(isNewerRevision("10", "9"), false);
  assert.equal(isNewerRevision(null, "1"), true);
  assert.equal(isNewerRevision("2026-12-02T10:00:00Z", "garbage"), false);
});

// ---- Risk precedence ---------------------------------------------------------------------------------------------------------------------------------

test("combinedRiskLevel: max severity across each source's latest row; neither source can downgrade the other", () => {
  const r = (provider: string, riskLevel: RiskAssessmentRow["riskLevel"], minute: number, id = `${provider}_${minute}`): RiskAssessmentRow =>
    ({ id, provider, riskLevel, createdAt: new Date(Date.UTC(2026, 11, 2, 10, minute)).toISOString() });
  assert.equal(combinedRiskLevel([]), null);
  const invalid = { ...r("signifyd", "LOW", 1), createdAt: "not a timestamp" };
  assert.throws(() => combinedRiskLevel([invalid, r("signifyd", "HIGH", 2)]), RangeError);
  assert.throws(() => combinedRiskLevel([r("signifyd", "HIGH", 2), invalid]), RangeError);
  // archway LOW written after a provider HIGH cannot lower it.
  assert.equal(combinedRiskLevel([r("signifyd", "HIGH", 1), r("archway", "LOW", 2)]), "HIGH");
  // a provider LOW (review → approve) cannot lower an archway HIGH.
  assert.equal(combinedRiskLevel([r("archway", "HIGH", 1), r("signifyd", "MEDIUM", 2), r("signifyd", "LOW", 3)]), "HIGH");
  // the provider's own newer LOW replaces its older HIGH, down to what archway allows.
  assert.equal(combinedRiskLevel([r("archway", "LOW", 1), r("nofraud", "HIGH", 2), r("nofraud", "LOW", 3)]), "LOW");
  assert.equal(combinedRiskLevel([r("archway", "MEDIUM", 1), r("nofraud", "HIGH", 2), r("nofraud", "LOW", 3)]), "MEDIUM");
  // Same instant: the larger id is the latest, as `order by created_at desc, id desc`.
  assert.equal(combinedRiskLevel([r("signifyd", "HIGH", 4, "a"), r("signifyd", "LOW", 4, "b")]), "LOW");
  assert.equal(combinedRiskLevel([r("signifyd", "LOW", 4, "b"), r("signifyd", "HIGH", 4, "a")]), "LOW");
  assert.deepEqual((["approve", "review", "decline"] as const).map(decisionRiskLevel), ["LOW", "MEDIUM", "HIGH"]);
});

// ---- Reserved gate handles ---------------------------------------------------------------------------------------------------------------------------

test("reserved gate handles: fraud: and landed_cost: are refused externally, trimmed and case-insensitive, and sit outside HOLD_LIMIT", () => {
  assert.equal(USER_HOLD_LIMIT, HOLD_LIMIT);
  assert.equal(fraudHoldHandle("signifyd"), "fraud:signifyd");
  for (const handle of ["fraud:", "fraud:signifyd", "FRAUD:nofraud", "  landed_cost:zonos  ", "Landed_Cost:x", "\tfraud:x", landedCostHoldHandle("zonos")]) {
    assert.equal(isManagedGateHoldHandle(handle), true, handle);
    assert.deepEqual(validateExternalHoldHandle(handle), { ok: false, status: 400, field: "handle", code: "RESERVED" });
    assert.equal(isUserFacingHold({ handle }), false);
  }
  for (const handle of ["", "fraud", "fraud-review", "my:fraud:x", "landed-cost:zonos", "landed_cost", "warehouse-hold"]) {
    assert.equal(isManagedGateHoldHandle(handle), false, handle);
    assert.deepEqual(validateExternalHoldHandle(handle), { ok: true });
  }
  const merchant = Array.from({ length: 10 }, (_, i) => ({ id: `h${i}`, handle: `merchant-${i}`, releasedAt: null }));
  const gates = [{ id: "g1", handle: "fraud:signifyd", releasedAt: null }, { id: "g2", handle: "landed_cost:zonos", releasedAt: null }];
  assert.equal(canPlaceUserHold([...merchant.slice(0, 9), ...gates]), true);
  assert.equal(canPlaceUserHold([...merchant, ...gates]), false);
  assert.equal(canPlaceUserHold([...merchant.slice(0, 9), { id: "r", handle: "old", releasedAt: "2026-12-01T00:00:00Z" }, ...gates]), true);
  assert.deepEqual(unnamedReleaseCandidates([merchant[0], ...gates]).map(h => h.id), ["h0"]);
  assert.deepEqual(unnamedReleaseCandidates(gates), []);
  assert.deepEqual(validatePublicRelease([merchant[0], gates[0]]), { ok: false, status: 409, code: "GATE_HOLD_MANAGED" });
  assert.deepEqual(validatePublicRelease([{ handle: " LANDED_COST:zonos" }]), { ok: false, status: 409, code: "GATE_HOLD_MANAGED" });
  assert.deepEqual(validatePublicRelease([merchant[0]]), { ok: true });
});

// ---- Pre-auth deadline -------------------------------------------------------------------------------------------------------------------------------

function port(evaluatePreAuth?: FraudProviderPort["evaluatePreAuth"]): FraudProviderPort {
  const unused = async () => { throw new Error("not used"); };
  return { id: "signifyd", evaluatePreAuth, submitSale: unused, recordFulfillment: unused, recordReturn: unused, recordCancellation: unused, retrieve: unused };
}
const decided = (decision: FraudDecision): FraudResult => ({ caseId: "chk_1", decision, score: 1, guarantee: null, reasonCodes: [] });
const policy = (overrides: Partial<PreAuthPolicy> = {}): PreAuthPolicy => ({ failMode: "fail_open_queue_post_auth", reviewAction: "allow_and_hold", holdUntilDecision: false, ...overrides });

test("runPreAuthCheck: a provider past the deadline fails open (queue post-auth) or closed, without waiting for it", async () => {
  let seen = 0;
  const hanging = port(async (_p, opts) => { seen = opts.timeoutMs; return new Promise<never>(() => {}); });
  const started = Date.now();
  const open = await runPreAuthCheck(hanging, subject(), policy({ timeoutMs: 300 }));
  assert.ok(Date.now() - started < 1500);
  assert.equal(seen, 300);
  assert.deepEqual(open, { action: "confirm", result: null, holdUntilDecision: false, queuePostAuth: true, failure: { kind: "retryable", code: "timeout", outcome: "unknown" } });
  const held = await runPreAuthCheck(hanging, subject(), policy({ timeoutMs: 300, holdUntilDecision: true }));
  assert.equal(held.action === "confirm" && held.holdUntilDecision, true);
  const closed = await runPreAuthCheck(hanging, subject(), policy({ timeoutMs: 300, failMode: "fail_closed" }));
  assert.deepEqual(closed, { action: "refuse", reason: "payment_refused", result: null, failure: { kind: "retryable", code: "timeout", outcome: "unknown" } });
  assert.deepEqual([preAuthDeadline(undefined), preAuthDeadline(10), preAuthDeadline(99999), preAuthDeadline(Number.NaN), preAuthDeadline(750.9)], [1500, 300, 3000, 1500, 750]);
});

test("runPreAuthCheck: decisions, allow_and_hold forcing holdUntilDecision, errors and unsupported routes", async () => {
  assert.deepEqual(await runPreAuthCheck(port(async () => ({ ok: true, value: decided("approve") })), subject(), policy({ holdUntilDecision: true })),
    { action: "confirm", result: decided("approve"), holdUntilDecision: true, queuePostAuth: false, failure: null });
  assert.deepEqual(await runPreAuthCheck(port(async () => ({ ok: true, value: decided("review") })), subject(), policy({ holdUntilDecision: false })),
    { action: "confirm", result: decided("review"), holdUntilDecision: true, queuePostAuth: false, failure: null });
  assert.equal((await runPreAuthCheck(port(async () => ({ ok: true, value: decided("review") })), subject(), policy({ reviewAction: "decline" }))).action, "refuse");
  for (const failMode of ["fail_open_queue_post_auth", "fail_closed"] as const) {
    assert.deepEqual(await runPreAuthCheck(port(async () => ({ ok: true, value: decided("decline") })), subject(), policy({ failMode })),
      { action: "refuse", reason: "payment_refused", result: decided("decline"), failure: null });
  }
  const error = { kind: "provider", code: "configuration", unknown: false } as const;
  assert.deepEqual(await runPreAuthCheck(port(async () => ({ ok: false, error })), subject(), policy()),
    { action: "confirm", result: null, holdUntilDecision: false, queuePostAuth: true, failure: error });
  assert.equal((await runPreAuthCheck(port(async () => ({ ok: false, error })), subject(), policy({ failMode: "fail_closed" }))).action, "refuse");
  assert.equal((await runPreAuthCheck(port(async () => { throw new Error("boom"); }), subject(), policy({ failMode: "fail_closed" }))).action, "refuse");
  assert.deepEqual(await runPreAuthCheck(port(), subject(), policy()), { action: "confirm", result: null, holdUntilDecision: false, queuePostAuth: true, failure: null });
});

test("runPreAuthCheck through the Signifyd adapter: a timed-out checkout event fails open and refuses under fail_closed", async () => {
  const fake = new FakeSignifyd();
  const signifyd = signifydFraudProvider({ apiKey: fake.apiKey, environment: "sandbox", transport: fake.transport });
  fake.failNext = "timeout";
  const open = await runPreAuthCheck(signifyd, subject(), policy({ timeoutMs: 300 }));
  assert.equal(open.action === "confirm" && open.queuePostAuth, true);
  fake.failNext = "timeout";
  assert.equal((await runPreAuthCheck(signifyd, subject(), policy({ timeoutMs: 300, failMode: "fail_closed" }))).action, "refuse");
  const approved = await runPreAuthCheck(signifyd, subject(), policy());
  assert.equal(approved.action === "confirm" && approved.result?.decision, "approve");
});

// ---- Signifyd v3 ----------------------------------------------------------------------------------------------------------------------------------

function signifyd() {
  const fake = new FakeSignifyd("signifyd-team-key-ABC123");
  return { fake, port: signifydFraudProvider({ apiKey: fake.apiKey, environment: "sandbox", transport: fake.transport }) };
}

test("Signifyd webhook: Base64 HMAC-SHA256 of the raw body under the team key; tampered, wrong-key and missing signatures fail", () => {
  const { fake } = signifyd();
  const body = { orderId: "chk_1", decision: { checkpointAction: "ACCEPT", score: 120, checkpointActionReason: "SIGNIFYD_ACCEPT", createdAt: "2026-12-02T10:00:00.000Z" }, guarantee: "APPROVED" };
  const signed = fake.sign(body);
  const ok = verifySignifydWebhook(fake.apiKey, signed.rawBody, signed.headers);
  assert.ok(ok.ok);
  assert.deepEqual(ok.fact, {
    provider: "signifyd", eventId: ok.fact.eventId, caseId: "chk_1", decision: "approve", guarantee: "approved", claimId: null,
    providerRevision: "2026-12-02T10:00:00.000Z", score: 120, reasonCodes: ["SIGNIFYD_ACCEPT"],
  });
  assert.match(ok.fact.eventId, /^sig:[0-9a-f]{64}$/);
  // Bytes and lower-case header names verify the same way; a Headers object too.
  assert.ok(verifySignifydWebhook(fake.apiKey, Buffer.from(signed.rawBody), { [SIGNIFYD_SIGNATURE_HEADER.toLowerCase()]: signed.headers[SIGNIFYD_SIGNATURE_HEADER] }).ok);
  assert.ok(verifySignifydWebhook(fake.apiKey, signed.rawBody, new Headers(signed.headers)).ok);
  assert.deepEqual(verifySignifydWebhook(fake.apiKey, signed.rawBody.replace("ACCEPT", "REJECT"), signed.headers), { ok: false, reason: "bad_signature" });
  assert.deepEqual(verifySignifydWebhook(fake.apiKey, signed.rawBody + " ", signed.headers), { ok: false, reason: "bad_signature" });
  assert.deepEqual(verifySignifydWebhook("other-team-key", signed.rawBody, signed.headers), { ok: false, reason: "bad_signature" });
  const wrongKey = fake.sign(body, "other-team-key");
  assert.deepEqual(verifySignifydWebhook(fake.apiKey, wrongKey.rawBody, wrongKey.headers), { ok: false, reason: "bad_signature" });
  assert.deepEqual(verifySignifydWebhook(fake.apiKey, signed.rawBody, {}), { ok: false, reason: "missing_signature" });
  assert.deepEqual(verifySignifydWebhook(fake.apiKey, signed.rawBody, { [SIGNIFYD_SIGNATURE_HEADER]: "not base64!" }), { ok: false, reason: "bad_signature" });
  assert.deepEqual(verifySignifydWebhook(fake.apiKey, signed.rawBody, { [SIGNIFYD_SIGNATURE_HEADER]: Buffer.alloc(16).toString("base64") }), { ok: false, reason: "bad_signature" });
  assert.deepEqual(verifySignifydWebhook(fake.apiKey, signed.rawBody, { [SIGNIFYD_SIGNATURE_HEADER]: [signed.headers[SIGNIFYD_SIGNATURE_HEADER], "x"] }), { ok: false, reason: "missing_signature" });
  const junk = fake.sign({ hello: "world" });
  assert.deepEqual(verifySignifydWebhook(fake.apiKey, junk.rawBody, junk.headers), { ok: false, reason: "malformed" });
  const notJson = "not json";
  assert.deepEqual(verifySignifydWebhook(fake.apiKey, notJson, { [SIGNIFYD_SIGNATURE_HEADER]: signifydSignature(fake.apiKey, notJson) }), { ok: false, reason: "malformed" });
  assert.deepEqual(["ACCEPT", "ALLOW", "HOLD", "PENDING", "CHALLENGE", "STEP_UP", "ALERT", "FLAG", "CREDIT", "REJECT", "DENY", "accept", "SOMETHING_NEW", 7].map(signifydDecision),
    ["approve", "approve", "review", "review", "review", "review", "review", "review", "review", "decline", "decline", "approve", "review", "review"]);
});

test("Signifyd: pre-auth checkout then post-auth sale share one case; review → approve releases the gate; out-of-order webhooks are fenced", async () => {
  const { fake, port: s } = signifyd();
  const reviewing = subject({}, "buyer+review@example.test");
  const pre = await s.evaluatePreAuth!(reviewing, o);
  assert.deepEqual(pre, { ok: true, value: { caseId: "chk_1", decision: "review", score: 520, guarantee: "pending", reasonCodes: ["SIGNIFYD_HOLD"] } });
  const sale = await s.submitSale(reviewing, o);
  assert.ok(sale.ok);
  assert.equal(fake.cases.size, 1);
  const order = { holdResolution: null, holdHighRiskOrders: true };
  let e = evaluation({ state: "decided", decision: "review", providerCaseId: "chk_1", providerRevision: "2026-12-01T00:00:00.000Z" });
  assert.equal(evaluateFraudGate([e]).status, "active");
  const stale = fake.decisionWebhook("chk_1");
  const resolved = fake.resolveReview("chk_1", "ACCEPT");
  const vNew = verifySignifydWebhook(fake.apiKey, resolved.rawBody, resolved.headers);
  const vOld = verifySignifydWebhook(fake.apiKey, stale.rawBody, stale.headers);
  assert.ok(vNew.ok && vOld.ok);
  e = applyFraudFact(e, vOld.fact, order).evaluation; // the HOLD event first
  e = applyFraudFact(e, vNew.fact, order).evaluation;
  assert.deepEqual([e.state, e.decision, e.guarantee], ["decided", "approve", "approved"]);
  assert.equal(evaluateFraudGate([e]).status, "satisfied");
  const replay = applyFraudFact(e, vOld.fact, order);
  assert.deepEqual([replay.applied, replay.reason, replay.evaluation.decision], [false, "stale", "approve"]);
  const retrieved = await s.retrieve({ caseId: "chk_1" }, o);
  assert.ok(retrieved.ok && retrieved.value.decision === "approve");
});

test("Signifyd: review → decline holds always and adds the order hold once; reject on first scoring", async () => {
  const { fake, port: s } = signifyd();
  assert.ok((await s.submitSale(subject({}, "buyer+review@example.test"), o)).ok);
  const rejectHook = fake.resolveReview("chk_1", "REJECT");
  const decline = verifySignifydWebhook(fake.apiKey, rejectHook.rawBody, rejectHook.headers);
  assert.ok(decline.ok);
  const applied = applyFraudFact(evaluation({ state: "decided", decision: "review", holdUntilDecision: false }), decline.fact, { holdResolution: null, holdHighRiskOrders: true });
  assert.deepEqual([applied.evaluation.decision, applied.orderLevelHold, evaluateFraudGate([applied.evaluation]).status], ["decline", true, "active"]);
  const rejected = await s.submitSale(subject({ checkoutId: "chk_2", key: "k2" }, "buyer+reject@example.test"), o);
  assert.deepEqual(rejected, { ok: true, value: { caseId: "chk_2", decision: "decline", score: 940, guarantee: "declined", reasonCodes: ["SIGNIFYD_REJECT"] } });
});

test("Signifyd guarantee claim lifecycle: submitted → won or lost, never on an unguaranteed case, terminal once decided", async () => {
  const { fake, port: s } = signifyd();
  assert.ok((await s.submitSale(subject(), o)).ok);
  const claim = await s.submitClaim!({ key: "claim:dp_1", caseId: "chk_1", disputeId: "dp_1", reason: "fraudulent" }, o);
  assert.ok(claim.ok);
  assert.deepEqual(await s.submitClaim!({ key: "claim:dp_1", caseId: "chk_1", disputeId: "dp_1", reason: "fraudulent" }, o), claim);
  const order = { holdResolution: null, holdHighRiskOrders: true };
  let e = evaluation({ state: "decided", decision: "approve", guarantee: "submitted", providerCaseId: "chk_1", providerRevision: "2026-12-01T12:00:01.000Z" });
  const wonHook = fake.decideClaim(claim.value.claimId, "WON");
  const wonFact = verifySignifydWebhook(fake.apiKey, wonHook.rawBody, wonHook.headers);
  assert.ok(wonFact.ok);
  assert.deepEqual([wonFact.fact.guarantee, wonFact.fact.claimId, wonFact.fact.decision], ["won", claim.value.claimId, null]);
  e = applyFraudFact(e, wonFact.fact, order).evaluation;
  assert.deepEqual([e.guarantee, e.decision], ["won", "approve"]);
  assert.throws(() => fake.decideClaim(claim.value.claimId, "LOST"), /not open/);
  // A second dispute on the same case is lost.
  const second = await s.submitClaim!({ key: "claim:dp_2", caseId: "chk_1", disputeId: "dp_2", reason: "fraudulent" }, o);
  assert.ok(second.ok);
  const lost = fake.decideClaim(second.value.claimId, "LOST");
  const lostFact = verifySignifydWebhook(fake.apiKey, lost.rawBody, lost.headers);
  assert.ok(lostFact.ok && lostFact.fact.guarantee === "lost");
  // No claim without an approved guarantee.
  assert.ok((await s.submitSale(subject({ checkoutId: "chk_3", key: "k3" }, "buyer+review@example.test"), o)).ok);
  assert.deepEqual(await s.submitClaim!({ key: "claim:dp_3", caseId: "chk_3", disputeId: "dp_3", reason: "fraudulent" }, o), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
  assert.deepEqual(await s.submitClaim!({ key: "claim:dp_4", caseId: "chk_1", disputeId: "dp_4", reason: " " }, o), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
});

test("Signifyd lifecycle events enforce order: fulfilment needs a sale, nothing ships after a cancellation; returns carry exact amounts", async () => {
  const { fake, port: s } = signifyd();
  assert.deepEqual(await s.recordFulfillment({ key: "f0", caseId: "chk_1", fulfillmentId: "ful_1", carrier: null, tracking: null }, o), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
  assert.ok((await s.evaluatePreAuth!(subject(), o)).ok);
  assert.deepEqual(await s.recordFulfillment({ key: "f1", caseId: "chk_1", fulfillmentId: "ful_1", carrier: "DHL", tracking: "JD0001" }, o), { ok: false, error: { kind: "provider", code: "conflict", unknown: true } });
  assert.ok((await s.submitSale(subject(), o)).ok);
  assert.deepEqual(await s.recordFulfillment({ key: "f1", caseId: "chk_1", fulfillmentId: "ful_1", carrier: "DHL", tracking: "JD0001" }, o), { ok: true, value: undefined });
  assert.deepEqual(await s.recordReturn({ key: "r1", caseId: "chk_1", refundId: "ref_1", amount: { minor: 2500n, currency: "GBP" } }, o), { ok: true, value: undefined });
  assert.deepEqual(await s.recordReturn({ key: "r2", caseId: "chk_1", refundId: "ref_2", amount: { minor: 0n, currency: "GBP" } }, o), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
  assert.deepEqual(await s.recordCancellation({ key: "c1", caseId: "chk_1" }, o), { ok: true, value: undefined });
  assert.deepEqual(await s.recordFulfillment({ key: "f2", caseId: "chk_1", fulfillmentId: "ful_2", carrier: null, tracking: null }, o), { ok: false, error: { kind: "provider", code: "conflict", unknown: true } });
  assert.deepEqual(fake.cases.get("chk_1")!.fulfillments, ["ful_1"]);
  const sent = fake.requests.find(r => r.path === "/orders/events/sales")!.body as {
    purchase: { totalPrice: number; products: { itemPrice: number }[] };
    userAccount: { username: string; email: string };
    transactions: { amount: number; transactionId?: string; gatewayStatusCode?: string; verifications?: unknown }[];
  };
  assert.equal(sent.purchase.totalPrice, 249.99);
  assert.deepEqual(sent.purchase.products.map(p => p.itemPrice), [25, 199.99]);
  assert.equal(sent.userAccount.username, "buyer+pii@example.test");
  assert.equal(sent.transactions[0].amount, 249.99);
  assert.equal(sent.transactions[0].transactionId, "txn_1");
  assert.equal(sent.transactions[0].gatewayStatusCode, "SUCCESS");

  const checkoutReq = fake.requests.find(r => r.path === "/orders/events/checkouts")!.body as {
    transactions: Record<string, unknown>[];
  };
  assert.equal(checkoutReq.transactions[0].amount, 249.99);
  assert.equal("transactionId" in checkoutReq.transactions[0], false);
  assert.equal("gatewayStatusCode" in checkoutReq.transactions[0], false);
  assert.equal("verifications" in checkoutReq.transactions[0], false);

  const fulfillmentReq = fake.requests.filter(r => r.path === "/orders/events/fulfillments" && (r.body as { fulfillmentStatus?: string })?.fulfillmentStatus === "COMPLETE").at(-2)!.body as {
    fulfillmentStatus: string;
    fulfillments: { shipmentId: string; shipmentStatus: string; carrier?: string; trackingNumbers: string[] }[];
  };
  assert.deepEqual(fulfillmentReq.fulfillments, [{ shipmentId: "ful_1", shipmentStatus: "IN_TRANSIT", carrier: "DHL", trackingNumbers: ["JD0001"] }]);

  const returnReq = fake.requests.find(r => r.path === "/orders/events/returns/records")!.body as {
    returnId: string; returnStatus: string; refund: { amount: number; currency: string; method: string };
  };
  assert.deepEqual(returnReq, {
    orderId: "chk_1", returnId: "ref_1", returnStatus: "REFUNDED",
    refund: { amount: 25, currency: "GBP", method: "ORIGINAL_PAYMENT_INSTRUMENT" },
  });

  const cancelReq = fake.requests.find(r => r.path === "/orders/events/fulfillments" && (r.body as { fulfillmentStatus?: string })?.fulfillmentStatus === "CANCELED")!.body as {
    orderId: string; fulfillmentStatus: string; fulfillments: unknown[];
  };
  assert.deepEqual(cancelReq, { orderId: "chk_1", fulfillmentStatus: "CANCELED", fulfillments: [] });
});

test("Signifyd OpenAPI v3 wire contracts: decision path, chargebacks, v3 coverage, userAccount omission and v3 claim webhooks", async () => {
  const { fake, port: s } = signifyd();
  const anon = subject({ checkoutId: "chk_anon", key: "k_anon", buyer: { email: null, phone: null } });
  const scored = await s.submitSale(anon, o);
  assert.ok(scored.ok && scored.value.guarantee === "approved");
  const saleReq = fake.requests.find(r => r.path === "/orders/events/sales")!.body as Record<string, unknown>;
  assert.equal("userAccount" in saleReq, false);

  const retrieved = await s.retrieve({ caseId: "chk_anon" }, o);
  assert.ok(retrieved.ok && retrieved.value.decision === "approve" && retrieved.value.guarantee === "approved");
  assert.equal(fake.requests.at(-1)!.path, "/orders/chk_anon/decision");

  const claim = await s.submitClaim!({
    key: "claim:dp_v3", caseId: "chk_anon", disputeId: "dp_v3", reason: "fraudulent", amount: { minor: 24999n, currency: "GBP" },
  }, o);
  assert.ok(claim.ok);
  const claimReq = fake.requests.find(r => r.path === "/orders/events/chargebacks")!;
  assert.deepEqual(claimReq.body, {
    orderId: "chk_anon",
    chargebackId: "dp_v3",
    chargeback: { amount: { amount: 249.99, currencyCode: "GBP" }, reason: { processorReasonDescription: "fraudulent" } },
  });

  const v3Allow = fake.sign({
    orderId: "chk_anon",
    decision: { checkpointAction: "ALLOW", score: 110, checkpointActionReason: "SIGNIFYD_ACCEPT", createdAt: "2026-12-02T10:00:00.000Z" },
    coverage: { fraudChargebacks: { amount: 249.99, currency: "GBP" } },
  });
  const parsedAllow = verifySignifydWebhook(fake.apiKey, v3Allow.rawBody, v3Allow.headers);
  assert.ok(parsedAllow.ok && parsedAllow.fact.decision === "approve" && parsedAllow.fact.guarantee === "approved");

  const v3Deny = fake.sign({
    orderId: "chk_anon",
    decision: { checkpointAction: "DENY", score: 950, checkpointActionReason: "SIGNIFYD_REJECT", createdAt: "2026-12-02T10:01:00.000Z" },
    coverage: {},
  });
  const parsedDeny = verifySignifydWebhook(fake.apiKey, v3Deny.rawBody, v3Deny.headers);
  assert.ok(parsedDeny.ok && parsedDeny.fact.decision === "decline" && parsedDeny.fact.guarantee === "declined");

  for (const [status, disposition, expected] of [
    ["PENDING", undefined, "submitted"],
    ["NEED_MORE_INFO", undefined, "submitted"],
    ["CANCELLED", undefined, "declined"],
    ["CLOSED", "APPROVED", "won"],
    ["CLOSED", "DECLINED", "lost"],
  ] as const) {
    const hook = fake.sign({
      orderId: "chk_anon",
      updatedAt: "2026-12-02T10:05:00.000Z",
      chargebackCaseSummary: { claimSummary: { signifydClaimId: 9001, status, ...(disposition ? { disposition } : {}), updatedAt: "2026-12-02T10:05:00.000Z" } },
    });
    const verified = verifySignifydWebhook(fake.apiKey, hook.rawBody, hook.headers);
    assert.ok(verified.ok, `${status}/${disposition}`);
    assert.equal(verified.fact.claimId, "9001");
    assert.equal(verified.fact.guarantee, expected);
  }
});

test("Signifyd failures: timeouts are unknown and never retried, lost responses too, malformed bodies refused; no PII or key leaks", async () => {
  const { fake, port: s } = signifyd();
  for (const fault of ["timeout", "lose_response"] as const) {
    fake.failNext = fault;
    const calls = fake.calls;
    const result = await s.submitSale(subject({ checkoutId: `chk_${fault}`, key: fault }), { timeoutMs: 50, retries: 1 });
    assert.deepEqual(result, { ok: false, error: { kind: "retryable", code: "timeout", outcome: "unknown" } });
    assert.equal(fake.calls, calls + 1);
  }
  assert.equal(fake.cases.has("chk_lose_response"), true);
  fake.failNext = "malformed";
  const bad = await s.submitSale(subject({ checkoutId: "chk_m", key: "m" }), o);
  assert.deepEqual(bad, { ok: false, error: { kind: "provider", code: "malformed", unknown: true } });
  fake.failNext = 401;
  assert.deepEqual(await s.submitSale(subject(), o), { ok: false, error: { kind: "provider", code: "configuration", unknown: false } });
  fake.failNext = 503;
  assert.deepEqual(await s.retrieve({ caseId: "chk_lose_response" }, { timeoutMs: 2000, retries: 1 }), { ok: true, value: { caseId: "chk_lose_response", decision: "approve", score: 120, guarantee: "approved", reasonCodes: ["SIGNIFYD_ACCEPT"] } });
  assert.deepEqual(await s.submitSale(subject({ amount: { minor: 1n, currency: "ZZZ" } }), o), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
  const results = [await s.submitSale(subject(), o), await s.retrieve({ caseId: "chk_1" }, o), bad];
  const facts = [verifySignifydWebhook(fake.apiKey, fake.decisionWebhook("chk_1").rawBody, fake.decisionWebhook("chk_1").headers)];
  const out = stringify([results, facts, s.accountRef]);
  for (const secret of [...PII, fake.apiKey]) assert.ok(!out.includes(secret), secret);
  // Auth is Basic with the team key; the key is never in a body.
  for (const r of fake.requests) assert.ok(!stringify(r.body).includes(fake.apiKey));
  assert.throws(() => signifydFraudProvider({ apiKey: "k", environment: "production", transport: fake.transport, env: {} }), /unavailable/);
  assert.equal(signifydFraudProvider({ apiKey: "k", environment: "production", transport: fake.transport, env: { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" } }).live, true);
  assert.throws(() => signifydFraudProvider({ apiKey: "a:b", environment: "sandbox" }), /Invalid Signifyd configuration/);
  assert.deepEqual(closedReasonCodes(["OK_1", "bad code", "OK_1", 3, "x".repeat(65), ...Array.from({ length: 40 }, (_, i) => `R${i}`)]).length, 32);
});

// ---- NoFraud ---------------------------------------------------------------------------------------------------------------------------------------

function nofraud() {
  const fake = new FakeNoFraud("nofraud-token-XYZ789", "nofraud-webhook-secret-QRS");
  return { fake, port: noFraudFraudProvider({ apiKey: fake.apiKey, environment: "sandbox", webhookSecret: fake.webhookSecret, transport: fake.transport }) };
}

test("NoFraud direct transactions normalize pass, review, fail and fraud; unknown values never approve", async () => {
  const { fake, port: n } = nofraud();
  const cases = [["buyer@example.test", "approve"], ["buyer+review@example.test", "review"], ["buyer+fail@example.test", "decline"], ["buyer+fraud@example.test", "decline"]] as const;
  for (const [i, [email, decision]] of cases.entries()) {
    const result = await n.submitSale(subject({ checkoutId: `chk_${i}`, key: `k${i}` }, email), o);
    assert.deepEqual(result, { ok: true, value: { caseId: `chk_${i}`, decision, score: null, guarantee: null, reasonCodes: [] } });
  }
  assert.equal(fake.transactions.size, 4);
  // A replay of the same invoice is the same transaction.
  assert.ok((await n.submitSale(subject({ checkoutId: "chk_0", key: "k0" }), o)).ok);
  assert.equal(fake.transactions.size, 4);
  assert.deepEqual(["pass", "PASS", "review", "fail", "fraud", "error", "allow", null].map(noFraudDecision), ["approve", "approve", "review", "decline", "decline", "review", "review", "review"]);
  const body = fake.requests[0].body as { amount: string; lineItems: { price: string }[]; order: { invoiceNumber: string } };
  assert.deepEqual([body.amount, body.lineItems.map(l => l.price), body.order.invoiceNumber], ["249.99", ["25.00", "199.99"], "chk_0"]);
});

test("NoFraud review resolves by status polling and by signed webhook; tampered, wrong-secret and unsigned webhooks fail", async () => {
  const { fake, port: n } = nofraud();
  assert.ok((await n.submitSale(subject({}, "buyer+review@example.test"), o)).ok);
  const pending = await n.retrieve({ caseId: "chk_1" }, o);
  assert.ok(pending.ok && pending.value.decision === "review");
  const before = fake.webhook("chk_1");
  const hook = fake.resolveReview("chk_1", "pass");
  const polled = await n.retrieve({ caseId: "chk_1" }, o);
  assert.ok(polled.ok && polled.value.decision === "approve");
  const verified = verifyNoFraudWebhook(fake.webhookSecret, hook.rawBody, hook.headers);
  assert.ok(verified.ok);
  assert.deepEqual([verified.fact.provider, verified.fact.caseId, verified.fact.decision], ["nofraud", "chk_1", "approve"]);
  const stale = verifyNoFraudWebhook(fake.webhookSecret, before.rawBody, before.headers);
  assert.ok(stale.ok);
  const order = { holdResolution: null, holdHighRiskOrders: true };
  let e = evaluation({ provider: "nofraud", state: "decided", decision: "review", providerCaseId: "chk_1" });
  e = applyFraudFact(e, verified.fact, order).evaluation;
  assert.equal(applyFraudFact(e, stale.fact, order).reason, "stale");
  assert.equal(evaluateFraudGate([e]).status, "satisfied");
  assert.deepEqual(verifyNoFraudWebhook(fake.webhookSecret, hook.rawBody.replace("pass", "fail"), hook.headers), { ok: false, reason: "bad_signature" });
  assert.deepEqual(verifyNoFraudWebhook("other-secret", hook.rawBody, hook.headers), { ok: false, reason: "bad_signature" });
  const forged = fake.sign(JSON.parse(hook.rawBody), "other-secret");
  assert.deepEqual(verifyNoFraudWebhook(fake.webhookSecret, forged.rawBody, forged.headers), { ok: false, reason: "bad_signature" });
  assert.deepEqual(verifyNoFraudWebhook(fake.webhookSecret, hook.rawBody, {}), { ok: false, reason: "missing_signature" });
  assert.deepEqual(verifyNoFraudWebhook(fake.webhookSecret, hook.rawBody, { "x-nofraud-signature": "zz" }), { ok: false, reason: "bad_signature" });
  assert.deepEqual(verifyNoFraudWebhook(undefined, hook.rawBody, hook.headers), { ok: false, reason: "not_configured" });
  const odd = fake.sign({ invoice_number: "chk_1" });
  assert.deepEqual(verifyNoFraudWebhook(fake.webhookSecret, odd.rawBody, odd.headers), { ok: false, reason: "malformed" });
  // review → fail on a second case.
  assert.ok((await n.submitSale(subject({ checkoutId: "chk_2", key: "k2" }, "buyer+review@example.test"), o)).ok);
  const failHook = fake.resolveReview("chk_2", "fail");
  const failed = verifyNoFraudWebhook(fake.webhookSecret, failHook.rawBody, failHook.headers);
  assert.ok(failed.ok && failed.fact.decision === "decline");
});

test("NoFraud lifecycle, host separation, failures and zero PII or token leakage", async () => {
  const { fake, port: n } = nofraud();
  assert.ok((await n.submitSale(subject(), o)).ok);
  const calls = fake.calls;
  assert.deepEqual(await n.recordFulfillment({ key: "f", caseId: "chk_1", fulfillmentId: "ful_1", carrier: null, tracking: null }, o), { ok: true, value: undefined });
  assert.deepEqual(await n.recordReturn({ key: "r", caseId: "chk_1", refundId: "ref_1", amount: { minor: 100n, currency: "GBP" } }, o), { ok: true, value: undefined });
  assert.equal(fake.calls, calls);
  assert.deepEqual(await n.recordCancellation({ key: "c", caseId: "chk_1" }, o), { ok: true, value: undefined });
  assert.equal([...fake.transactions.values()][0].cancelled, true);
  assert.deepEqual(await n.recordCancellation({ key: "c", caseId: "chk_missing" }, o), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
  fake.failNext = "timeout";
  assert.deepEqual(await n.submitSale(subject({ checkoutId: "chk_t", key: "t" }), { timeoutMs: 50, retries: 1 }), { ok: false, error: { kind: "retryable", code: "timeout", outcome: "unknown" } });
  fake.failNext = "lose_response";
  assert.deepEqual(await n.submitSale(subject({ checkoutId: "chk_l", key: "l" }), { timeoutMs: 50, retries: 1 }), { ok: false, error: { kind: "retryable", code: "timeout", outcome: "unknown" } });
  fake.failNext = "malformed";
  assert.deepEqual(await n.submitSale(subject({ checkoutId: "chk_m", key: "m" }), o), { ok: false, error: { kind: "provider", code: "malformed", unknown: true } });
  // Production needs the live opt-in, and a production adapter never reaches the sandbox double.
  assert.throws(() => noFraudFraudProvider({ apiKey: "k", environment: "production", transport: fake.transport, env: {} }), /unavailable/);
  const live = noFraudFraudProvider({ apiKey: fake.apiKey, environment: "production", transport: fake.transport, env: { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" } });
  assert.equal(live.live, true);
  assert.deepEqual(await live.submitSale(subject(), o), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
  assert.equal(NOFRAUD_HOSTS.sandbox, "https://apitest.nofraud.com");
  const wrong = noFraudFraudProvider({ apiKey: "wrong-token-000", environment: "sandbox", transport: fake.transport });
  const refused = await wrong.submitSale(subject(), o);
  assert.deepEqual(refused, { ok: false, error: { kind: "provider", code: "configuration", unknown: false } });
  const out = stringify([await n.submitSale(subject(), o), await n.retrieve({ caseId: "chk_1" }, o), refused, n.accountRef,
    verifyNoFraudWebhook(fake.webhookSecret, fake.webhook("chk_1").rawBody, fake.webhook("chk_1").headers)]);
  for (const secret of [...PII, fake.apiKey, fake.webhookSecret, "wrong-token-000"]) assert.ok(!out.includes(secret), secret);
});

test("Signifyd rejects oversized and invalid UTF-8 responses before interpreting JSON", async () => {
  const prefix = Buffer.from('{"note":"');
  for (const payload of [Buffer.alloc(4 * 1024 * 1024, 97), Buffer.from([0xff])]) {
    const transport = async () => new Response(Buffer.concat([prefix, payload, Buffer.from('"}')]));
    const port = signifydFraudProvider({ apiKey: "test", environment: "sandbox", transport });
    assert.deepEqual(await port.recordCancellation({ key: "c1", caseId: "chk_1" }, o), {
      ok: false, error: { kind: "provider", code: "malformed", unknown: true },
    });
  }
});
