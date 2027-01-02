import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { isBraintreeRefundCorrelationTagForKey } from "./braintree-adapter.ts";
import { braintreeRefundOrderId } from "./braintree-operations.ts";
import { isPayPalRefundCorrelationTagForKey, paypalRefundAttemptCustomId } from "./paypal-adapter.ts";
import type { PaymentState } from "./port.ts";
import contractFixtures from "./reconciliation-contract.fixtures.json" with { type: "json" };
import {
  allowedResolutionsForReconciliationItem,
  assertCoherentResolveResponse,
  getReconciliationOperationSpec,
  hasPositiveManualSettlementEvidence,
  parseOrderAuthorizationOpKey,
  RECONCILIATION_OPERATION_SPECS,
  validateReconciliationResolveResponse,
  verifyDirectRefundAttribution,
  type ReconciliationResolution,
  type ReconciliationResolveResponse,
} from "./reconciliation-contract.ts";

describe("RECONCILIATION_OPERATION_SPECS", () => {
  test("every supported operation has strictly disjoint confirm and mark_failed payment states and excludes non-terminal states", () => {
    const nonTerminal: readonly PaymentState[] = ["open", "action", "processing"];
    for (const [op, spec] of Object.entries(RECONCILIATION_OPERATION_SPECS)) {
      const confirmSet = new Set(spec.confirmPaymentStates);
      const failSet = new Set(spec.markFailedPaymentStates);
      for (const state of confirmSet) {
        assert.equal(failSet.has(state), false, `${op}: state ${state} cannot be both confirm and mark_failed`);
        assert.equal(nonTerminal.includes(state), false, `${op}: confirm must exclude non-terminal state ${state}`);
      }
      for (const state of failSet) {
        assert.equal(nonTerminal.includes(state), false, `${op}: mark_failed must exclude non-terminal state ${state}`);
      }
    }
  });

  test("capture and order_capture require paid on confirm and forbid paid on mark_failed", () => {
    for (const op of ["capture", "order_capture"]) {
      const spec = getReconciliationOperationSpec(op);
      assert.ok(spec);
      assert.equal(spec.family, "manual_capture");
      assert.deepEqual(spec.confirmPaymentStates, ["paid"]);
      assert.equal(spec.confirmPaymentStates.includes("authorized"), false);
      assert.equal(spec.confirmPaymentStates.includes("voided"), false);
      assert.equal(spec.markFailedPaymentStates.includes("paid"), false);
      assert.equal(spec.markFailedPaymentStates.includes("authorized"), true);
      assert.equal(spec.markFailedPaymentStates.includes("declined"), true);
      assert.equal(spec.markFailedPaymentStates.includes("voided"), true);
      assert.equal(spec.markFailedPaymentStates.includes("expired"), true);
    }
  });

  test("void and order_void require voided on confirm and forbid voided on mark_failed", () => {
    for (const op of ["void", "order_void"]) {
      const spec = getReconciliationOperationSpec(op);
      assert.ok(spec);
      assert.equal(spec.family, "manual_void");
      assert.deepEqual(spec.confirmPaymentStates, ["voided"]);
      assert.equal(spec.confirmPaymentStates.includes("authorized"), false);
      assert.equal(spec.confirmPaymentStates.includes("paid"), false);
      assert.equal(spec.markFailedPaymentStates.includes("voided"), false);
      assert.equal(spec.markFailedPaymentStates.includes("authorized"), true);
      assert.equal(spec.markFailedPaymentStates.includes("paid"), true);
      assert.equal(spec.markFailedPaymentStates.includes("declined"), true);
      assert.equal(spec.markFailedPaymentStates.includes("expired"), true);
    }
  });

  test("confirm and payment respect checkout capture mode and fail closed on unknown operations", () => {
    for (const op of ["confirm", "payment"]) {
      assert.deepEqual(getReconciliationOperationSpec(op, { captureMethod: "automatic" })?.confirmPaymentStates, ["paid"]);
      assert.deepEqual(getReconciliationOperationSpec(op, { captureMethod: "manual" })?.confirmPaymentStates, ["paid", "authorized"]);
      assert.deepEqual(getReconciliationOperationSpec(op)?.markFailedPaymentStates, ["declined", "voided", "expired"]);
    }
    assert.equal(getReconciliationOperationSpec("createSession"), null);
    assert.equal(getReconciliationOperationSpec("reconciliation_reversal_claim"), null);
    assert.equal(getReconciliationOperationSpec("bogus"), null);
  });
});

