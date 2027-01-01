import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Answer } from "../../src/lib/action-outcome.ts";
import {
  classifyRefundAnswer,
  clearCoordinatedRefundIntent,
  collectReplacementCards,
  coordinatedRefundIntentStorageKey,
  createInFlightCoordinatedIntent,
  executeCoordinatedRefund,
  loadCoordinatedRefundIntent,
  parseCoordinatedRefundIntent,
  reconcileIntentWithOrderRefunds,
  saveCoordinatedRefundIntent,
} from "../../src/lib/refund-exec.ts";
import {
  buildCoordinatedRefundRequests,
  buildMixedLinePicks,
  buildRefundExecutionPlan,
  type RefundFormLine,
  type SuggestedRefundQuote,
} from "../../src/lib/refund-form.ts";

function fakeStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
    removeItem: (k: string) => void items.delete(k),
    clear: () => items.clear(),
    get length() {
      return items.size;
    },
    key: (i: number) => [...items.keys()][i] ?? null,
    items,
  };
}

const makeLine = (): RefundFormLine => ({
  id: "line-1",
  productTitle: "Canvas Tote",
  variantTitle: "Natural",
  sku: "TOTE-1",
  quantity: 3,
  fulfilledQuantity: 1,
  refundedQuantity: 0,
  refundableQuantity: 3,
  cancellableQuantity: 2,
  returnableQuantity: 1,
  unitPriceMinor: "2500",
  discountMinor: "0",
});

function buildTwoLegRequests(baseKey = "ui-refund-ord-1-fixed") {
  const plan = buildRefundExecutionPlan(
    buildMixedLinePicks(makeLine(), { returnQuantity: 1, cancelQuantity: 2 }),
    "loc-east",
    0,
  );
  if (!plan.ok || plan.mode !== "coordinated") throw new Error("expected coordinated plan");
  const legQuotes: SuggestedRefundQuote[] = [
    {
      amountMinor: "2500",
      subtotalMinor: "2500",
      totalTaxMinor: "0",
      maximumRefundableMinor: "7500",
      shipping: { amountMinor: "0", maximumRefundableMinor: "0" },
      suggestedTransactions: [{ gateway: "braintree", amountMinor: "2500", maximumRefundableMinor: "7500" }],
    },
    {
      amountMinor: "5000",
      subtotalMinor: "5000",
      totalTaxMinor: "0",
      maximumRefundableMinor: "7500",
      shipping: { amountMinor: "0", maximumRefundableMinor: "0" },
      suggestedTransactions: [{ gateway: "braintree", amountMinor: "5000", maximumRefundableMinor: "7500" }],
    },
  ];
  return buildCoordinatedRefundRequests({
    baseKey,
    plan,
    legQuotes,
    transactions: [{ gateway: "braintree", amountMinor: 7500 }],
    reason: "partial return and cancel",
    notify: true,
  });
}

const okAnswer = (data: unknown, over: Partial<Answer> = {}): Answer => ({
  ok: true,
  status: 201,
  data,
  pending: null,
  error: null,
  requestId: "req-1",
  ...over,
});

describe("classifyRefundAnswer", () => {
  it("distinguishes settled, pending_provider, pending_approval, failed, and uncertain responses", () => {
    expect(classifyRefundAnswer(okAnswer({ refund: { id: "rf_1", status: "succeeded" } }))).toEqual({
      kind: "settled",
      refundId: "rf_1",
      providerStatus: "succeeded",
    });

    for (const status of ["pending", "processing", "submitted_for_settlement", "unknown", null]) {
      const classified = classifyRefundAnswer(okAnswer({ refund: { id: "rf_p", status } }));
      expect(classified.kind, String(status)).toBe("pending_provider");
      if (classified.kind === "pending_provider") {
        expect(classified.refundId).toBe("rf_p");
        expect(classified.providerStatus).toBe(status ?? "unknown");
        expect(classified.message).toContain("rf_p");
        expect(classified.message).toContain("has not completed yet");
      }
    }

    for (const status of ["failed", "cancelled", "canceled", "refused", "declined"]) {
      const classified = classifyRefundAnswer(okAnswer({ refund: { id: "rf_f", status } }));
      expect(classified.kind, status).toBe("failed");
      if (classified.kind === "failed") {
        expect(classified.refundId).toBe("rf_f");
        expect(classified.providerStatus).toBe(status);
      }
    }

    expect(
      classifyRefundAnswer({
        ok: true,
        status: 202,
        data: { status: "pending_approval", requestId: "apr-1", reason: "High value" },
        pending: { requestId: "apr-1", reason: "High value", level: 2 },
        error: null,
        requestId: "apr-1",
      }),
    ).toEqual({
      kind: "pending_approval",
      requestId: "apr-1",
      reason: "High value",
      level: 2,
    });

    expect(classifyRefundAnswer(okAnswer(null))).toMatchObject({ kind: "uncertain", why: "malformed" });
    expect(classifyRefundAnswer(null)).toMatchObject({ kind: "uncertain", why: "lost" });
    expect(
      classifyRefundAnswer({
        ok: false,
        status: 502,
        data: { error: "Gateway timeout" },
        pending: null,
        error: "Gateway timeout",
        requestId: "req-502",
      }),
    ).toMatchObject({ kind: "uncertain", why: "server" });
  });
});

