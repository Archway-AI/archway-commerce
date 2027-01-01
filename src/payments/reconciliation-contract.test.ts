import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { isBraintreeRefundCorrelationTagForKey } from "./braintree-adapter.ts";
import { braintreeRefundOrderId } from "./braintree-operations.ts";
import { isPayPalRefundCorrelationTagForKey, paypalRefundAttemptCustomId } from "./paypal-adapter.ts";
import type { PaymentState } from "./port.ts";
import {
  assertCoherentResolveResponse,
  getReconciliationOperationSpec,
  hasPositiveManualSettlementEvidence,
  parseOrderAuthorizationOpKey,
  RECONCILIATION_OPERATION_SPECS,
  verifyDirectRefundAttribution,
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
    }), /non-pending providerStatus/);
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

  test("rejects all canonical non-terminal provider statuses and null/empty providerStatus when resolved=true", () => {
    const nonTerminalStatuses = [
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
      "reconciling",
      "queued",
      "in_progress",
      "unknown",
      "  PENDING_SETTLEMENT  ",
      "CapturedPendingSettlement",
    ];
    for (const providerStatus of nonTerminalStatuses) {
      assert.throws(() => assertCoherentResolveResponse({
        ...base,
        providerStatus,
      }), /non-pending providerStatus/, `must reject non-terminal status ${providerStatus} on resolved=true`);
    }
    assert.throws(() => assertCoherentResolveResponse({
      ...base,
      providerStatus: null,
    }), /non-pending providerStatus/);
    assert.throws(() => assertCoherentResolveResponse({
      ...base,
      providerStatus: "   ",
    }), /non-pending providerStatus/);
  });

  test("rejects failed provider statuses on state=confirmed while keeping voided allowed and allowing failed statuses on mark_failed", () => {
    const confirmedFailedStatuses = [
      "failed",
      "declined",
      "denied",
      "error",
      "refused",
      "rejected",
      "expired",
      "settlement_declined",
      "processor_declined",
      "gateway_rejected",
      "  SETTLEMENT_DECLINED ",
    ];
    for (const providerStatus of confirmedFailedStatuses) {
      for (const resolution of ["confirm", "bind_candidate"] as const) {
        assert.throws(() => assertCoherentResolveResponse({
          ...base,
          resolution,
          state: "confirmed",
          resolutionStatus: "resolved",
          resolved: true,
          providerStatus,
        }), /forbids failed providerStatus/, `must reject ${providerStatus} on ${resolution} state=confirmed`);
      }
      // mark_failed (state=refused) validly resolves with failed provider statuses.
      assert.equal(assertCoherentResolveResponse({
        ...base,
        resolution: "mark_failed",
        state: "refused",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus,
      }).resolved, true);
    }

    // Confirming a void / order_void operation validly returns state=confirmed with providerStatus="voided".
    assert.equal(assertCoherentResolveResponse({
      ...base,
      resolution: "confirm",
      state: "confirmed",
      resolutionStatus: "resolved",
      resolved: true,
      providerStatus: "voided",
    }).resolved, true);
  });
});