describe("parseOrderAuthorizationOpKey & hasPositiveManualSettlementEvidence", () => {
  test("parses canonical order authorization keys and rejects malformed keys", () => {
    const orderId = randomUUID();
    const requestId = randomUUID();
    assert.deepEqual(parseOrderAuthorizationOpKey(`order:${orderId}:${requestId}:2500`), {
      orderId,
      requestId,
      amountMinor: 2500n,
    });
    assert.equal(parseOrderAuthorizationOpKey("paypal_confirm_123"), null);
    assert.equal(parseOrderAuthorizationOpKey(`order:not-a-uuid:${requestId}:2500`), null);
    assert.equal(parseOrderAuthorizationOpKey(`order:${orderId}:${requestId}:0`), null);
    assert.equal(parseOrderAuthorizationOpKey(`order:${orderId}:${requestId}:-5`), null);
  });

  test("requires both order financial state and succeeded ledger transaction", () => {
    assert.equal(hasPositiveManualSettlementEvidence("manual_capture", { financialStatus: "paid", capturedMinor: 2500n }, true), true);
    assert.equal(hasPositiveManualSettlementEvidence("manual_capture", { financialStatus: "paid", capturedMinor: 2500n }, false), false);
    assert.equal(hasPositiveManualSettlementEvidence("manual_capture", { financialStatus: "authorized", capturedMinor: 0n }, true), false);
    assert.equal(hasPositiveManualSettlementEvidence("manual_capture", { financialStatus: "paid", capturedMinor: 0n }, true), false);
    assert.equal(hasPositiveManualSettlementEvidence("manual_void", { financialStatus: "voided", capturedMinor: 0n }, true), true);
    assert.equal(hasPositiveManualSettlementEvidence("manual_void", { financialStatus: "voided", capturedMinor: 0n }, false), false);
    assert.equal(hasPositiveManualSettlementEvidence("manual_void", { financialStatus: "authorized", capturedMinor: 0n }, true), false);
    assert.equal(hasPositiveManualSettlementEvidence("manual_void", { financialStatus: "paid", capturedMinor: 2500n }, true), false);
  });
});