describe("executeCoordinatedRefund settlement gating (P0-2)", () => {
  it("advances both legs and completes only when HTTP 201 returns refund.status === 'succeeded'", async () => {
    const requests = buildTwoLegRequests("refund-ok");
    const calledKeys: string[] = [];

    const outcome = await executeCoordinatedRefund({
      baseKey: "refund-ok",
      legs: requests,
      call: async (_body, key) => {
        calledKeys.push(key);
        const id = key.endsWith(":return") ? "rf_ret_1" : "rf_can_2";
        return okAnswer({ refund: { id, status: "succeeded", amountMinor: 2500, currency: "USD" } });
      },
    });

    expect(calledKeys).toEqual(["refund-ok:return", "refund-ok:cancel"]);
    expect(outcome.status).toBe("completed");
    expect(outcome.receipts.map((r) => [r.legId, r.status, r.refundId])).toEqual([
      ["return", "succeeded", "rf_ret_1"],
      ["cancel", "succeeded", "rf_can_2"],
    ]);
  });

  it("STOPS before Leg 2 when Leg 1 returns HTTP 201 with refund.status === 'pending' (only 1 call made)", async () => {
    const requests = buildTwoLegRequests("refund-pend");
    const calledKeys: string[] = [];

    const outcome = await executeCoordinatedRefund({
      baseKey: "refund-pend",
      legs: requests,
      call: async (_body, key) => {
        calledKeys.push(key);
        return okAnswer({ refund: { id: "bt_rf_101", status: "pending", amountMinor: 2500, currency: "USD" } });
      },
    });

    expect(calledKeys).toEqual(["refund-pend:return"]);
    expect(outcome.status).toBe("pending_provider");
    expect(outcome.receipts[0]).toMatchObject({
      legId: "return",
      idempotencyKey: "refund-pend:return",
      status: "pending_provider",
      providerStatus: "pending",
      refundId: "bt_rf_101",
    });
    expect(outcome.receipts[0]?.error).toContain("bt_rf_101");
    expect(outcome.receipts[1]).toMatchObject({
      legId: "cancel",
      idempotencyKey: "refund-pend:cancel",
      status: "pending",
      refundId: null,
    });
  });

  it("STOPS before Leg 2 when Leg 1 returns HTTP 201 with refund.status === 'failed' (only 1 call made)", async () => {
    const requests = buildTwoLegRequests("refund-fail");
    const calledKeys: string[] = [];

    const outcome = await executeCoordinatedRefund({
      baseKey: "refund-fail",
      legs: requests,
      call: async (_body, key) => {
        calledKeys.push(key);
        return okAnswer({ refund: { id: "rf_fail_1", status: "failed" } });
      },
    });

    expect(calledKeys).toEqual(["refund-fail:return"]);
    expect(outcome.status).toBe("stopped_at_first_leg");
    expect(outcome.receipts[0]).toMatchObject({
      legId: "return",
      status: "failed",
      providerStatus: "failed",
      refundId: "rf_fail_1",
    });
    expect(outcome.receipts[1]).toMatchObject({
      legId: "cancel",
      idempotencyKey: "refund-fail:cancel",
      status: "pending",
      refundId: null,
    });
  });

  it("does not mark coordinated refund completed when Leg 1 succeeds and Leg 2 returns refund.status === 'pending'", async () => {
    const requests = buildTwoLegRequests("refund-leg2-pend");
    const outcome = await executeCoordinatedRefund({
      baseKey: "refund-leg2-pend",
      legs: requests,
      call: async (_body, key) => {
        if (key.endsWith(":return")) {
          return okAnswer({ refund: { id: "rf_1", status: "succeeded" } });
        }
        return okAnswer({ refund: { id: "rf_2", status: "submitted_for_settlement" } });
      },
    });

    expect(outcome.status).toBe("pending_provider");
    expect(outcome.receipts[0]?.status).toBe("succeeded");
    expect(outcome.receipts[1]).toMatchObject({
      status: "pending_provider",
      providerStatus: "submitted_for_settlement",
      refundId: "rf_2",
    });
  });

  it("checks provider status on resume: stays paused while pending, advances only Leg 2 once settled", async () => {
    const requests = buildTwoLegRequests("refund-resume");
    const first = await executeCoordinatedRefund({
      baseKey: "refund-resume",
      legs: requests,
      call: async () => okAnswer({
        refund: { id: "rf_ret_pending", status: "pending", amountMinor: 2500, currency: "USD" },
        allocation: [{ tender: "replacement_gift_card", giftCardId: "gc-1", amountMinor: "1000" }],
        giftCardCode: "RET1-CODE-1111",
      }),
    });
    expect(first.status).toBe("pending_provider");

    // Still pending: checkRefundStatus says pending_provider -> no POST calls made!
    const callsWhilePending: string[] = [];
    const stillPending = await executeCoordinatedRefund({
      baseKey: "refund-resume",
      legs: requests,
      priorReceipts: first.receipts,
      checkRefundStatus: async () => "pending_provider",
      call: async (_body, key) => {
        callsWhilePending.push(key);
        return okAnswer({ refund: { id: "never", status: "succeeded" } });
      },
    });
    expect(callsWhilePending).toEqual([]);
    expect(stillPending.status).toBe("pending_provider");

    // Settled at provider: checkRefundStatus says settled -> skips Leg 1 POST, runs Leg 2 with preserved key, preserves BOTH replacement cards!
    const callsAfterSettled: string[] = [];
    const completed = await executeCoordinatedRefund({
      baseKey: "refund-resume",
      legs: requests,
      priorReceipts: stillPending.receipts,
      checkRefundStatus: async (refundId) => (refundId === "rf_ret_pending" ? "settled" : null),
      call: async (_body, key) => {
        callsAfterSettled.push(key);
        return okAnswer({
          refund: { id: "rf_can_done", status: "succeeded", amountMinor: 5000, currency: "USD" },
          allocation: [{ tender: "replacement_gift_card", giftCardId: "gc-2", amountMinor: "2000" }],
          giftCardCode: "CAN2-CODE-2222",
        });
      },
    });

    expect(callsAfterSettled).toEqual(["refund-resume:cancel"]);
    expect(completed.status).toBe("completed");
    const cards = collectReplacementCards(completed.receipts);
    expect(cards).toHaveLength(2);
    expect(cards.map((c) => [c.legId, "code" in c.card ? c.card.code.value : c.card.cardId])).toEqual([
      ["return", "RET1-CODE-1111"],
      ["cancel", "CAN2-CODE-2222"],
    ]);
  });

  it("collects replacement gift card receipts from BOTH legs without dropping Leg 2", async () => {
    const requests = buildTwoLegRequests("refund-both-cards");
    const outcome = await executeCoordinatedRefund({
      baseKey: "refund-both-cards",
      legs: requests,
      call: async (_body, key) => {
        if (key.endsWith(":return")) {
          return okAnswer({
            refund: { id: "rf_ret", status: "succeeded", amountMinor: 2500, currency: "USD" },
            allocation: [{ tender: "replacement_gift_card", giftCardId: "gc-ret", amountMinor: "2500" }],
            giftCardCode: "AAAA-1111-BBBB-2222",
          });
        }
        return okAnswer({
          refund: { id: "rf_can", status: "succeeded", amountMinor: 5000, currency: "USD" },
          allocation: [{ tender: "replacement_gift_card", giftCardId: "gc-can", amountMinor: "5000" }],
          giftCardCode: "CCCC-3333-DDDD-4444",
        });
      },
    });

    expect(outcome.status).toBe("completed");
    const cards = collectReplacementCards(outcome.receipts);
    expect(cards).toHaveLength(2);
    expect(cards[0]?.legId).toBe("return");
    expect("code" in cards[0]!.card && cards[0]!.card.code.value).toBe("AAAA-1111-BBBB-2222");
    expect(cards[1]?.legId).toBe("cancel");
    expect("code" in cards[1]!.card && cards[1]!.card.code.value).toBe("CCCC-3333-DDDD-4444");
  });
});