describe("verifyDirectRefundAttribution", () => {
  test("enforces PayPal and Braintree correlation tags for unbound and already-bound refunds", () => {
    const refundA = randomUUID();
    const refundB = randomUUID();

    // PayPal
    assert.equal(verifyDirectRefundAttribution({
      provider: "paypal",
      refundId: refundA,
      alreadyBound: false,
      correlationTag: paypalRefundAttemptCustomId(refundA, 1),
      matchesRefundKey: isPayPalRefundCorrelationTagForKey,
    }).ok, true);
    assert.equal(verifyDirectRefundAttribution({
      provider: "paypal",
      refundId: refundA,
      alreadyBound: false,
      correlationTag: paypalRefundAttemptCustomId(refundA, 3),
      matchesRefundKey: isPayPalRefundCorrelationTagForKey,
    }).ok, true);
    assert.equal(verifyDirectRefundAttribution({
      provider: "paypal",
      refundId: refundA,
      alreadyBound: false,
      correlationTag: paypalRefundAttemptCustomId(refundB, 1),
      matchesRefundKey: isPayPalRefundCorrelationTagForKey,
    }).ok, false);
    assert.equal(verifyDirectRefundAttribution({
      provider: "paypal",
      refundId: refundA,
      alreadyBound: false,
      correlationTag: null,
      matchesRefundKey: isPayPalRefundCorrelationTagForKey,
    }).ok, false);
    assert.equal(verifyDirectRefundAttribution({
      provider: "paypal",
      refundId: refundA,
      alreadyBound: true,
      correlationTag: null,
      matchesRefundKey: isPayPalRefundCorrelationTagForKey,
    }).ok, true);
    assert.equal(verifyDirectRefundAttribution({
      provider: "paypal",
      refundId: refundA,
      alreadyBound: true,
      correlationTag: paypalRefundAttemptCustomId(refundB, 1),
      matchesRefundKey: isPayPalRefundCorrelationTagForKey,
    }).ok, false);

    // Braintree
    assert.equal(verifyDirectRefundAttribution({
      provider: "braintree",
      refundId: refundA,
      alreadyBound: false,
      correlationTag: braintreeRefundOrderId(refundA),
      matchesRefundKey: isBraintreeRefundCorrelationTagForKey,
    }).ok, true);
    assert.equal(verifyDirectRefundAttribution({
      provider: "braintree",
      refundId: refundA,
      alreadyBound: false,
      correlationTag: braintreeRefundOrderId(refundB),
      matchesRefundKey: isBraintreeRefundCorrelationTagForKey,
    }).ok, false);
    assert.equal(verifyDirectRefundAttribution({
      provider: "braintree",
      refundId: refundA,
      alreadyBound: false,
      correlationTag: null,
      matchesRefundKey: isBraintreeRefundCorrelationTagForKey,
    }).ok, false);
    assert.equal(verifyDirectRefundAttribution({
      provider: "braintree",
      refundId: refundA,
      alreadyBound: true,
      correlationTag: null,
      matchesRefundKey: isBraintreeRefundCorrelationTagForKey,
    }).ok, true);
    assert.equal(verifyDirectRefundAttribution({
      provider: "braintree",
      refundId: refundA,
      alreadyBound: true,
      correlationTag: braintreeRefundOrderId(refundB),
      matchesRefundKey: isBraintreeRefundCorrelationTagForKey,
    }).ok, false);
  });
});

describe("assertCoherentResolveResponse", () => {
  const base: ReconciliationResolveResponse = {
    ok: true,
    operationId: "op_test",
    provider: "braintree",
    resolution: "confirm",
    state: "confirmed",
    resolutionStatus: "resolved",
    resolved: true,
    providerStatus: "settled",
    nextDueAt: null,
    providerReferenceId: "tx_123",
    resolvedBy: "person:owner",
    resolvedAt: "2026-01-01T00:00:00.000Z",
  };

  test("accepts coherent terminal and pending responses", () => {
    assert.equal(assertCoherentResolveResponse(base).resolved, true);
    assert.equal(assertCoherentResolveResponse({
      ...base,
      state: "reconciling",
      resolutionStatus: "provider_pending",
      resolved: false,
      providerStatus: "submitted_for_settlement",
      nextDueAt: "2026-01-01T00:05:00.000Z",
    }).resolved, false);
    assert.equal(assertCoherentResolveResponse({
      ...base,
      resolution: "refund_or_void",
      state: "reconciling",
      resolutionStatus: "checkout_release_pending",
      resolved: false,
      providerStatus: "voided",
      nextDueAt: "2026-01-01T00:05:00.000Z",
      checkoutReleased: false,
    }).checkoutReleased, false);
    assert.equal(assertCoherentResolveResponse({
      ...base,
      resolution: "bind_candidate",
      state: "needs_manual_resolution",
      resolutionStatus: "provider_failed",
      resolved: false,
      providerStatus: "failed",
      nextDueAt: null,
    }).resolved, false);
  });

  test("rejects contradictory combinations including audit v5 P1-6 payload", () => {
    assert.throws(() => assertCoherentResolveResponse({
      ...base,
      state: "reconciling",
      resolutionStatus: "resolved",
      resolved: true,
      providerStatus: "pending",
      nextDueAt: null,
      checkoutReleased: false,
    }), /Incoherent/);
    assert.throws(() => assertCoherentResolveResponse({
      ...base,
      nextDueAt: "2026-01-01T00:05:00.000Z",
    }), /nextDueAt=null/);
    assert.throws(() => assertCoherentResolveResponse({
      ...base,
      providerStatus: "submitted_for_settlement",
    }), /forbids providerStatus/);
    assert.throws(() => assertCoherentResolveResponse({
      ...base,
      checkoutReleased: false,
    }), /checkoutReleased=false/);
    assert.throws(() => assertCoherentResolveResponse({
      ...base,
      resolution: "mark_failed",
      state: "confirmed",
    }), /requires state=refused/);
    assert.throws(() => assertCoherentResolveResponse({
      ...base,
      state: "confirmed",
      resolutionStatus: "provider_pending",
      resolved: false,
      nextDueAt: "2026-01-01T00:05:00.000Z",
    }), /forbids terminal state/);
    assert.throws(() => assertCoherentResolveResponse({
      ...base,
      state: "reconciling",
      resolutionStatus: "provider_pending",
      resolved: false,
      nextDueAt: null,
    }), /non-null nextDueAt/);
  });

  test("rejects every status outside the positive allowlists on confirm, bind_candidate, and refund_or_void when resolved=true", () => {
    const disallowedForPositiveResolutions = [
      "pending",
      "processing",
      "submitted",
      "submitted_for_settlement",
      "settling",
      "pendingsettlement",
      "capturedpendingsettlement",
      "pending_settlement",
      "pending_provider",
      "created",
      "saved",
      "approved",
      "payer_action_required",
      "authorizing",
      "action",
      "requires_action",
      "requires_capture",
      "requires_confirmation",
      "requires_payment_method",
      "requires_review",
      "reconciling",
      "queued",
      "in_progress",
      "unknown",
      "failed",
      "declined",
      "denied",
      "error",
      "refused",
      "rejected",
      "expired",
      "cancelled",
      "canceled",
      "settlement_declined",
      "processor_declined",
      "gateway_rejected",
      "authorization_expired",
      "payment_failed",
      "not_found",
      "absent",
      "arbitrary_unknown_gateway_state",
      "  PENDING_SETTLEMENT  ",
      "CapturedPendingSettlement",
      "  REQUIRES_REVIEW  ",
    ];
    for (const providerStatus of disallowedForPositiveResolutions) {
      for (const [resolution, state] of [
        ["confirm", "confirmed"],
        ["bind_candidate", "confirmed"],
        ["refund_or_void", "refused"],
      ] as const) {
        assert.throws(() => assertCoherentResolveResponse({
          ...base,
          provider: "braintree",
          resolution,
          state,
          resolutionStatus: "resolved",
          resolved: true,
          providerStatus,
        }), /forbids providerStatus/, `must reject ${providerStatus} on resolved ${resolution}`);
      }
    }
    assert.throws(() => assertCoherentResolveResponse({
      ...base,
      providerStatus: null,
    }), /forbids providerStatus/);
    assert.throws(() => assertCoherentResolveResponse({
      ...base,
      providerStatus: "   ",
    }), /forbids providerStatus/);
  });

  test("enforces operation-narrowed positive allowlists across all four operation families", () => {
    // capture / order_capture
    for (const operation of ["capture", "order_capture"] as const) {
      for (const okStatus of ["paid", "settled", "captured", "completed", "succeeded"]) {
        assert.equal(assertCoherentResolveResponse({ ...base, operation, resolution: "confirm", state: "confirmed", providerStatus: okStatus }).resolved, true);
      }
      for (const badStatus of ["authorized", "voided", "refunded", "pending", "failed", "cancelled", "requires_review"]) {
        assert.throws(() => assertCoherentResolveResponse({ ...base, operation, resolution: "confirm", state: "confirmed", providerStatus: badStatus }), /forbids providerStatus/);
      }
      for (const okFail of ["authorized", "declined", "voided", "expired", "failed", "canceled", "cancelled", "authorization_expired", "payment_failed", "not_found", "absent"]) {
        assert.equal(assertCoherentResolveResponse({ ...base, operation, resolution: "mark_failed", state: "refused", providerStatus: okFail }).resolved, true);
      }
      for (const badFail of ["paid", "settled", "captured", "completed", "succeeded", "pending", "requires_review"]) {
        assert.throws(() => assertCoherentResolveResponse({ ...base, operation, resolution: "mark_failed", state: "refused", providerStatus: badFail }), /forbids providerStatus/);
      }
    }

    // void / order_void
    for (const operation of ["void", "order_void"] as const) {
      assert.equal(assertCoherentResolveResponse({ ...base, operation, resolution: "confirm", state: "confirmed", providerStatus: "voided" }).resolved, true);
      for (const badStatus of ["paid", "authorized", "settled", "captured", "completed", "succeeded", "refunded", "cancelled", "canceled"]) {
        assert.throws(() => assertCoherentResolveResponse({ ...base, operation, resolution: "confirm", state: "confirmed", providerStatus: badStatus }), /forbids providerStatus/);
      }
      for (const okFail of ["authorized", "paid", "declined", "expired", "failed", "denied", "refused", "rejected", "settlement_declined", "authorization_expired", "payment_failed", "not_found", "absent"]) {
        assert.equal(assertCoherentResolveResponse({ ...base, operation, resolution: "mark_failed", state: "refused", providerStatus: okFail }).resolved, true);
      }
      for (const badFail of ["voided", "canceled", "cancelled", "pending", "requires_review"]) {
        assert.throws(() => assertCoherentResolveResponse({ ...base, operation, resolution: "mark_failed", state: "refused", providerStatus: badFail }), /forbids providerStatus/);
      }
    }

    // refund & external_refund (paypal/braintree allow confirm + mark_failed; stripe disallows confirm on both)
    for (const operation of ["refund", "external_refund"] as const) {
      for (const provider of ["paypal", "braintree"] as const) {
        for (const okStatus of ["succeeded", "completed", "refunded", "settled"]) {
          assert.equal(assertCoherentResolveResponse({ ...base, provider, operation, resolution: "confirm", state: "confirmed", providerStatus: okStatus }).resolved, true);
        }
        for (const badStatus of ["paid", "authorized", "voided", "captured", "pending", "failed", "cancelled"]) {
          assert.throws(() => assertCoherentResolveResponse({ ...base, provider, operation, resolution: "confirm", state: "confirmed", providerStatus: badStatus }), /forbids providerStatus/);
        }
        for (const badFail of ["paid", "authorized", "succeeded", "completed", "refunded", "settled", "pending", "requires_review"]) {
          assert.throws(() => assertCoherentResolveResponse({ ...base, provider, operation, resolution: "mark_failed", state: "refused", providerStatus: badFail }), /forbids providerStatus/);
        }
        assert.equal(assertCoherentResolveResponse({ ...base, provider, operation, resolution: "mark_failed", state: "refused", providerStatus: "failed" }).resolved, true);
      }
      assert.throws(() => assertCoherentResolveResponse({ ...base, provider: "stripe", operation, resolution: "confirm", state: "confirmed", providerStatus: "refunded" }), /not allowed for provider=stripe/);
      assert.throws(() => assertCoherentResolveResponse({
        ...base,
        provider: "stripe",
        operation,
        resolution: "confirm",
        state: "reconciling",
        resolutionStatus: "provider_pending",
        resolved: false,
        providerStatus: "pending",
        nextDueAt: "2026-01-01T00:05:00.000Z",
      }), /not allowed for provider=stripe/);
    }
    assert.throws(() => assertCoherentResolveResponse({ ...base, provider: "stripe", operation: "external_refund", resolution: "mark_failed", state: "refused", providerStatus: "failed" }), /not allowed for provider=stripe/);
    assert.equal(assertCoherentResolveResponse({ ...base, provider: "stripe", operation: "refund", resolution: "mark_failed", state: "refused", providerStatus: "failed" }).resolved, true);

    // refund_poll / credit: mark_failed ONLY (confirm and bind_candidate forbidden for resolved=true and resolved=false)
    for (const operation of ["refund_poll", "credit"] as const) {
      assert.equal(assertCoherentResolveResponse({ ...base, operation, resolution: "mark_failed", state: "refused", providerStatus: "failed" }).resolved, true);
      for (const badFail of ["paid", "authorized", "succeeded", "completed", "refunded", "settled", "pending", "requires_review"]) {
        assert.throws(() => assertCoherentResolveResponse({ ...base, operation, resolution: "mark_failed", state: "refused", providerStatus: badFail }), /forbids providerStatus/);
      }
      for (const badRes of ["confirm", "bind_candidate"] as const) {
        assert.throws(() => assertCoherentResolveResponse({ ...base, operation, resolution: badRes, state: "confirmed", providerStatus: "refunded" }), /not allowed for operation=/);
        assert.throws(() => assertCoherentResolveResponse({
          ...base,
          operation,
          resolution: badRes,
          state: "reconciling",
          resolutionStatus: "provider_pending",
          resolved: false,
          providerStatus: "pending",
          nextDueAt: "2026-01-01T00:05:00.000Z",
        }), /not allowed for operation=/);
      }
    }

    // confirm / payment / authorize / chargeMit (ONLY confirm allows refund_or_void)
    for (const operation of ["confirm", "payment", "authorize"] as const) {
      assert.equal(assertCoherentResolveResponse({ ...base, operation, resolution: "confirm", state: "confirmed", providerStatus: "authorized" }).resolved, true);
      assert.equal(assertCoherentResolveResponse({ ...base, operation, resolution: "confirm", state: "confirmed", providerStatus: "paid" }).resolved, true);
      assert.throws(() => assertCoherentResolveResponse({ ...base, operation, resolution: "confirm", state: "confirmed", providerStatus: "voided" }), /forbids providerStatus/);
      assert.throws(() => assertCoherentResolveResponse({ ...base, operation, resolution: "mark_failed", state: "refused", providerStatus: "paid" }), /forbids providerStatus/);
      assert.throws(() => assertCoherentResolveResponse({ ...base, operation, resolution: "mark_failed", state: "refused", providerStatus: "authorized" }), /forbids providerStatus/);
    }
    assert.equal(assertCoherentResolveResponse({ ...base, operation: "confirm", resolution: "refund_or_void", state: "refused", providerStatus: "refunded" }).resolved, true);
    for (const operation of ["payment", "authorize", "chargeMit"] as const) {
      assert.throws(() => assertCoherentResolveResponse({ ...base, operation, resolution: "refund_or_void", state: "refused", providerStatus: "refunded" }), /not allowed for operation=/);
      assert.throws(() => assertCoherentResolveResponse({
        ...base,
        operation,
        resolution: "refund_or_void",
        state: "reconciling",
        resolutionStatus: "provider_pending",
        resolved: false,
        providerStatus: "pending",
        nextDueAt: "2026-01-01T00:05:00.000Z",
      }), /not allowed for operation=/);
    }
    assert.throws(() => assertCoherentResolveResponse({ ...base, operation: "chargeMit", resolution: "confirm", state: "confirmed", providerStatus: "authorized" }), /forbids providerStatus/);
    assert.equal(assertCoherentResolveResponse({ ...base, operation: "chargeMit", resolution: "confirm", state: "confirmed", providerStatus: "paid" }).resolved, true);

    // Unknown present provider rejected across all resolutions (both resolved=true and resolved=false)
    for (const badProvider of ["bogus", "", "  "] as const) {
      assert.throws(() => assertCoherentResolveResponse({
        ...base,
        provider: badProvider as ReconciliationResolveResponse["provider"],
        resolution: "confirm",
        state: "confirmed",
        providerStatus: "paid",
      }), /unknown provider/);
      assert.throws(() => assertCoherentResolveResponse({
        ...base,
        provider: badProvider as ReconciliationResolveResponse["provider"],
        resolution: "confirm",
        state: "reconciling",
        resolutionStatus: "provider_pending",
        resolved: false,
        providerStatus: "pending",
        nextDueAt: "2026-01-01T00:05:00.000Z",
      }), /unknown provider/);
    }
    const withoutProvider = { ...base, operation: "refund", resolution: "bind_candidate" as const, providerStatus: "refunded" };
    delete (withoutProvider as Partial<ReconciliationResolveResponse>).provider;
    assert.throws(() => assertCoherentResolveResponse(withoutProvider), /bind_candidate is only allowed/);
  });

  test("rejects HTTP 200 envelope errors (top-level and nested error, errors, userErrors, success=false, applied=false) and request-identity mismatches (P1-16)", () => {
    for (const [label, extra] of [
      ["non-empty error string", { error: "downstream failure" }],
      ["non-null error object", { error: { code: "ERR", message: "failed" } }],
      ["non-empty errors array", { errors: [{ message: "ledger error" }] }],
      ["non-empty userErrors array", { userErrors: [{ field: null, message: "conflict", code: "CONFLICT" }] }],
      ["success=false", { success: false }],
      ["applied=false", { applied: false }],
      ["non-empty errorMessage", { errorMessage: "capture failed" }],
      ["non-empty failureReason", { failureReason: "declined" }],
      ["nested data.userErrors", { data: { userErrors: [{ message: "nested conflict" }] } }],
      ["nested result.error", { result: { error: "nested error" } }],
      ["nested data.errors", { data: { errors: [{ message: "nested errors" }] } }],
      ["nested payload.error", { payload: { error: "payload error" } }],
      ["nested response.userErrors", { response: { userErrors: [{ message: "response error" }] } }],
      ["nested data.ok=false", { data: { ok: false } }],
      ["nested result.success=false", { result: { success: false } }],
      ["nested outcome.applied=false", { outcome: { applied: false } }],
    ] as const) {
      const payload = { ...base, ...extra } as unknown as ReconciliationResolveResponse;
      assert.throws(() => assertCoherentResolveResponse(payload), /Incoherent/, label);
      const checked = validateReconciliationResolveResponse(payload);
      assert.equal(checked.ok, false, label);
      if (!checked.ok) assert.equal(checked.hasEnvelopeError, true, label);
    }

    // Empty/falsy top-level and nested error containers remain valid.
    assert.equal(
      validateReconciliationResolveResponse({
        ...base,
        error: "",
        errors: [],
        userErrors: [],
        errorMessage: "",
        failureReason: null,
        data: { error: null, errors: [], userErrors: [], errorMessage: "", failureReason: null },
      }).ok,
      true,
    );

    // Mismatched operationId and resolution are rejected when expected identity is provided.
    assert.throws(
      () => assertCoherentResolveResponse(base, { operationId: "op_other", resolution: "confirm" }),
      /does not match requested operationId/,
    );
    assert.equal(
      validateReconciliationResolveResponse(base, { operationId: "op_other", resolution: "confirm" }).ok,
      false,
    );
    assert.throws(
      () => assertCoherentResolveResponse(base, { operationId: "op_test", resolution: "mark_failed" }),
      /does not match requested resolution/,
    );
    assert.equal(
      validateReconciliationResolveResponse(base, { operationId: "op_test", resolution: "mark_failed" }).ok,
      false,
    );
    assert.equal(
      validateReconciliationResolveResponse(base, { operationId: "op_test", resolution: "confirm" }).ok,
      true,
    );
  });

  test("validates every case in shared reconciliation-contract.fixtures.json corpus", () => {
    assert.ok(contractFixtures.resolveResponseCases.length >= 75, "shared fixture corpus must have >= 75 resolve response cases");
    const seenIds = new Set<string>();
    for (const tc of contractFixtures.resolveResponseCases as Array<{
      id: string;
      description: string;
      expectValid: boolean;
      envelopeError?: boolean;
      request?: { operationId?: string; resolution?: string };
      payload: Record<string, unknown>;
    }>) {
      assert.equal(seenIds.has(tc.id), false, `duplicate resolveResponseCases id: ${tc.id}`);
      seenIds.add(tc.id);
      const expected = tc.request ? { operationId: tc.request.operationId, resolution: tc.request.resolution } : undefined;
      const payload = tc.payload as ReconciliationResolveResponse;
      const validated = validateReconciliationResolveResponse(tc.payload, expected);
      if (tc.expectValid) {
        assert.equal(validated.ok, true, `${tc.id}: ${tc.description}`);
        const result = assertCoherentResolveResponse(payload, expected);
        assert.equal(result.ok, true, `${tc.id}: ${tc.description}`);
      } else {
        assert.equal(validated.ok, false, `${tc.id} (${tc.description}) must fail validateReconciliationResolveResponse`);
        if (!validated.ok && tc.envelopeError) {
          assert.equal(validated.hasEnvelopeError, true, `${tc.id} must flag hasEnvelopeError`);
        }
        assert.throws(
          () => assertCoherentResolveResponse(payload, expected),
          /Incoherent/,
          `${tc.id} (${tc.description}) must be rejected`,
        );
      }
    }
  });
});