describe("coordinated refund intent sessionStorage persistence and reload recovery", () => {
  let storage: ReturnType<typeof fakeStorage>;

  beforeEach(() => {
    storage = fakeStorage();
    vi.stubGlobal("sessionStorage", storage);
  });

  afterEach(() => {
    clearCoordinatedRefundIntent("ord-1");
    clearCoordinatedRefundIntent("ord-2");
    vi.unstubAllGlobals();
  });

  it("persists under archway:refund-intent:${orderId}, restores exact baseKey and leg keys after reload, and clears on completion", () => {
    const requests = buildTwoLegRequests("ui-refund-ord-1-stable");
    const inFlight = createInFlightCoordinatedIntent({
      orderId: "ord-1",
      baseKey: "ui-refund-ord-1-stable",
      fingerprint: "fp-1",
      requests,
    });
    saveCoordinatedRefundIntent(inFlight);

    expect(storage.items.has(coordinatedRefundIntentStorageKey("ord-1"))).toBe(true);
    expect(coordinatedRefundIntentStorageKey("ord-1")).toBe("archway:refund-intent:ord-1");

    const restored = loadCoordinatedRefundIntent("ord-1");
    expect(restored).not.toBeNull();
    expect(restored?.baseKey).toBe("ui-refund-ord-1-stable");
    expect(restored?.outcome.receipts.map((r) => [r.legId, r.idempotencyKey, r.status])).toEqual([
      ["return", "ui-refund-ord-1-stable:return", "unknown"],
      ["cancel", "ui-refund-ord-1-stable:cancel", "pending"],
    ]);
    expect(loadCoordinatedRefundIntent("ord-2")).toBeNull();

    clearCoordinatedRefundIntent("ord-1");
    expect(loadCoordinatedRefundIntent("ord-1")).toBeNull();
    expect(storage.items.size).toBe(0);
  });

  it("reconciles a persisted pending_provider leg against refreshed order refunds", () => {
    const requests = buildTwoLegRequests("ui-refund-ord-1-pending");
    const intent = {
      version: 1 as const,
      orderId: "ord-1",
      baseKey: "ui-refund-ord-1-pending",
      fingerprint: "fp-2",
      requests,
      outcome: {
        status: "pending_provider" as const,
        baseKey: "ui-refund-ord-1-pending",
        receipts: [
          {
            legId: "return" as const,
            label: "Step 1: Return fulfilled items",
            idempotencyKey: "ui-refund-ord-1-pending:return",
            status: "pending_provider" as const,
            providerStatus: "pending",
            refundId: "bt_ref_555",
            requestId: "req-1",
            amountMinor: 2500,
            error: "Pending at provider",
            replacementCard: null,
          },
          {
            legId: "cancel" as const,
            label: "Step 2: Cancel unfulfilled items",
            idempotencyKey: "ui-refund-ord-1-pending:cancel",
            status: "pending" as const,
            providerStatus: null,
            refundId: null,
            requestId: null,
            amountMinor: 5000,
            error: null,
            replacementCard: null,
          },
        ],
      },
      savedAt: Date.now(),
    };

    const settledLeg1 = reconcileIntentWithOrderRefunds(intent, [
      { id: "rf_local_1", stripeRefundId: "bt_ref_555", status: "succeeded" },
    ]);
    expect(settledLeg1.outcome.status).toBe("partial_failure");
    expect(settledLeg1.outcome.receipts[0]?.status).toBe("succeeded");
    expect(settledLeg1.outcome.receipts[1]?.status).toBe("pending");

    const failedLeg1 = reconcileIntentWithOrderRefunds(intent, [
      { id: "bt_ref_555", status: "failed" },
    ]);
    expect(failedLeg1.outcome.status).toBe("stopped_at_first_leg");
    expect(failedLeg1.outcome.receipts[0]?.status).toBe("failed");
  });

  it("handles corrupt storage JSON and unavailable/quota-exceeded storage safely", () => {
    expect(parseCoordinatedRefundIntent("{not json", "ord-1")).toBeNull();
    expect(parseCoordinatedRefundIntent('{"version":2}', "ord-1")).toBeNull();

    vi.stubGlobal("sessionStorage", {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("quota"); },
      removeItem: () => { throw new Error("blocked"); },
    });

    const requests = buildTwoLegRequests("ui-refund-ord-2-mem");
    const intent = createInFlightCoordinatedIntent({
      orderId: "ord-2",
      baseKey: "ui-refund-ord-2-mem",
      fingerprint: "fp-mem",
      requests,
    });
    expect(() => saveCoordinatedRefundIntent(intent)).not.toThrow();
    expect(loadCoordinatedRefundIntent("ord-2")?.baseKey).toBe("ui-refund-ord-2-mem");
    expect(() => clearCoordinatedRefundIntent("ord-2")).not.toThrow();
    expect(loadCoordinatedRefundIntent("ord-2")).toBeNull();
  });
});