describe("allowedResolutionsForReconciliationItem", () => {
  test("matches every case in shared reconciliation-contract.fixtures.json and distinguishes ordinary vs late-credit Braintree refunds", () => {
    const seenIds = new Set<string>();
    for (const tc of contractFixtures.allowedResolutionsCases as Array<{
      id: string;
      description: string;
      provider: string;
      operation: string;
      lastErrorCode?: string | null;
      expected: ReconciliationResolution[];
    }>) {
      assert.equal(seenIds.has(tc.id), false, `duplicate allowedResolutionsCases id: ${tc.id}`);
      seenIds.add(tc.id);
      assert.deepEqual(
        allowedResolutionsForReconciliationItem(
          tc.provider,
          tc.operation,
          tc.lastErrorCode !== undefined ? { lastErrorCode: tc.lastErrorCode } : undefined,
        ),
        tc.expected,
        `${tc.id}: ${tc.description}`,
      );
    }
    assert.equal(allowedResolutionsForReconciliationItem("stripe", "refund").includes("bind_candidate"), false);
    assert.equal(allowedResolutionsForReconciliationItem("paypal", "refund").includes("bind_candidate"), true);
    assert.equal(allowedResolutionsForReconciliationItem("paypal", "refund").includes("confirm"), true);
    assert.deepEqual(allowedResolutionsForReconciliationItem("braintree", "refund"), ["bind_candidate", "mark_failed"]);
    assert.deepEqual(
      allowedResolutionsForReconciliationItem("braintree", "refund", { lastErrorCode: "late_credit_after_failed_refund" }),
      ["confirm", "bind_candidate", "mark_failed"],
    );
    assert.equal(allowedResolutionsForReconciliationItem("paypal", "confirm").includes("bind_candidate"), false);
    assert.equal(allowedResolutionsForReconciliationItem("braintree", "external_refund").includes("bind_candidate"), false);
  });
});
