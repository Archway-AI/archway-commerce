import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Answer } from "../../src/lib/action-outcome.ts";
import { redactHeldBodies, setHeldScope } from "../../src/lib/held-request.ts";
import {
  COORDINATED_REFUND_INTENT_TTL_MS,
  classifyRefundAnswer,
  clearCoordinatedRefundIntent,
  collectReplacementCards,
  coordinatedRefundIntentStorageKey,
  createInFlightCoordinatedIntent,
  deriveServerRefundRecovery,
  derivedRefundLegId,
  executeCoordinatedRefund,
  findOrderRefundsForApprovalRequest,
  loadCoordinatedRefundIntent,
  lookupOrderRefundStatus,
  parseCoordinatedRefundIntent,
  prepareCoordinatedIntentForRetry,
  receiptRefundIds,
  reconcileApprovalReceipt,
  reconcileIntentWithOrderRefunds,
  reconcileIntentWithServerState,
  saveCoordinatedRefundIntent,
  type OrderApprovalRef,
  type RefundLegReceipt,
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
    expect(classifyRefundAnswer(okAnswer({}))).toMatchObject({ kind: "uncertain", why: "malformed" });
    expect(classifyRefundAnswer(okAnswer({ ok: true }))).toMatchObject({ kind: "uncertain", why: "malformed" });
    expect(classifyRefundAnswer(okAnswer({ refund: { id: "r1" } }))).toMatchObject({
      kind: "pending_provider",
      refundId: "r1",
      providerStatus: "unknown",
    });
    expect(classifyRefundAnswer(okAnswer({ refund: { id: "r1", status: "in_review" } }))).toMatchObject({
      kind: "pending_provider",
      refundId: "r1",
      providerStatus: "in_review",
    });
    expect(classifyRefundAnswer(okAnswer({ id: "r2", status: "in_review" }))).toMatchObject({
      kind: "pending_provider",
      refundId: "r2",
      providerStatus: "in_review",
    });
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

  it("never falls through to re-POST Step 1 or run Step 2 when checkRefundStatus returns null, pending, or throws", async () => {
    const requests = buildTwoLegRequests("refund-no-repost");
    const first = await executeCoordinatedRefund({
      baseKey: "refund-no-repost",
      legs: requests,
      call: async () => okAnswer({
        refund: { id: "PP-REFUND-404", status: "pending", amountMinor: 2500, currency: "USD" },
      }),
    });
    expect(first.status).toBe("pending_provider");

    for (const probe of [
      async () => null,
      async () => "pending" as const,
      async () => { throw new Error("network down"); },
    ]) {
      const postedKeys: string[] = [];
      const res = await executeCoordinatedRefund({
        baseKey: "refund-no-repost",
        legs: requests,
        priorReceipts: first.receipts,
        checkRefundStatus: probe,
        call: async (_body, key) => {
          postedKeys.push(key);
          return okAnswer({ refund: { id: "should-not-run", status: "succeeded" } });
        },
      });
      expect(postedKeys).toEqual([]);
      expect(res.status).toBe("pending_provider");
      expect(res.receipts[0]?.status).toBe("pending_provider");
      expect(res.receipts[0]?.refundId).toBe("PP-REFUND-404");
      expect(res.receipts[1]?.status).toBe("pending");
    }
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
    setHeldScope("");
    storage = fakeStorage();
    vi.stubGlobal("sessionStorage", storage);
  });

  afterEach(() => {
    clearCoordinatedRefundIntent("ord-1");
    clearCoordinatedRefundIntent("ord-2");
    setHeldScope("");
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

    const settledByProviderRefundId = reconcileIntentWithOrderRefunds(intent, [
      { id: "rf_local_2", stripeRefundId: null, providerRefundId: "bt_ref_555", status: "succeeded" },
    ]);
    expect(settledByProviderRefundId.outcome.status).toBe("partial_failure");
    expect(settledByProviderRefundId.outcome.receipts[0]?.status).toBe("succeeded");
    expect(
      lookupOrderRefundStatus(
        [{ id: "rf_local_2", stripeRefundId: null, providerRefundId: "bt_ref_555", status: "succeeded" }],
        "bt_ref_555",
      ),
    ).toBe("settled");

    const failedLeg1 = reconcileIntentWithOrderRefunds(intent, [
      { id: "bt_ref_555", status: "failed" },
    ]);
    expect(failedLeg1.outcome.status).toBe("stopped_at_first_leg");
    expect(failedLeg1.outcome.receipts[0]?.status).toBe("failed");
  });

  it("scopes keys by <org>:<principal>, strips spendable giftCardCode from sessionStorage, and purges intents on redactHeldBodies()", () => {
    setHeldScope("org-1:ann");
    expect(coordinatedRefundIntentStorageKey("ord-1")).toBe("archway:refund-intent:org-1:ann:ord-1");
    expect(coordinatedRefundIntentStorageKey("ord-1", "org-2:bob")).toBe("archway:refund-intent:org-2:bob:ord-1");

    const requests = buildTwoLegRequests("refund-1");
    const intent = createInFlightCoordinatedIntent({
      orderId: "ord-1",
      baseKey: "refund-1",
      fingerprint: "fp-secret",
      requests,
      priorReceipts: [
        {
          legId: "return",
          label: "Step 1: Return fulfilled items",
          idempotencyKey: "refund-1:return",
          status: "succeeded",
          providerStatus: "succeeded",
          refundId: "rf_ret_1",
          requestId: "req-1",
          amountMinor: 2500,
          error: null,
          replacementCard: {
            code: {
              field: "giftCardCode",
              label: "Replacement gift card code ($25.00)",
              value: "SECRET-SPENDABLE-9999",
              warning: "Copy this code now. It will not be shown again.",
            },
            cardId: "gc-secret-1",
            last4: "9999",
            amountMinor: "2500",
          },
        },
      ],
    });
    saveCoordinatedRefundIntent(intent);

    const rawStored = [...storage.items.values()].join("\n");
    expect(rawStored).not.toContain("SECRET-SPENDABLE-9999");
    expect(rawStored).toContain("gc-secret-1");
    expect(rawStored).toContain("9999");
    expect(rawStored).toContain("2500");

    const loadedAnn = loadCoordinatedRefundIntent("ord-1");
    expect(loadedAnn?.outcome.receipts[0]?.replacementCard).toEqual({
      cardId: "gc-secret-1",
      last4: "9999",
      amountMinor: "2500",
    });

    // Different principal or org in the same tab cannot read Ann's intent.
    setHeldScope("org-1:ben");
    expect(loadCoordinatedRefundIntent("ord-1")).toBeNull();
    setHeldScope("org-2:ann");
    expect(loadCoordinatedRefundIntent("ord-1")).toBeNull();

    // Sign-out/sign-in redaction purges all archway:refund-intent:* keys.
    setHeldScope("org-1:ann");
    redactHeldBodies();
    expect(storage.items.size).toBe(0);
    expect(loadCoordinatedRefundIntent("ord-1")).toBeNull();
  });

  it("rejects mismatched request/receipt alignment, length mismatches, and expired savedAt TTL in parseCoordinatedRefundIntent", () => {
    const requests = buildTwoLegRequests("refund-2");
    const valid = createInFlightCoordinatedIntent({
      orderId: "ord-1",
      baseKey: "refund-2",
      fingerprint: "fp-valid",
      requests,
    });
    expect(parseCoordinatedRefundIntent(JSON.stringify(valid), "ord-1")).not.toBeNull();

    // Expired beyond 24h TTL
    const expired = { ...valid, savedAt: Date.now() - COORDINATED_REFUND_INTENT_TTL_MS - 1_000 };
    expect(parseCoordinatedRefundIntent(JSON.stringify(expired), "ord-1")).toBeNull();

    // requests.length !== receipts.length
    const mismatchedLength = {
      ...valid,
      outcome: { ...valid.outcome, receipts: valid.outcome.receipts.slice(0, 1) },
    };
    expect(parseCoordinatedRefundIntent(JSON.stringify(mismatchedLength), "ord-1")).toBeNull();

    // Receipt legId order does not align with request legId
    const swappedReceipts = {
      ...valid,
      outcome: { ...valid.outcome, receipts: [valid.outcome.receipts[1]!, valid.outcome.receipts[0]!] },
    };
    expect(parseCoordinatedRefundIntent(JSON.stringify(swappedReceipts), "ord-1")).toBeNull();

    // Receipt idempotencyKey does not align with request idempotencyKey
    const wrongKey = {
      ...valid,
      outcome: {
        ...valid.outcome,
        receipts: [
          { ...valid.outcome.receipts[0]!, idempotencyKey: "ui-refund-ord-1-tampered:return" },
          valid.outcome.receipts[1]!,
        ],
      },
    };
    expect(parseCoordinatedRefundIntent(JSON.stringify(wrongKey), "ord-1")).toBeNull();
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
    redactHeldBodies();
    expect(loadCoordinatedRefundIntent("ord-2")).toBeNull();
    expect(() => clearCoordinatedRefundIntent("ord-2")).not.toThrow();
  });
});

describe("multi-leg settlement visibility, pending_approval resumption, and server-backed recovery (Wave L2)", () => {
  it("extracts refundIds/legs and fails closed when any underlying leg is pending or failed", () => {
    const mixedPending = classifyRefundAnswer(
      okAnswer({
        refund: {
          id: "re_leg_1",
          status: "pending",
          refundIds: ["re_leg_1", "re_leg_2"],
          legs: [
            { refundId: "re_leg_1", provider: "stripe", status: "succeeded", amountMinor: "2000" },
            { refundId: "re_leg_2", provider: "stripe", status: "pending", amountMinor: "1000" },
          ],
        },
        refundIds: ["re_leg_1", "re_leg_2"],
        legs: [
          { refundId: "re_leg_1", provider: "stripe", status: "succeeded", amountMinor: "2000" },
          { refundId: "re_leg_2", provider: "stripe", status: "pending", amountMinor: "1000" },
        ],
      }),
    );
    expect(mixedPending.kind).toBe("pending_provider");
    if (mixedPending.kind === "pending_provider") {
      expect(mixedPending.refundId).toBe("re_leg_1");
      expect(mixedPending.refundIds).toEqual(["re_leg_1", "re_leg_2"]);
      expect(mixedPending.legs).toHaveLength(2);
    }

    // Even if top-level status says succeeded, a pending underlying leg forces pending_provider.
    const contradictoryPending = classifyRefundAnswer(
      okAnswer({
        refund: {
          id: "re_leg_1",
          status: "succeeded",
          legs: [
            { refundId: "re_leg_1", provider: "gift_card", status: "succeeded", amountMinor: "1000" },
            { refundId: "re_leg_2", provider: "stripe", status: "pending", amountMinor: "500" },
          ],
        },
      }),
    );
    expect(contradictoryPending.kind).toBe("pending_provider");

    // Any failed underlying leg forces failed.
    const contradictoryFailed = classifyRefundAnswer(
      okAnswer({
        refund: {
          id: "re_leg_1",
          status: "pending",
          legs: [
            { refundId: "re_leg_1", provider: "stripe", status: "succeeded", amountMinor: "1000" },
            { refundId: "re_leg_2", provider: "stripe", status: "failed", amountMinor: "500" },
          ],
        },
      }),
    );
    expect(contradictoryFailed.kind).toBe("failed");
  });

  it("reconciles ALL refundIds: stays pending_provider if leg 1 succeeded and leg 2 is pending or missing, fails if any leg failed, settles only when all legs settle", () => {
    const orderRefundsHalfPending = [
      { id: "rf_row_1", stripeRefundId: "re_leg_1", status: "succeeded" },
      { id: "rf_row_2", stripeRefundId: "re_leg_2", status: "pending" },
    ];
    expect(lookupOrderRefundStatus(orderRefundsHalfPending, ["re_leg_1", "re_leg_2"])).toBe("pending_provider");
    expect(lookupOrderRefundStatus([orderRefundsHalfPending[0]!], ["re_leg_1", "re_leg_2"])).toBe("pending_provider");

    const orderRefundsOneFailed = [
      { id: "rf_row_1", stripeRefundId: "re_leg_1", status: "succeeded" },
      { id: "rf_row_2", stripeRefundId: "re_leg_2", status: "failed" },
    ];
    expect(lookupOrderRefundStatus(orderRefundsOneFailed, ["re_leg_1", "re_leg_2"])).toBe("failed");

    const orderRefundsAllSettled = [
      { id: "rf_row_1", stripeRefundId: "re_leg_1", status: "succeeded" },
      { id: "rf_row_2", stripeRefundId: "re_leg_2", status: "succeeded" },
    ];
    expect(lookupOrderRefundStatus(orderRefundsAllSettled, ["re_leg_1", "re_leg_2"])).toBe("settled");

    const requests = buildTwoLegRequests("ui-refund-multi");
    const intent = {
      version: 1 as const,
      orderId: "ord-1",
      baseKey: "ui-refund-multi",
      fingerprint: "fp-multi",
      requests,
      outcome: {
        status: "pending_provider" as const,
        baseKey: "ui-refund-multi",
        receipts: [
          {
            legId: "return" as const,
            label: "Step 1: Return fulfilled items",
            idempotencyKey: "ui-refund-multi:return",
            status: "pending_provider" as const,
            providerStatus: "pending",
            refundId: "re_leg_1",
            refundIds: ["re_leg_1", "re_leg_2"],
            settlementLegs: [
              { refundId: "re_leg_1", provider: "stripe", status: "succeeded", amountMinor: "1500" },
              { refundId: "re_leg_2", provider: "stripe", status: "pending", amountMinor: "1000" },
            ],
            requestId: "req-multi-1",
            amountMinor: 2500,
            error: "Pending at provider",
            replacementCard: null,
          },
          {
            legId: "cancel" as const,
            label: "Step 2: Cancel unfulfilled items",
            idempotencyKey: "ui-refund-multi:cancel",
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

    const stillPending = reconcileIntentWithOrderRefunds(intent, orderRefundsHalfPending);
    expect(stillPending.outcome.status).toBe("pending_provider");
    expect(stillPending.outcome.receipts[0]?.status).toBe("pending_provider");

    const failed = reconcileIntentWithOrderRefunds(intent, orderRefundsOneFailed);
    expect(failed.outcome.status).toBe("stopped_at_first_leg");
    expect(failed.outcome.receipts[0]?.status).toBe("failed");

    const settled = reconcileIntentWithOrderRefunds(intent, orderRefundsAllSettled);
    expect(settled.outcome.status).toBe("partial_failure");
    expect(settled.outcome.receipts[0]?.status).toBe("succeeded");
    expect(settled.outcome.receipts[0]?.settlementLegs?.map((l) => l.status)).toEqual(["succeeded", "succeeded"]);
    expect(settled.outcome.receipts[1]?.status).toBe("pending");
  });

  it("completes the pending_approval resumption flow across pending, executed+pending_provider, executed+settled, and denied/expired/failed", async () => {
    const requests = buildTwoLegRequests("refund-apr");

    // Step 1 requires owner approval -> pauses cleanly in pending_approval without calling Step 2.
    const posted1: string[] = [];
    const paused = await executeCoordinatedRefund({
      baseKey: "refund-apr",
      legs: requests,
      call: async (_body, key) => {
        posted1.push(key);
        return {
          ok: true,
          status: 202,
          data: { status: "pending_approval", requestId: "apr-leg-1", reason: "Refund exceeds staff limit", level: 1 },
          pending: { requestId: "apr-leg-1", reason: "Refund exceeds staff limit", level: 1 },
          error: null,
          requestId: "apr-leg-1",
        };
      },
    });
    expect(posted1).toEqual(["refund-apr:return"]);
    expect(paused.status).toBe("pending_approval");
    expect(paused.receipts[0]).toMatchObject({
      status: "pending_approval",
      requestId: "apr-leg-1",
      approvalStatus: "pending",
    });
    expect(paused.receipts[1]?.status).toBe("pending");

    const baseApproval: OrderApprovalRef = {
      id: "apr-leg-1",
      action: "cm.payment.refund",
      status: "pending",
      reason: "Refund exceeds staff limit",
      params: { idOrNumber: "ord-1", amountMinor: 2500 },
    };

    // 1. Still pending -> stays pending_approval, ZERO POSTs.
    const postedWhilePending: string[] = [];
    const stillWaiting = await executeCoordinatedRefund({
      baseKey: "refund-apr",
      legs: requests,
      priorReceipts: paused.receipts,
      checkApprovalStatus: async () => ({ approval: baseApproval, refunds: [] }),
      call: async (_body, key) => {
        postedWhilePending.push(key);
        return okAnswer({ refund: { id: "never", status: "succeeded" } });
      },
    });
    expect(postedWhilePending).toEqual([]);
    expect(stillWaiting.status).toBe("pending_approval");

    // 2. Approved & executed, but leg 2 of resulting multi-leg refund is still pending -> transitions to pending_provider, ZERO POSTs!
    const derivedSecondLegId = derivedRefundLegId("apr-leg-1", 1);
    const postedWhileExecPending: string[] = [];
    const execPendingProvider = await executeCoordinatedRefund({
      baseKey: "refund-apr",
      legs: requests,
      priorReceipts: paused.receipts,
      checkApprovalStatus: async () => ({
        approval: { ...baseApproval, status: "executed", outcome: { ok: true } },
        refunds: [
          { id: "apr-leg-1", stripeRefundId: "re_apr_1", status: "succeeded", amountMinor: "1500" },
          { id: derivedSecondLegId, stripeRefundId: "re_apr_2", status: "pending", amountMinor: "1000" },
        ],
      }),
      call: async (_body, key) => {
        postedWhileExecPending.push(key);
        return okAnswer({ refund: { id: "never", status: "succeeded" } });
      },
    });
    expect(postedWhileExecPending).toEqual([]);
    expect(execPendingProvider.status).toBe("pending_provider");
    expect(execPendingProvider.receipts[0]).toMatchObject({
      status: "pending_provider",
      refundId: "re_apr_1",
      refundIds: ["re_apr_1", "re_apr_2"],
      approvalStatus: "executed",
    });

    // 3. Approved & executed AND all resulting legs settled -> marks Step 1 succeeded and executes Step 2 with preserved key!
    const postedAfterSettled: string[] = [];
    const resumedDone = await executeCoordinatedRefund({
      baseKey: "refund-apr",
      legs: requests,
      priorReceipts: paused.receipts,
      checkApprovalStatus: async () => ({
        approval: { ...baseApproval, status: "executed", outcome: { ok: true } },
        refunds: [
          { id: "apr-leg-1", stripeRefundId: "re_apr_1", status: "succeeded", amountMinor: "1500" },
          { id: derivedSecondLegId, stripeRefundId: "re_apr_2", status: "succeeded", amountMinor: "1000" },
        ],
      }),
      call: async (_body, key) => {
        postedAfterSettled.push(key);
        return okAnswer({ refund: { id: "re_step_2", status: "succeeded", amountMinor: 5000, currency: "USD" } });
      },
    });
    expect(postedAfterSettled).toEqual(["refund-apr:cancel"]);
    expect(resumedDone.status).toBe("completed");
    expect(resumedDone.receipts[0]?.status).toBe("succeeded");
    expect(resumedDone.receipts[1]?.status).toBe("succeeded");

    // 4. Rejected / expired / failed transitions to failed with explicit reason and rotates ONLY the terminal leg's key on safe retry.
    const rejected = await executeCoordinatedRefund({
      baseKey: "refund-apr",
      legs: requests,
      priorReceipts: paused.receipts,
      checkApprovalStatus: async () => ({
        approval: { ...baseApproval, status: "rejected", decisionNote: "Need warehouse photo first" },
        refunds: [],
      }),
      call: async () => okAnswer({ refund: { id: "never", status: "succeeded" } }),
    });
    expect(rejected.status).toBe("stopped_at_first_leg");
    expect(rejected.receipts[0]).toMatchObject({
      status: "failed",
      approvalStatus: "rejected",
      approvalTerminal: true,
    });
    expect(rejected.receipts[0]?.error).toContain("Need warehouse photo first");

    const rotatedIntent = prepareCoordinatedIntentForRetry({
      version: 1,
      orderId: "ord-1",
      baseKey: "refund-apr",
      fingerprint: "fp-apr",
      requests,
      outcome: rejected,
      savedAt: Date.now(),
    });
    expect(rotatedIntent.baseKey).toBe("refund-apr");
    expect(rotatedIntent.requests[0]?.idempotencyKey).toBe("refund-apr:return:r1");
    expect(rotatedIntent.requests[1]?.idempotencyKey).toBe("refund-apr:cancel");

    // Server-state intent reconciliation also handles expired approvals directly on reload.
    const reconciledExpired = reconcileIntentWithServerState(
      {
        version: 1,
        orderId: "ord-1",
        baseKey: "refund-apr",
        fingerprint: "fp-apr",
        requests,
        outcome: paused,
        savedAt: Date.now(),
      },
      {
        refunds: [],
        approvals: [{ ...baseApproval, status: "expired" }],
      },
    );
    expect(reconciledExpired.outcome.status).toBe("stopped_at_first_leg");
    expect(reconciledExpired.outcome.receipts[0]?.status).toBe("failed");
    expect(reconciledExpired.outcome.receipts[0]?.approvalTerminal).toBe(true);
    expect(reconciledExpired.outcome.receipts[0]?.error).toContain("expired");
  });

  it("derives authoritative server recovery state with zero sessionStorage (new browser or expired session)", () => {
    const recovered = deriveServerRefundRecovery({
      orderId: "ord-1",
      orderNumber: 1042,
      refunds: [
        { id: "rf_gc_1", status: "succeeded", amountMinor: "1000" },
        { id: "apr-exec-1", stripeRefundId: "re_pend_1", status: "pending", amountMinor: "1500" },
        { id: "rf_direct_pend", providerRefundId: "bt_pend_9", status: "pending", amountMinor: "500" },
      ],
      refundTransactions: [
        { id: "tx-gc-1", provider: "gift_card", kind: "refund", status: "succeeded", amountMinor: "1000", stripeObjectId: "rf_gc_1", providerEventId: "apr-exec-1" },
      ],
      approvals: [
        {
          id: "apr-open-1",
          action: "cm.payment.refund",
          status: "pending",
          reason: "High value refund",
          params: {
            idOrNumber: "ord-1",
            amountMinor: 5000,
            refundLineItems: [{ lineItemId: "line-1", quantity: 2, restockType: "CANCEL" }],
          },
          createdAt: "2026-12-20T12:00:00.000Z",
        },
        {
          id: "apr-exec-1",
          action: "cm.payment.refund",
          status: "executed",
          reason: "Approved return",
          params: {
            idOrNumber: "1042",
            amountMinor: 2500,
            refundLineItems: [{ lineItemId: "line-1", quantity: 1, restockType: "RETURN" }],
          },
          createdAt: "2026-12-20T11:00:00.000Z",
        },
        {
          id: "apr-other-order",
          action: "cm.payment.refund",
          status: "pending",
          reason: "Different order",
          params: { idOrNumber: "ord-999", amountMinor: 900 },
          createdAt: "2026-12-20T12:05:00.000Z",
        },
      ],
    });

    // Other order's approval is excluded; open approval + executed multi-leg pending refund + direct pending refund all appear.
    expect(recovered.map((i) => i.kind)).toEqual(["pending_approval", "pending_provider", "pending_provider"]);
    const pendingApr = recovered[0];
    expect(pendingApr?.kind === "pending_approval" && pendingApr.requestId).toBe("apr-open-1");
    expect(pendingApr?.kind === "pending_approval" && pendingApr.legHint).toBe("cancel");

    const multiLegPending = recovered[1];
    expect(multiLegPending?.kind).toBe("pending_provider");
    if (multiLegPending?.kind === "pending_provider") {
      expect(multiLegPending.requestId).toBe("apr-exec-1");
      expect(multiLegPending.refundIds.sort()).toEqual(["re_pend_1", "rf_gc_1"]);
      expect(multiLegPending.legs).toHaveLength(2);
    }

    const directPending = recovered[2];
    expect(directPending?.kind === "pending_provider" && directPending.refundId).toBe("bt_pend_9");
  });

  it("matches an executed replacement-gift-card-only approval via giftTransactionId instead of sticking at awaiting_order_record", async () => {
    const requests = buildTwoLegRequests("refund-repl-gc");
    const replRefundRow = {
      id: "rf_repl_uuid_1",
      stripeRefundId: null,
      providerRefundId: null,
      giftTransactionId: "tx_repl_1",
      status: "succeeded",
      amountMinor: "2500",
    };
    const otherReplRefundRow = {
      id: "rf_repl_uuid_other",
      stripeRefundId: null,
      providerRefundId: null,
      giftTransactionId: "tx_repl_other",
      status: "succeeded",
      amountMinor: "1000",
    };
    const refundTransactions = [
      {
        id: "tx_repl_1",
        provider: "gift_card",
        kind: "refund",
        status: "succeeded",
        amountMinor: "2500",
        stripeObjectId: "gc_replacement_card_1",
        providerEventId: "apr-repl-only",
      },
      {
        id: "tx_repl_other",
        provider: "gift_card",
        kind: "refund",
        status: "succeeded",
        amountMinor: "1000",
        stripeObjectId: "gc_replacement_card_other",
        providerEventId: "apr-other",
      },
    ];
    const executedApproval: OrderApprovalRef = {
      id: "apr-repl-only",
      action: "cm.payment.refund",
      status: "executed",
      reason: "Refund exceeds staff limit",
      params: {
        idOrNumber: "ord-1",
        amountMinor: 2500,
        refundLineItems: [{ lineItemId: "line-1", quantity: 1, restockType: "RETURN" }],
      },
      outcome: { ok: true },
      createdAt: "2026-12-20T12:00:00.000Z",
    };

    // 1. findOrderRefundsForApprovalRequest matches ONLY the replacement gift card row for this approval via giftTransactionId.
    const matched = findOrderRefundsForApprovalRequest(
      "apr-repl-only",
      [replRefundRow, otherReplRefundRow],
      refundTransactions,
    );
    expect(matched).toEqual([replRefundRow]);

    // 2. reconcileApprovalReceipt promotes the pending_approval leg to succeeded with gift_card provider metadata.
    const pausedReceipt = {
      legId: "return" as const,
      label: "Step 1: Return fulfilled items",
      idempotencyKey: "refund-repl-gc:return",
      status: "pending_approval" as const,
      providerStatus: "pending_approval",
      refundId: null,
      requestId: "apr-repl-only",
      approvalStatus: "pending" as const,
      approvalTerminal: false,
      amountMinor: 2500,
      error: "Refund exceeds staff limit",
      replacementCard: null,
    };
    const reconciled = reconcileApprovalReceipt(
      pausedReceipt,
      executedApproval,
      [replRefundRow, otherReplRefundRow],
      refundTransactions,
    );
    expect(reconciled).toMatchObject({
      status: "succeeded",
      providerStatus: "succeeded",
      refundId: "rf_repl_uuid_1",
      refundIds: ["rf_repl_uuid_1"],
      approvalStatus: "executed",
      error: null,
      settlementLegs: [
        {
          refundId: "rf_repl_uuid_1",
          provider: "gift_card",
          status: "succeeded",
          amountMinor: "2500",
        },
      ],
    });

    // 3. executeCoordinatedRefund advances Step 2 after Step 1's replacement-gift-card-only approval executes.
    const postedKeys: string[] = [];
    const completed = await executeCoordinatedRefund({
      baseKey: "refund-repl-gc",
      legs: requests,
      priorReceipts: [
        pausedReceipt,
        {
          legId: "cancel",
          label: "Step 2: Cancel unfulfilled items",
          idempotencyKey: "refund-repl-gc:cancel",
          status: "pending",
          providerStatus: null,
          refundId: null,
          requestId: null,
          amountMinor: 5000,
          error: null,
          replacementCard: null,
        },
      ],
      checkApprovalStatus: async () => ({
        approval: executedApproval,
        refunds: [replRefundRow, otherReplRefundRow],
        refundTransactions,
      }),
      call: async (_body, key) => {
        postedKeys.push(key);
        return okAnswer({ refund: { id: "rf_step_2", status: "succeeded", amountMinor: 5000, currency: "USD" } });
      },
    });
    expect(postedKeys).toEqual(["refund-repl-gc:cancel"]);
    expect(completed.status).toBe("completed");
    expect(completed.receipts[0]?.status).toBe("succeeded");
    expect(completed.receipts[0]?.refundId).toBe("rf_repl_uuid_1");

    // 4. deriveServerRefundRecovery reports settled (when tracked) instead of awaiting_order_record.
    const recovery = deriveServerRefundRecovery({
      orderId: "ord-1",
      orderNumber: 1042,
      refunds: [replRefundRow, otherReplRefundRow],
      refundTransactions,
      approvals: [executedApproval],
      trackedApprovalIds: new Set(["apr-repl-only"]),
    });
    expect(recovery).toHaveLength(1);
    expect(recovery[0]).toMatchObject({
      kind: "settled",
      requestId: "apr-repl-only",
      refundIds: ["rf_repl_uuid_1"],
    });

    // 5. reconcileIntentWithServerState also promotes a receipt that temporarily landed in awaiting_order_record.
    const awaitingRecordIntent = {
      version: 1 as const,
      orderId: "ord-1",
      baseKey: "refund-repl-gc",
      fingerprint: "fp-repl-gc",
      requests,
      outcome: {
        status: "pending_provider" as const,
        baseKey: "refund-repl-gc",
        receipts: [
          {
            ...pausedReceipt,
            status: "pending_provider" as const,
            providerStatus: "awaiting_order_record",
            approvalStatus: "executed" as const,
          },
          {
            legId: "cancel" as const,
            label: "Step 2: Cancel unfulfilled items",
            idempotencyKey: "refund-repl-gc:cancel",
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
    const recoveredIntent = reconcileIntentWithServerState(awaitingRecordIntent, {
      refunds: [replRefundRow, otherReplRefundRow],
      approvals: [executedApproval],
      refundTransactions,
    });
    expect(recoveredIntent.outcome.status).toBe("partial_failure");
    expect(recoveredIntent.outcome.receipts[0]).toMatchObject({
      status: "succeeded",
      refundId: "rf_repl_uuid_1",
      refundIds: ["rf_repl_uuid_1"],
    });
  });
});

describe("P1-4 authoritative multi-leg approval recovery (>16 legs, missing expected rows, fresh session)", () => {
  it("keeps approval recovery pending when 18 provider legs have legs 1..17 succeeded and leg 18 pending (no 16-leg cap)", () => {
    const requestId = "apr-18-legs";
    const orderRefunds = Array.from({ length: 18 }, (_, idx) => ({
      id: idx === 0 ? requestId : derivedRefundLegId(requestId, idx),
      stripeRefundId: `re_leg_${idx + 1}`,
      status: idx === 17 ? "pending" : "succeeded",
      amountMinor: "100",
    }));
    const approval: OrderApprovalRef = {
      id: requestId,
      action: "cm.payment.refund",
      status: "executed",
      reason: "Large split-payment refund",
      params: { idOrNumber: "ord-18", amountMinor: 1800 },
      outcome: { ok: true },
    };
    const pausedReceipt = {
      legId: "return" as const,
      label: "Step 1: Return fulfilled items",
      idempotencyKey: "refund-18:return",
      status: "pending_approval" as const,
      providerStatus: "pending_approval",
      refundId: null,
      requestId,
      approvalStatus: "pending" as const,
      approvalTerminal: false,
      amountMinor: 1800,
      error: "Waiting for approval",
      replacementCard: null,
    };

    // Even WITHOUT server refundPlans, uncapped derivation finds leg 18 (index 17) and refuses to mark succeeded!
    const matched = findOrderRefundsForApprovalRequest(requestId, orderRefunds);
    expect(matched).toHaveLength(18);

    const reconciledNoPlan = reconcileApprovalReceipt(pausedReceipt, approval, orderRefunds);
    expect(reconciledNoPlan.status).toBe("pending_provider");
    expect(reconciledNoPlan.refundIds).toHaveLength(18);
    expect(reconciledNoPlan.refundIds).toContain("re_leg_18");

    // With authoritative refundPlans, also stays pending_provider and exposes all 18 legs.
    const plan = {
      requestId,
      refundIds: orderRefunds.map((r) => r.stripeRefundId),
      legs: orderRefunds.map((r) => ({
        refundId: r.stripeRefundId,
        provider: "stripe",
        status: r.status,
        amountMinor: r.amountMinor,
      })),
    };
    const reconciledWithPlan = reconcileApprovalReceipt(pausedReceipt, approval, orderRefunds, [], [plan]);
    expect(reconciledWithPlan.status).toBe("pending_provider");
    expect(reconciledWithPlan.settlementLegs).toHaveLength(18);

    const serverRecovery = deriveServerRefundRecovery({
      orderId: "ord-18",
      orderNumber: 1800,
      refunds: orderRefunds,
      approvals: [approval],
      refundPlans: [plan],
    });
    expect(serverRecovery).toHaveLength(1);
    expect(serverRecovery[0]).toMatchObject({
      kind: "pending_provider",
      requestId,
      providerStatus: "pending",
    });
    if (serverRecovery[0]?.kind === "pending_provider") {
      expect(serverRecovery[0].refundIds).toHaveLength(18);
      expect(serverRecovery[0].refundIds).toContain("re_leg_18");
    }

    // Once leg 18 settles, approval recovery promotes cleanly to succeeded.
    const allSettled = orderRefunds.map((r) => ({ ...r, status: "succeeded" }));
    const settled = reconcileApprovalReceipt(pausedReceipt, approval, allSettled, [], [plan]);
    expect(settled.status).toBe("succeeded");
    expect(settled.refundIds).toHaveLength(18);
  });

  it("NEVER reports succeeded when 2 known expected refund IDs exist and only the first succeeded row is visible in orderRefunds", () => {
    const requestId = "apr-missing-leg-2";
    const approval: OrderApprovalRef = {
      id: requestId,
      action: "cm.payment.refund",
      status: "executed",
      reason: "Two-leg refund",
      params: { idOrNumber: "ord-2leg", amountMinor: 2500 },
      outcome: { ok: true },
    };
    const onlyLeg1Visible = [
      { id: requestId, stripeRefundId: "re_known_1", status: "succeeded", amountMinor: "1500" },
    ];

    // Case 1: Known refund IDs come from the receipt itself (no refundPlan provided).
    const receiptWithTwoKnownIds = {
      legId: "return" as const,
      label: "Step 1: Return fulfilled items",
      idempotencyKey: "refund-2leg:return",
      status: "pending_approval" as const,
      providerStatus: "pending_approval",
      refundId: "re_known_1",
      refundIds: ["re_known_1", "re_known_2"],
      requestId,
      approvalStatus: "pending" as const,
      approvalTerminal: false,
      amountMinor: 2500,
      error: "Waiting for approval",
      replacementCard: null,
    };
    const reconciledFromReceipt = reconcileApprovalReceipt(receiptWithTwoKnownIds, approval, onlyLeg1Visible);
    expect(reconciledFromReceipt.status).toBe("pending_provider");
    expect(reconciledFromReceipt.providerStatus).toBe("awaiting_order_record");
    expect(reconciledFromReceipt.refundIds).toEqual(["re_known_1", "re_known_2"]);
    expect(reconciledFromReceipt.settlementLegs).toHaveLength(2);

    // Case 2: Receipt has no refundIds yet, authoritative server refundPlans specifies both IDs.
    const plan = {
      requestId,
      refundIds: ["re_known_1", "re_known_2"],
      legs: [
        { refundId: "re_known_1", provider: "stripe", status: "succeeded", amountMinor: "1500" },
        { refundId: "re_known_2", provider: "stripe", status: "pending", amountMinor: "1000" },
      ],
    };
    const emptyReceipt = {
      legId: "return" as const,
      label: "Step 1: Return fulfilled items",
      idempotencyKey: "refund-2leg:return",
      status: "pending_approval" as const,
      providerStatus: "pending_approval",
      refundId: null,
      requestId,
      approvalStatus: "pending" as const,
      approvalTerminal: false,
      amountMinor: 2500,
      error: "Waiting for approval",
      replacementCard: null,
    };
    const reconciledFromPlan = reconcileApprovalReceipt(emptyReceipt, approval, onlyLeg1Visible, [], [plan]);
    expect(reconciledFromPlan.status).toBe("pending_provider");
    expect(reconciledFromPlan.refundIds).toEqual(["re_known_1", "re_known_2"]);

    // Case 3: Fresh browser session deriveServerRefundRecovery sees only leg 1 visible + plan expecting 2 legs -> pending_provider!
    const recovery = deriveServerRefundRecovery({
      orderId: "ord-2leg",
      orderNumber: 2002,
      refunds: onlyLeg1Visible,
      approvals: [approval],
      refundPlans: [plan],
    });
    expect(recovery).toHaveLength(1);
    expect(recovery[0]).toMatchObject({
      kind: "pending_provider",
      requestId,
      refundIds: ["re_known_1", "re_known_2"],
    });

    // Case 4: Once leg 2 appears as failed -> surfaces failure accurately.
    const withLeg2Failed = [
      ...onlyLeg1Visible,
      { id: derivedRefundLegId(requestId, 1), stripeRefundId: "re_known_2", status: "failed", amountMinor: "1000" },
    ];
    const failed = reconcileApprovalReceipt(emptyReceipt, approval, withLeg2Failed, [], [plan]);
    expect(failed.status).toBe("failed");
    expect(failed.approvalTerminal).toBe(true);
  });

  it("recovers an interrupted direct multi-leg refund and an approved multi-leg refund in a fresh browser session (zero storage / expired TTL)", () => {
    // Expired local intent returns null, proving recovery does not depend on localStorage/sessionStorage TTL.
    const requests = buildTwoLegRequests("expired-key");
    const expiredIntent = {
      ...createInFlightCoordinatedIntent({
        orderId: "ord-fresh",
        baseKey: "expired-key",
        fingerprint: "fp-expired",
        requests,
      }),
      savedAt: Date.now() - COORDINATED_REFUND_INTENT_TTL_MS - 60_000,
    };
    expect(parseCoordinatedRefundIntent(JSON.stringify(expiredIntent), "ord-fresh")).toBeNull();

    // Server returns:
    // 1) an approved-but-not-yet-run refund approval,
    // 2) an interrupted direct multi-leg refund plan (no approval row needed) where leg 1 settled and leg 2 is missing.
    const recovered = deriveServerRefundRecovery({
      orderId: "ord-fresh",
      orderNumber: 3003,
      refunds: [
        { id: "rf_gc_settled", status: "succeeded", amountMinor: "1000" },
      ],
      approvals: [
        {
          id: "apr-ready-to-run",
          action: "cm.payment.refund",
          status: "approved",
          reason: "Owner approved",
          params: { idOrNumber: "ord-fresh", amountMinor: 2000 },
          createdAt: "2026-12-20T12:00:00.000Z",
        },
      ],
      refundPlans: [
        {
          requestId: "req-interrupted-direct",
          refundIds: ["rf_gc_settled", "re_missing_provider_leg"],
          legs: [
            { refundId: "rf_gc_settled", provider: "gift_card", status: "succeeded", amountMinor: "1000" },
            { refundId: "re_missing_provider_leg", provider: "stripe", status: "pending", amountMinor: "1500" },
          ],
          replacementGiftCardId: null,
          createdAt: "2026-12-20T11:30:00.000Z",
        },
      ],
    });

    expect(recovered.map((r) => r.kind)).toEqual(["pending_approval", "pending_provider"]);
    expect(recovered[0]).toMatchObject({
      kind: "pending_approval",
      requestId: "apr-ready-to-run",
      approvalStatus: "approved",
    });
    expect(recovered[1]).toMatchObject({
      kind: "pending_provider",
      requestId: "req-interrupted-direct",
      refundIds: ["rf_gc_settled", "re_missing_provider_leg"],
    });
  });

  it("does NOT inject envelope requestId into explicit refundIds for gift-card + replacement-gift-card-only refunds (R2 Medium #3)", () => {
    const requestId = "req-gc-repl-only-1";
    // Real server payload when remaining === 0n: refund.id is the envelope requestId, while cm__refunds ONLY has gc_entry_1 and repl_rf_1.
    const gcOnlyResponse = {
      refund: {
        id: requestId,
        status: "succeeded",
        refundIds: ["gc_entry_1", "repl_rf_1"],
        legs: [
          { refundId: "gc_entry_1", provider: "gift_card", status: "succeeded", amountMinor: "1000" },
          { refundId: "repl_rf_1", provider: "replacement_gift_card", status: "succeeded", amountMinor: "500" },
        ],
        amountMinor: 1500,
        currency: "USD",
      },
      refundIds: ["gc_entry_1", "repl_rf_1"],
      legs: [
        { refundId: "gc_entry_1", provider: "gift_card", status: "succeeded", amountMinor: "1000" },
        { refundId: "repl_rf_1", provider: "replacement_gift_card", status: "succeeded", amountMinor: "500" },
      ],
    };

    const classified = classifyRefundAnswer(okAnswer(gcOnlyResponse, { requestId }));
    expect(classified.kind).toBe("settled");
    if (classified.kind === "settled") {
      expect(classified.refundIds).toEqual(["gc_entry_1", "repl_rf_1"]);
      expect(classified.refundIds).not.toContain(requestId);
    }

    const receipt = {
      legId: "return" as const,
      label: "Step 1: Return fulfilled items",
      idempotencyKey: "gc-repl:return",
      status: "pending_provider" as const,
      providerStatus: "pending",
      refundId: requestId,
      refundIds: ["gc_entry_1", "repl_rf_1"],
      settlementLegs: gcOnlyResponse.legs,
      requestId,
      amountMinor: 1500,
      error: null,
      replacementCard: null,
    };
    expect(receiptRefundIds(receipt)).toEqual(["gc_entry_1", "repl_rf_1"]);
    expect(receiptRefundIds(receipt)).not.toContain(requestId);

    // Order refunds table has ONLY gc_entry_1 and repl_rf_1 — NO row has id === requestId!
    const orderRefunds = [
      { id: "gc_entry_1", stripeRefundId: null, providerRefundId: null, giftTransactionId: "tx_gc_1", status: "succeeded", amountMinor: "1000" },
      { id: "repl_rf_1", stripeRefundId: null, providerRefundId: null, giftTransactionId: "tx_repl_1", status: "succeeded", amountMinor: "500" },
    ];
    const orderRefundTxs = [
      { id: "tx_gc_1", provider: "gift_card", kind: "refund", status: "succeeded", amountMinor: "1000", stripeObjectId: "gc_entry_1", providerEventId: requestId },
      { id: "tx_repl_1", provider: "gift_card", kind: "refund", status: "succeeded", amountMinor: "500", stripeObjectId: "gc_card_repl", providerEventId: requestId },
    ];
    expect(lookupOrderRefundStatus(orderRefunds, receiptRefundIds(receipt))).toBe("settled");

    // Approval reconciliation with envelope outcome.detail.body ALSO settles cleanly (never stuck in pending_provider!).
    const approval: OrderApprovalRef = {
      id: requestId,
      action: "cm.payment.refund",
      status: "executed",
      reason: "Gift card + replacement refund",
      params: { idOrNumber: "ord-gc", amountMinor: 1500 },
      outcome: { ok: true, detail: { status: 201, body: gcOnlyResponse } },
    };
    const reconciled = reconcileApprovalReceipt(receipt, approval, orderRefunds, orderRefundTxs);
    expect(reconciled.status).toBe("succeeded");
    expect(reconciled.refundIds).toEqual(["gc_entry_1", "repl_rf_1"]);

    const recovery = deriveServerRefundRecovery({
      orderId: "ord-gc",
      orderNumber: 4004,
      refunds: orderRefunds,
      refundTransactions: orderRefundTxs,
      approvals: [approval],
      trackedApprovalIds: new Set([requestId]),
    });
    expect(recovery).toHaveLength(1);
    expect(recovery[0]).toMatchObject({
      kind: "settled",
      requestId,
      refundIds: ["gc_entry_1", "repl_rf_1"],
    });
  });

  it("honors approval.outcome.summary.refundLegCount / pendingLegCount / failedLegCount when refundPlans is omitted (R2 Medium #4)", () => {
    // Case 1: 2-leg refund summary emitted by GET /approvals/:id via viewOf(), only 1 succeeded row visible -> MUST stay pending_provider!
    const req2 = "apr-summary-2legs";
    const approval2: OrderApprovalRef = {
      id: req2,
      action: "cm.payment.refund",
      status: "executed",
      reason: "Two-leg split refund",
      params: { idOrNumber: "ord-sum-2", amountMinor: 2500 },
      outcome: {
        ok: true,
        summary: {
          httpStatus: 201,
          resourceKind: "refund",
          hasResourceId: true,
          status: "pending",
          refundLegCount: 2,
          pendingLegCount: 1,
          failedLegCount: 0,
        },
      },
    };
    const receipt2 = {
      legId: "return" as const,
      label: "Step 1: Return fulfilled items",
      idempotencyKey: "sum-2:return",
      status: "pending_approval" as const,
      providerStatus: "pending_approval",
      refundId: null,
      requestId: req2,
      approvalStatus: "pending" as const,
      approvalTerminal: false,
      amountMinor: 2500,
      error: "Waiting for approval",
      replacementCard: null,
    };
    const only1Of2Visible = [
      { id: req2, stripeRefundId: "re_sum2_leg1", status: "succeeded", amountMinor: "1500" },
    ];

    const rec2Pending = reconcileApprovalReceipt(receipt2, approval2, only1Of2Visible);
    expect(rec2Pending.status).toBe("pending_provider");
    expect(rec2Pending.providerStatus).toBe("awaiting_order_record");

    const srv2Pending = deriveServerRefundRecovery({
      orderId: "ord-sum-2",
      orderNumber: 5002,
      refunds: only1Of2Visible,
      approvals: [approval2],
    });
    expect(srv2Pending).toHaveLength(1);
    expect(srv2Pending[0]).toMatchObject({
      kind: "pending_provider",
      requestId: req2,
      providerStatus: "awaiting_order_record",
    });

    // Once both 2 legs are present and succeeded -> settles cleanly!
    const both2Visible = [
      ...only1Of2Visible,
      { id: derivedRefundLegId(req2, 1), stripeRefundId: "re_sum2_leg2", status: "succeeded", amountMinor: "1000" },
    ];
    const rec2Settled = reconcileApprovalReceipt(receipt2, approval2, both2Visible);
    expect(rec2Settled.status).toBe("succeeded");
    expect(rec2Settled.refundIds).toEqual(["re_sum2_leg1", "re_sum2_leg2"]);

    // Case 2: 18-leg refund summary with 17 visible succeeded rows (refundPlans omitted) -> MUST stay pending_provider!
    const req18 = "apr-summary-18legs";
    const approval18: OrderApprovalRef = {
      id: req18,
      action: "cm.payment.refund",
      status: "executed",
      reason: "18-leg split refund",
      params: { idOrNumber: "ord-sum-18", amountMinor: 1800 },
      outcome: {
        ok: true,
        summary: {
          httpStatus: 201,
          resourceKind: "refund",
          hasResourceId: true,
          status: "pending",
          refundLegCount: 18,
          pendingLegCount: 1,
          failedLegCount: 0,
        },
      },
    };
    const first17Rows = Array.from({ length: 17 }, (_, idx) => ({
      id: idx === 0 ? req18 : derivedRefundLegId(req18, idx),
      stripeRefundId: `re_sum18_${idx + 1}`,
      status: "succeeded",
      amountMinor: "100",
    }));
    const rec18Pending = reconcileApprovalReceipt({ ...receipt2, requestId: req18 }, approval18, first17Rows);
    expect(rec18Pending.status).toBe("pending_provider");
    expect(rec18Pending.providerStatus).toBe("awaiting_order_record");

    const all18Rows = [
      ...first17Rows,
      { id: derivedRefundLegId(req18, 17), stripeRefundId: "re_sum18_18", status: "succeeded", amountMinor: "100" },
    ];
    const rec18Settled = reconcileApprovalReceipt({ ...receipt2, requestId: req18 }, approval18, all18Rows);
    expect(rec18Settled.status).toBe("succeeded");
    expect(rec18Settled.refundIds).toHaveLength(18);

    // Case 3: summary.failedLegCount > 0 with 0 visible rows (or missing failed row) fails closed to failed (NEVER settled!).
    const reqFail = "apr-summary-failed";
    const approvalFail: OrderApprovalRef = {
      id: reqFail,
      action: "cm.payment.refund",
      status: "executed",
      reason: "Failed split leg",
      params: { idOrNumber: "ord-sum-fail", amountMinor: 2500 },
      outcome: {
        ok: true,
        summary: {
          httpStatus: 201,
          resourceKind: "refund",
          hasResourceId: true,
          status: "failed",
          refundLegCount: 2,
          pendingLegCount: 0,
          failedLegCount: 1,
        },
      },
    };
    const recFailEmpty = reconcileApprovalReceipt({ ...receipt2, requestId: reqFail }, approvalFail, []);
    expect(recFailEmpty.status).toBe("failed");
    expect(recFailEmpty.approvalTerminal).toBe(true);

    const recFailPartial = reconcileApprovalReceipt(
      { ...receipt2, requestId: reqFail },
      approvalFail,
      [{ id: reqFail, stripeRefundId: "re_ok_only", status: "succeeded", amountMinor: "1500" }],
    );
    expect(recFailPartial.status).toBe("failed");
    expect(recFailPartial.approvalTerminal).toBe(true);
  });

  it("Copilot M5 & M6: strips envelope-only requestId using approval outcome refundIds (without refundPlan) and in executeCoordinatedRefund plan expansion", async () => {
    const reqId = "apr-envelope-gc-only";
    const legacyReceipt = {
      legId: "return" as const,
      label: "Step 1: Return fulfilled items",
      idempotencyKey: "refund-env-gc:return",
      status: "pending_approval" as const,
      providerStatus: "pending_approval",
      refundId: reqId,
      refundIds: [reqId],
      requestId: reqId,
      approvalStatus: "pending" as const,
      approvalTerminal: false,
      amountMinor: 2500,
      error: "Waiting for approval",
      replacementCard: null,
    };
    const approvalWithOutcomeLegs: OrderApprovalRef = {
      id: reqId,
      action: "cm.payment.refund",
      status: "executed",
      reason: "Gift-card only refund",
      params: { idOrNumber: "ord-env-gc", amountMinor: 2500 },
      outcome: {
        ok: true,
        detail: {
          status: 201,
          body: {
            refund: { id: reqId, status: "succeeded" },
            refundIds: ["gc_entry_env_1", "repl_rf_env_1"],
            legs: [
              { refundId: "gc_entry_env_1", provider: "gift_card", status: "succeeded", amountMinor: "1500" },
              { refundId: "repl_rf_env_1", provider: "replacement_gift_card", status: "succeeded", amountMinor: "1000" },
            ],
          },
        },
      },
    };
    const orderRefunds = [
      { id: "gc_entry_env_1", status: "succeeded", amountMinor: "1500" },
      { id: "repl_rf_env_1", status: "succeeded", amountMinor: "1000" },
    ];
    // M5: refundPlans omitted -> outcomeInfo.refundIds excludes nonexistent envelope reqId so settlement succeeds!
    const reconciled = reconcileApprovalReceipt(legacyReceipt, approvalWithOutcomeLegs, orderRefunds);
    expect(reconciled.status).toBe("succeeded");
    expect(reconciled.refundIds).toEqual(["gc_entry_env_1", "repl_rf_env_1"]);

    // M6: executeCoordinatedRefund restoring a legacy envelope-only pending_provider receipt expands against refundPlans
    // without retaining nonexistent reqId, allowing Step 2 to proceed once both actual legs succeeded!
    const legs = buildTwoLegRequests("coord-env-gc");
    const step2Keys: string[] = [];
    const coordRes = await executeCoordinatedRefund({
      baseKey: "coord-env-gc",
      legs,
      priorReceipts: [
        {
          legId: "return",
          label: legs[0]!.label,
          idempotencyKey: legs[0]!.idempotencyKey,
          status: "pending_provider",
          providerStatus: "pending",
          refundId: reqId,
          refundIds: [reqId],
          requestId: reqId,
          amountMinor: legs[0]!.amountMinor,
          error: null,
          replacementCard: null,
        },
      ],
      checkRefundIdsStatus: async () => ({
        status: "settled",
        refunds: orderRefunds,
        refundPlans: [
          {
            requestId: reqId,
            refundIds: ["gc_entry_env_1", "repl_rf_env_1"],
            legs: [
              { refundId: "gc_entry_env_1", provider: "gift_card", status: "succeeded", amountMinor: "1500" },
              { refundId: "repl_rf_env_1", provider: "replacement_gift_card", status: "succeeded", amountMinor: "1000" },
            ],
          },
        ],
      }),
      call: async (_body, idempotencyKey) => {
        step2Keys.push(idempotencyKey);
        return {
          ok: true,
          status: 201,
          pending: null,
          error: null,
          requestId: "req-step2-done",
          data: {
            refund: { id: "rf_step2_done", status: "succeeded" },
            refundIds: ["rf_step2_done"],
            legs: [{ refundId: "rf_step2_done", provider: "stripe", status: "succeeded", amountMinor: "1000" }],
          },
        };
      },
    });
    expect(coordRes.status).toBe("completed");
    expect(step2Keys).toEqual([legs[1]!.idempotencyKey]);
  });
});

describe("P1-7 & P1-8: two-consecutive-check leg count preservation and strict leg completeness", () => {
  it("P1-8: classifyRefundAnswer and executeCoordinatedRefund reject incomplete or duplicated legs and NEVER advance Step 2", async () => {
    const leg1 = { refundId: "r1", provider: "stripe", status: "succeeded", amountMinor: "1500" };
    const missingLeg = okAnswer({
      refund: { id: "r1", status: "succeeded", refundIds: ["r1", "r2"], legs: [leg1] },
    });
    const dupLeg = okAnswer({
      refund: { id: "r1", status: "succeeded", refundIds: ["r1", "r2"], legs: [leg1, { ...leg1 }] },
    });

    expect(classifyRefundAnswer(missingLeg)).toMatchObject({ kind: "uncertain", why: "malformed" });
    expect(classifyRefundAnswer(dupLeg)).toMatchObject({ kind: "uncertain", why: "malformed" });

    for (const badAnswer of [missingLeg, dupLeg]) {
      const requests = buildTwoLegRequests("p1-8-stop");
      const posted: string[] = [];
      const outcome = await executeCoordinatedRefund({
        baseKey: "p1-8-stop",
        legs: requests,
        call: async (_body, key) => {
          posted.push(key);
          return badAnswer;
        },
      });
      expect(posted).toEqual(["p1-8-stop:return"]);
      expect(outcome.status).toBe("stopped_at_first_leg");
      expect(outcome.receipts[0]?.status).toBe("unknown");
      expect(outcome.receipts[1]?.status).toBe("pending");
    }
  });

  it.each([
    { label: "2 expected legs, 1 visible succeeded, WITHOUT refundPlans", totalLegs: 2, visibleCount: 1, withPlans: false },
    { label: "2 expected legs, 1 visible succeeded, WITH refundPlans", totalLegs: 2, visibleCount: 1, withPlans: true },
    { label: "18 expected legs, 17 visible succeeded, WITHOUT refundPlans", totalLegs: 18, visibleCount: 17, withPlans: false },
    { label: "18 expected legs, 17 visible succeeded, WITH refundPlans", totalLegs: 18, visibleCount: 17, withPlans: true },
  ])(
    "P1-7: $label stays pending across check #1 and check #2 with 0 Step 2 POSTs, then settles cleanly when missing leg succeeds",
    async ({ totalLegs, visibleCount, withPlans }) => {
      const requestId = `apr-p17-${totalLegs}-${withPlans ? "plan" : "noplan"}`;
      const baseKey = `coord-p17-${totalLegs}-${withPlans ? "plan" : "noplan"}`;
      const requests = buildTwoLegRequests(baseKey);

      // Step 1 pauses at pending_approval.
      const initial = await executeCoordinatedRefund({
        baseKey,
        legs: requests,
        call: async () => ({
          ok: true,
          status: 202,
          data: { status: "pending_approval", requestId, reason: "Needs approval", level: 1 },
          pending: { requestId, reason: "Needs approval", level: 1 },
          error: null,
          requestId,
        }),
      });
      expect(initial.status).toBe("pending_approval");

      const allRows = Array.from({ length: totalLegs }, (_, idx) => ({
        id: idx === 0 ? requestId : derivedRefundLegId(requestId, idx),
        stripeRefundId: `re_p17_${totalLegs}_${idx + 1}`,
        status: "succeeded",
        amountMinor: "100",
      }));
      const partialRows = allRows.slice(0, visibleCount);
      const refundPlans = withPlans
        ? [
            {
              requestId,
              refundIds: allRows.map((r) => r.stripeRefundId),
              legs: allRows.map((r, idx) => ({
                refundId: r.stripeRefundId,
                provider: "stripe",
                status: idx < visibleCount ? "succeeded" : "pending",
                amountMinor: r.amountMinor,
              })),
            },
          ]
        : [];
      const executedApproval: OrderApprovalRef = {
        id: requestId,
        action: "cm.payment.refund",
        status: "executed",
        reason: "Needs approval",
        params: { idOrNumber: "ord-p17", amountMinor: 2500 },
        outcome: {
          ok: true,
          summary: {
            httpStatus: 201,
            resourceKind: "refund",
            hasResourceId: true,
            status: "pending",
            refundLegCount: totalLegs,
            pendingLegCount: totalLegs - visibleCount,
            failedLegCount: 0,
          },
        },
      };

      // Check #1: approval executed, only visibleCount legs present as succeeded -> pending_provider, 0 next-step calls!
      const posted1: string[] = [];
      let approvalChecks = 0;
      const check1 = await executeCoordinatedRefund({
        baseKey,
        legs: requests,
        priorReceipts: initial.receipts,
        checkApprovalStatus: async () => {
          approvalChecks += 1;
          return { approval: executedApproval, refunds: partialRows, refundPlans };
        },
        checkRefundIdsStatus: async () => ({
          status: "settled",
          refunds: partialRows,
          refundPlans,
        }),
        call: async (_body, key) => {
          posted1.push(key);
          return okAnswer({ refund: { id: "never-1", status: "succeeded" } });
        },
      });
      expect(posted1).toEqual([]);
      expect(approvalChecks).toBe(1);
      expect(check1.status).toBe("pending_provider");
      expect(check1.receipts[0]?.status).toBe("pending_provider");
      expect(check1.receipts[0]?.expectedLegCount).toBe(totalLegs);
      expect(check1.receipts[1]?.status).toBe("pending");

      // Reload round-trip preserves expectedLegCount in persisted intent!
      const serialized = JSON.stringify({
        version: 1,
        orderId: "ord-p17",
        baseKey,
        fingerprint: "fp-p17",
        requests,
        outcome: check1,
        savedAt: Date.now(),
      });
      const parsedAfterReload = parseCoordinatedRefundIntent(serialized, "ord-p17");
      expect(parsedAfterReload?.outcome.receipts[0]?.expectedLegCount).toBe(totalLegs);

      // Reconciling on reload with ONLY partialRows (no approvals, no plans) MUST ALSO stay pending_provider!
      const reconciledReload = reconcileIntentWithServerState(parsedAfterReload!, {
        refunds: partialRows,
        refundPlans,
      });
      expect(reconciledReload.outcome.status).toBe("pending_provider");
      expect(reconciledReload.outcome.receipts[0]?.status).toBe("pending_provider");
      expect(reconciledReload.outcome.receipts[0]?.expectedLegCount).toBe(totalLegs);

      // Check #2: STILL only visibleCount succeeded legs -> MUST stay pending_provider with 0 Step 2 POST calls!
      const posted2: string[] = [];
      const check2 = await executeCoordinatedRefund({
        baseKey,
        legs: requests,
        priorReceipts: parsedAfterReload!.outcome.receipts,
        checkApprovalStatus: async () => {
          approvalChecks += 1;
          return { approval: executedApproval, refunds: partialRows, refundPlans };
        },
        checkRefundIdsStatus: async () => ({
          status: "settled",
          refunds: partialRows,
          refundPlans,
        }),
        call: async (_body, key) => {
          posted2.push(key);
          return okAnswer({ refund: { id: "never-2", status: "succeeded" } });
        },
      });
      expect(posted2).toEqual([]);
      expect(approvalChecks).toBe(2);
      expect(check2.status).toBe("pending_provider");
      expect(check2.receipts[0]?.status).toBe("pending_provider");
      expect(check2.receipts[0]?.expectedLegCount).toBe(totalLegs);
      expect(check2.receipts[1]?.status).toBe("pending");

      // Check #2b (transient approval refresh failure while attached approval exists): fails closed, 0 Step 2 POST calls!
      const postedTransient: string[] = [];
      const checkTransient = await executeCoordinatedRefund({
        baseKey,
        legs: requests,
        priorReceipts: check2.receipts,
        checkApprovalStatus: async () => null,
        checkRefundIdsStatus: async () => ({
          status: "settled",
          refunds: allRows,
          refundPlans,
        }),
        call: async (_body, key) => {
          postedTransient.push(key);
          return okAnswer({ refund: { id: "never-transient", status: "succeeded" } });
        },
      });
      expect(postedTransient).toEqual([]);
      expect(checkTransient.status).toBe("pending_provider");
      expect(checkTransient.receipts[0]?.expectedLegCount).toBe(totalLegs);

      // Check #3: missing leg appears as succeeded -> transitions cleanly to settled and dispatches Step 2!
      const posted3: string[] = [];
      const check3 = await executeCoordinatedRefund({
        baseKey,
        legs: requests,
        priorReceipts: check2.receipts,
        checkApprovalStatus: async () => {
          approvalChecks += 1;
          return {
            approval: executedApproval,
            refunds: allRows,
            refundPlans: withPlans
              ? [
                  {
                    requestId,
                    refundIds: allRows.map((r) => r.stripeRefundId),
                    legs: allRows.map((r) => ({
                      refundId: r.stripeRefundId,
                      provider: "stripe",
                      status: "succeeded",
                      amountMinor: r.amountMinor,
                    })),
                  },
                ]
              : [],
          };
        },
        call: async (_body, key) => {
          posted3.push(key);
          return okAnswer({ refund: { id: "rf_step2_ok", status: "succeeded", amountMinor: 5000, currency: "USD" } });
        },
      });
      expect(posted3).toEqual([`${baseKey}:cancel`]);
      expect(check3.status).toBe("completed");
      expect(check3.receipts[0]?.status).toBe("succeeded");
      expect(check3.receipts[0]?.refundIds).toHaveLength(totalLegs);
      expect(check3.receipts[1]?.status).toBe("succeeded");
    },
  );

  it("High #4: routes direct (non-approval) pending_provider receipts with requestId through resolveApprovalRefundSettlement when refundPlans is absent", () => {
    const requestId = "req-direct-split-1";
    const derivedLeg2 = derivedRefundLegId(requestId, 1);
    const requests = buildTwoLegRequests("direct-split");
    const directPendingIntent = {
      version: 1 as const,
      orderId: "ord-direct-split",
      baseKey: "direct-split",
      fingerprint: "fp-direct-split",
      requests,
      outcome: {
        status: "pending_provider" as const,
        baseKey: "direct-split",
        receipts: [
          {
            legId: "return" as const,
            label: "Step 1: Return fulfilled items",
            idempotencyKey: "direct-split:return",
            status: "pending_provider" as const,
            providerStatus: "pending",
            refundId: "re_direct_leg_1",
            requestId,
            amountMinor: 2500,
            error: "Pending at provider",
            replacementCard: null,
          },
          {
            legId: "cancel" as const,
            label: "Step 2: Cancel unfulfilled items",
            idempotencyKey: "direct-split:cancel",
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

    // Leg 1 succeeded, derived split Leg 2 is still pending, NO refundPlans, NO approvalStatus: MUST stay pending_provider!
    const stillPending = reconcileIntentWithServerState(directPendingIntent, {
      refunds: [
        { id: requestId, stripeRefundId: "re_direct_leg_1", status: "succeeded", amountMinor: "1500" },
        { id: derivedLeg2, stripeRefundId: "re_direct_leg_2", status: "pending", amountMinor: "1000" },
      ],
    });
    expect(stillPending.outcome.status).toBe("pending_provider");
    expect(stillPending.outcome.receipts[0]?.status).toBe("pending_provider");
    expect(stillPending.outcome.receipts[0]?.approvalStatus).toBeUndefined();
    expect(stillPending.outcome.receipts[0]?.refundIds).toEqual(["re_direct_leg_1", "re_direct_leg_2"]);
    expect(stillPending.outcome.receipts[0]?.expectedLegCount).toBe(2);

    // Split-tender gift card leg matched via refundTransactions (still pending) ALSO blocks premature promotion!
    const giftPending = reconcileIntentWithServerState(directPendingIntent, {
      refunds: [
        { id: requestId, stripeRefundId: "re_direct_leg_1", status: "succeeded", amountMinor: "1500" },
        { id: "rf_gc_split", giftTransactionId: "tx_gc_split", status: "pending", amountMinor: "1000" },
      ],
      refundTransactions: [
        { id: "tx_gc_split", provider: "gift_card", kind: "refund", status: "pending", amountMinor: "1000", providerEventId: requestId },
      ],
    });
    expect(giftPending.outcome.status).toBe("pending_provider");
    expect(giftPending.outcome.receipts[0]?.status).toBe("pending_provider");
    expect(giftPending.outcome.receipts[0]?.refundIds).toEqual(["re_direct_leg_1", "rf_gc_split"]);

    // If derived split Leg 2 fails -> promotes accurately to failed.
    const failed = reconcileIntentWithServerState(directPendingIntent, {
      refunds: [
        { id: requestId, stripeRefundId: "re_direct_leg_1", status: "succeeded", amountMinor: "1500" },
        { id: derivedLeg2, stripeRefundId: "re_direct_leg_2", status: "failed", amountMinor: "1000" },
      ],
    });
    expect(failed.outcome.status).toBe("stopped_at_first_leg");
    expect(failed.outcome.receipts[0]?.status).toBe("failed");

    // Once ALL legs settle -> promotes cleanly to succeeded without fabricating approvalStatus.
    const settled = reconcileIntentWithServerState(directPendingIntent, {
      refunds: [
        { id: requestId, stripeRefundId: "re_direct_leg_1", status: "succeeded", amountMinor: "1500" },
        { id: derivedLeg2, stripeRefundId: "re_direct_leg_2", status: "succeeded", amountMinor: "1000" },
      ],
    });
    expect(settled.outcome.status).toBe("partial_failure");
    expect(settled.outcome.receipts[0]?.status).toBe("succeeded");
    expect(settled.outcome.receipts[0]?.approvalStatus).toBeUndefined();
    expect(settled.outcome.receipts[0]?.refundIds).toEqual(["re_direct_leg_1", "re_direct_leg_2"]);
  });

  it("Medium #5: holds resolveApprovalRefundSettlement as pending_provider when refundPlans is absent and outcomeSummary status is unknown or pending without refundLegCount", () => {
    const receiptBase = {
      legId: "return" as const,
      label: "Step 1: Return fulfilled items",
      idempotencyKey: "med5:return",
      status: "pending_approval" as const,
      providerStatus: "pending_approval",
      refundId: null,
      requestId: "apr-med5-unknown",
      approvalStatus: "pending" as const,
      approvalTerminal: false,
      amountMinor: 2500,
      error: "Waiting for approval",
      replacementCard: null,
    };

    // Case 1: outcomeSummary.status === "unknown" with 1 visible succeeded row and NO refundPlan -> MUST stay pending_provider!
    const unknownApproval: OrderApprovalRef = {
      id: "apr-med5-unknown",
      action: "cm.payment.refund",
      status: "executed",
      reason: "Malformed leg summary",
      params: { idOrNumber: "ord-med5", amountMinor: 2500 },
      outcome: {
        ok: true,
        summary: {
          httpStatus: 201,
          resourceKind: "refund",
          hasResourceId: true,
          status: "unknown",
          refundLegCount: 1,
          pendingLegCount: 0,
          failedLegCount: 0,
        },
      },
    };
    const oneRow = [{ id: "apr-med5-unknown", stripeRefundId: "re_med5_1", status: "succeeded", amountMinor: "1500" }];
    expect(reconcileApprovalReceipt(receiptBase, unknownApproval, oneRow).status).toBe("pending_provider");
    const srvUnknown = deriveServerRefundRecovery({
      orderId: "ord-med5",
      orderNumber: 5501,
      refunds: oneRow,
      approvals: [unknownApproval],
      trackedApprovalIds: new Set(["apr-med5-unknown"]),
    });
    expect(srvUnknown).toHaveLength(1);
    expect(srvUnknown[0]?.kind).toBe("pending_provider");

    // Case 2: outcomeSummary.status === "pending" WITHOUT refundLegCount and NO refundPlan -> MUST stay pending_provider!
    const pendingNoCountApproval: OrderApprovalRef = {
      id: "apr-med5-pending-nocount",
      action: "cm.payment.refund",
      status: "executed",
      reason: "Pending without count",
      params: { idOrNumber: "ord-med5", amountMinor: 2500 },
      outcome: {
        ok: true,
        summary: {
          httpStatus: 201,
          resourceKind: "refund",
          hasResourceId: true,
          status: "pending",
        },
      },
    };
    const oneRowPending = [{ id: "apr-med5-pending-nocount", stripeRefundId: "re_med5_p1", status: "succeeded", amountMinor: "1500" }];
    expect(
      reconcileApprovalReceipt({ ...receiptBase, requestId: "apr-med5-pending-nocount" }, pendingNoCountApproval, oneRowPending).status,
    ).toBe("pending_provider");
    const srvPendingNoCount = deriveServerRefundRecovery({
      orderId: "ord-med5",
      orderNumber: 5501,
      refunds: oneRowPending,
      approvals: [pendingNoCountApproval],
      trackedApprovalIds: new Set(["apr-med5-pending-nocount"]),
    });
    expect(srvPendingNoCount).toHaveLength(1);
    expect(srvPendingNoCount[0]?.kind).toBe("pending_provider");

    // Case 3: Once an authoritative refundPlan proves all expected legs settled -> settles cleanly!
    const authoritativePlan = {
      requestId: "apr-med5-unknown",
      refundIds: ["re_med5_1"],
      legs: [{ refundId: "re_med5_1", provider: "stripe", status: "succeeded", amountMinor: "1500" }],
    };
    expect(reconcileApprovalReceipt(receiptBase, unknownApproval, oneRow, [], [authoritativePlan]).status).toBe("succeeded");
  });
});

describe("P1-13: canonical local/provider refund ID alias recovery without weakening P1-7 missing-row protection", () => {
  it.each([
    { label: "2-leg WITH refundPlans (local plan -> provider rows)", totalLegs: 2, withPlans: true, planTransitionsToProvider: false },
    { label: "2-leg WITH refundPlans (provider plan vs local receipt)", totalLegs: 2, withPlans: true, planTransitionsToProvider: true },
    { label: "2-leg WITHOUT refundPlans (local receipt -> provider outcome/rows)", totalLegs: 2, withPlans: false, planTransitionsToProvider: false },
    { label: "18-leg WITH refundPlans (local plan -> provider rows)", totalLegs: 18, withPlans: true, planTransitionsToProvider: false },
    { label: "18-leg WITH refundPlans (provider plan vs local receipt)", totalLegs: 18, withPlans: true, planTransitionsToProvider: true },
    { label: "18-leg WITHOUT refundPlans (local receipt -> provider outcome/rows)", totalLegs: 18, withPlans: false, planTransitionsToProvider: false },
  ])(
    "P1-13: $label keeps expectedLegCount exact across mid-recovery alias transitions, reload, and executes Step 2 exactly once",
    async ({ totalLegs, withPlans, planTransitionsToProvider }) => {
      const requestId = `apr-p113-${totalLegs}-${withPlans ? "plan" : "noplan"}-${planTransitionsToProvider ? "prov" : "local"}`;
      const baseKey = `coord-p113-${totalLegs}-${withPlans ? "plan" : "noplan"}-${planTransitionsToProvider ? "prov" : "local"}`;
      const requests = buildTwoLegRequests(baseKey);
      const localIds = Array.from({ length: totalLegs }, (_, idx) =>
        idx === 0 ? requestId : derivedRefundLegId(requestId, idx),
      );
      const providerIds = Array.from({ length: totalLegs }, (_, idx) => `re_p113_${totalLegs}_${idx + 1}`);
      const halfCount = Math.max(1, Math.floor(totalLegs / 2));

      // Step 1 starts as pending_approval.
      const initial = await executeCoordinatedRefund({
        baseKey,
        legs: requests,
        call: async () => ({
          ok: true,
          status: 202,
          data: { status: "pending_approval", requestId, reason: "Needs approval", level: 1 },
          pending: { requestId, reason: "Needs approval", level: 1 },
          error: null,
          requestId,
        }),
      });
      expect(initial.status).toBe("pending_approval");

      const localPlan = {
        requestId,
        refundIds: localIds,
        legs: localIds.map((id) => ({
          refundId: id,
          provider: "stripe",
          status: "pending",
          amountMinor: "100",
        })),
      };
      const providerPlan = {
        requestId,
        refundIds: providerIds,
        legs: providerIds.map((id) => ({
          refundId: id,
          provider: "stripe",
          status: "succeeded",
          amountMinor: "100",
        })),
      };

      const makeApproval = (useProviderDetail: boolean): OrderApprovalRef => ({
        id: requestId,
        action: "cm.payment.refund",
        status: "executed",
        reason: "Needs approval",
        params: { idOrNumber: "ord-p113", amountMinor: 2500 },
        outcome: {
          ok: true,
          ...(useProviderDetail
            ? {
                detail: {
                  status: 201,
                  body: {
                    refund: { id: providerIds[0], status: "pending" },
                    refundIds: providerIds,
                    legs: providerIds.map((id, idx) => ({
                      refundId: id,
                      provider: "stripe",
                      status: idx < halfCount ? "succeeded" : "pending",
                      amountMinor: "100",
                    })),
                  },
                },
              }
            : {
                detail: {
                  status: 201,
                  body: {
                    refund: { id: localIds[0], status: "pending" },
                    refundIds: localIds,
                    legs: localIds.map((id) => ({
                      refundId: id,
                      provider: "stripe",
                      status: "pending",
                      amountMinor: "100",
                    })),
                  },
                },
              }),
          summary: {
            httpStatus: 201,
            resourceKind: "refund",
            hasResourceId: true,
            status: "pending",
            refundLegCount: totalLegs,
            pendingLegCount: totalLegs - halfCount,
            failedLegCount: 0,
          },
        },
      });

      // Check #1: all rows exist initially with LOCAL IDs only (provider IDs not assigned yet) and pending.
      const localOnlyRows = localIds.map((id) => ({
        id,
        stripeRefundId: null,
        providerRefundId: null,
        status: "pending",
        amountMinor: "100",
      }));
      const postedCheck1: string[] = [];
      const check1 = await executeCoordinatedRefund({
        baseKey,
        legs: requests,
        priorReceipts: initial.receipts,
        checkApprovalStatus: async () => ({
          approval: makeApproval(false),
          refunds: localOnlyRows,
          refundPlans: withPlans ? [localPlan] : [],
        }),
        call: async (_body, key) => {
          postedCheck1.push(key);
          return okAnswer({ refund: { id: "never-1", status: "succeeded" } });
        },
      });
      expect(postedCheck1).toEqual([]);
      expect(check1.status).toBe("pending_provider");
      expect(check1.receipts[0]?.expectedLegCount).toBe(totalLegs);
      expect(check1.receipts[0]?.summaryExpectedLegCount).toBe(totalLegs);
      expect(check1.receipts[0]?.refundIds).toEqual(localIds);

      // Check #2: first half of legs acquire provider IDs (stripeRefundId / providerRefundId) and succeed;
      // remaining legs still have local IDs and are pending. Expected count MUST stay totalLegs (never totalLegs + 1)!
      const partialTransitionRows = localIds.map((id, idx) => ({
        id,
        stripeRefundId: idx < halfCount && idx % 2 === 0 ? providerIds[idx]! : null,
        providerRefundId: idx < halfCount && idx % 2 === 1 ? providerIds[idx]! : null,
        status: idx < halfCount ? "succeeded" : "pending",
        amountMinor: "100",
      }));
      const postedCheck2: string[] = [];
      const check2 = await executeCoordinatedRefund({
        baseKey,
        legs: requests,
        priorReceipts: check1.receipts,
        checkApprovalStatus: async () => ({
          approval: makeApproval(!withPlans),
          refunds: partialTransitionRows,
          refundPlans: withPlans ? [localPlan] : [],
        }),
        call: async (_body, key) => {
          postedCheck2.push(key);
          return okAnswer({ refund: { id: "never-2", status: "succeeded" } });
        },
      });
      expect(postedCheck2).toEqual([]);
      expect(check2.status).toBe("pending_provider");
      expect(check2.receipts[0]?.summaryExpectedLegCount).toBe(totalLegs);
      if (withPlans) {
        // When plan uses local IDs and rows transitioned partially, canonicalization keeps expectedLegCount exact.
        expect(check2.receipts[0]?.expectedLegCount).toBe(totalLegs);
        expect(check2.receipts[0]?.refundIds).toHaveLength(totalLegs);
      }

      // Serialize -> reload -> reconcile while still pending -> stays pending with exact summaryExpectedLegCount.
      const serialized = JSON.stringify({
        version: 1,
        orderId: "ord-p113",
        baseKey,
        fingerprint: "fp-p113",
        requests,
        outcome: check2,
        savedAt: Date.now(),
      });
      const reloaded = parseCoordinatedRefundIntent(serialized, "ord-p113");
      expect(reloaded).not.toBeNull();
      expect(reloaded?.outcome.receipts[0]?.summaryExpectedLegCount).toBe(totalLegs);

      const stillPendingAfterReload = reconcileIntentWithServerState(reloaded!, {
        refunds: partialTransitionRows,
        refundPlans: withPlans ? [localPlan] : [],
      });
      expect(stillPendingAfterReload.outcome.status).toBe("pending_provider");
      expect(stillPendingAfterReload.outcome.receipts[0]?.summaryExpectedLegCount).toBe(totalLegs);

      // Check #3: ALL rows now have provider IDs and status="succeeded".
      // Even when receipt has mixed IDs, plan has local (or provider) IDs, and approval has provider IDs,
      // canonicalization collapses every alias pair to the exact totalLegs rows and dispatches Step 2 ONCE!
      const allSettledRows = localIds.map((id, idx) => ({
        id,
        stripeRefundId: idx % 2 === 0 ? providerIds[idx]! : null,
        providerRefundId: idx % 2 === 1 ? providerIds[idx]! : null,
        status: "succeeded",
        amountMinor: "100",
      }));

      // Reconcile on reload WITHOUT approval also converges to succeeded with exact expectedLegCount!
      const reconciledSettled = reconcileIntentWithServerState(reloaded!, {
        refunds: allSettledRows,
        refundPlans: withPlans ? [planTransitionsToProvider ? providerPlan : localPlan] : [],
      });
      expect(reconciledSettled.outcome.receipts[0]?.status).toBe("succeeded");
      expect(reconciledSettled.outcome.receipts[0]?.expectedLegCount).toBe(totalLegs);
      expect(reconciledSettled.outcome.receipts[0]?.summaryExpectedLegCount).toBe(totalLegs);
      expect(reconciledSettled.outcome.receipts[0]?.refundIds).toEqual(providerIds);

      // Full executeCoordinatedRefund from reloaded pending_provider receipt advances Step 2 EXACTLY ONCE!
      const postedStep2: string[] = [];
      const finalOutcome = await executeCoordinatedRefund({
        baseKey,
        legs: requests,
        priorReceipts: reloaded!.outcome.receipts,
        checkApprovalStatus: async () => ({
          approval: makeApproval(true),
          refunds: allSettledRows,
          refundPlans: withPlans ? [planTransitionsToProvider ? providerPlan : localPlan] : [],
        }),
        call: async (_body, key) => {
          postedStep2.push(key);
          return okAnswer({
            refund: { id: "rf_step2_p113_ok", status: "succeeded", amountMinor: 5000, currency: "USD" },
          });
        },
      });
      expect(postedStep2).toEqual([`${baseKey}:cancel`]);
      expect(finalOutcome.status).toBe("completed");
      expect(finalOutcome.receipts[0]?.status).toBe("succeeded");
      expect(finalOutcome.receipts[0]?.expectedLegCount).toBe(totalLegs);
      expect(finalOutcome.receipts[0]?.summaryExpectedLegCount).toBe(totalLegs);
      expect(finalOutcome.receipts[0]?.refundIds).toEqual(providerIds);
      expect(finalOutcome.receipts[1]?.status).toBe("succeeded");
    },
  );

  it("P1-13: self-heals ALREADY-serialized receipts with local+provider aliases (with requestId, without requestId, giftTransactionId, and legacy beta.16 inflated expectedLegCount)", async () => {
    const requestId = "apr-p113-legacy-2";
    const leg2Local = derivedRefundLegId(requestId, 1);
    const requests = buildTwoLegRequests("p113-legacy");
    const settledRows = [
      { id: requestId, stripeRefundId: "re_leg1_alias", status: "succeeded", amountMinor: "1500" },
      { id: leg2Local, providerRefundId: "bt_leg2_alias", status: "succeeded", amountMinor: "1000" },
    ];

    // Case A: Serialized receipt with authoritative summaryExpectedLegCount=2 carrying BOTH local ID and provider alias + legacy inflated expectedLegCount=3.
    const serializedAliasWithReqId = JSON.stringify({
      version: 1,
      orderId: "ord-legacy-a",
      baseKey: "p113-legacy",
      fingerprint: "fp-legacy-a",
      requests,
      outcome: {
        status: "pending_provider",
        baseKey: "p113-legacy",
        receipts: [
          {
            legId: "return",
            label: "Step 1: Return fulfilled items",
            idempotencyKey: "p113-legacy:return",
            status: "pending_provider",
            providerStatus: "awaiting_order_record",
            refundId: requestId,
            refundIds: [requestId, "re_leg1_alias", leg2Local],
            settlementLegs: [
              { refundId: requestId, provider: "stripe", status: "pending", amountMinor: "1500" },
              { refundId: "re_leg1_alias", provider: "stripe", status: "succeeded", amountMinor: "1500" },
              { refundId: leg2Local, provider: "braintree", status: "pending", amountMinor: "1000" },
            ],
            expectedLegCount: 3,
            summaryExpectedLegCount: 2,
            requestId,
            approvalStatus: "executed",
            approvalTerminal: false,
            amountMinor: 2500,
            error: "Pending at provider",
            replacementCard: null,
          },
          {
            legId: "cancel",
            label: "Step 2: Cancel unfulfilled items",
            idempotencyKey: "p113-legacy:cancel",
            status: "pending",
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
    });
    const parsedA = parseCoordinatedRefundIntent(serializedAliasWithReqId, "ord-legacy-a");
    expect(parsedA).not.toBeNull();
    // Reconcile even WITHOUT approval and WITHOUT refundPlans -> summaryExpectedLegCount=2 + collapsed [requestId, re_leg1_alias] -> 2 distinct legs -> succeeds!
    const healedA = reconcileIntentWithServerState(parsedA!, { refunds: settledRows });
    expect(healedA.outcome.receipts[0]?.status).toBe("succeeded");
    expect(healedA.outcome.receipts[0]?.expectedLegCount).toBe(2);
    expect(healedA.outcome.receipts[0]?.refundIds).toEqual(["re_leg1_alias", "bt_leg2_alias"]);
    expect(healedA.outcome.receipts[0]?.settlementLegs).toHaveLength(2);

    // Case B: Direct receipt WITHOUT requestId carrying BOTH local ID and provider alias + giftTransactionId alias with summaryExpectedLegCount=2.
    const directAliasRows = [
      { id: "gc_local_1", giftTransactionId: "tx_gc_alias_1", status: "succeeded", amountMinor: "1000" },
      { id: "rf_local_card", stripeRefundId: "re_card_alias_2", status: "succeeded", amountMinor: "1500" },
    ];
    const serializedDirectNoReqId = JSON.stringify({
      version: 1,
      orderId: "ord-legacy-b",
      baseKey: "p113-legacy",
      fingerprint: "fp-legacy-b",
      requests,
      outcome: {
        status: "pending_provider",
        baseKey: "p113-legacy",
        receipts: [
          {
            legId: "return",
            label: "Step 1: Return fulfilled items",
            idempotencyKey: "p113-legacy:return",
            status: "pending_provider",
            providerStatus: "pending",
            refundId: "tx_gc_alias_1",
            refundIds: ["tx_gc_alias_1", "gc_local_1", "rf_local_card", "re_card_alias_2"],
            settlementLegs: [
              { refundId: "tx_gc_alias_1", provider: "gift_card", status: "pending", amountMinor: "1000" },
              { refundId: "gc_local_1", provider: "gift_card", status: "succeeded", amountMinor: "1000" },
              { refundId: "rf_local_card", provider: "stripe", status: "pending", amountMinor: "1500" },
              { refundId: "re_card_alias_2", provider: "stripe", status: "succeeded", amountMinor: "1500" },
            ],
            expectedLegCount: 4,
            summaryExpectedLegCount: 2,
            requestId: null,
            amountMinor: 2500,
            error: "Pending at provider",
            replacementCard: null,
          },
          {
            legId: "cancel",
            label: "Step 2: Cancel unfulfilled items",
            idempotencyKey: "p113-legacy:cancel",
            status: "pending",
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
    });
    const parsedB = parseCoordinatedRefundIntent(serializedDirectNoReqId, "ord-legacy-b");
    const healedB = reconcileIntentWithServerState(parsedB!, { refunds: directAliasRows });
    expect(healedB.outcome.receipts[0]?.status).toBe("succeeded");
    expect(healedB.outcome.receipts[0]?.expectedLegCount).toBe(2);
    expect(healedB.outcome.receipts[0]?.refundIds).toEqual(["gc_local_1", "re_card_alias_2"]);
    expect(healedB.outcome.receipts[0]?.settlementLegs).toHaveLength(2);

    // Executing from parsedB via checkRefundIdsStatus advances Step 2 EXACTLY ONCE!
    const postedB: string[] = [];
    const execB = await executeCoordinatedRefund({
      baseKey: "p113-legacy",
      legs: requests,
      priorReceipts: parsedB!.outcome.receipts,
      checkRefundIdsStatus: async () => ({ status: "settled", refunds: directAliasRows }),
      call: async (_body, key) => {
        postedB.push(key);
        return okAnswer({ refund: { id: "rf_step2_b", status: "succeeded", amountMinor: 5000, currency: "USD" } });
      },
    });
    expect(postedB).toEqual(["p113-legacy:cancel"]);
    expect(execB.status).toBe("completed");
    expect(execB.receipts[0]?.expectedLegCount).toBe(2);

    // Case C: Legacy beta.16 already-collapsed receipt with refundIds=["re_leg1_alias", "bt_leg2_alias"] (len 2)
    // and latched inflated expectedLegCount=3 (no summaryExpectedLegCount), reconciled with authoritative summary=2 or plan (len 2).
    const legacyBeta16Inflated = parseCoordinatedRefundIntent(
      JSON.stringify({
        version: 1,
        orderId: "ord-legacy-c",
        baseKey: "p113-legacy",
        fingerprint: "fp-legacy-c",
        requests,
        outcome: {
          status: "pending_provider",
          baseKey: "p113-legacy",
          receipts: [
            {
              legId: "return",
              label: "Step 1: Return fulfilled items",
              idempotencyKey: "p113-legacy:return",
              status: "pending_provider",
              providerStatus: "awaiting_order_record",
              refundId: "re_leg1_alias",
              refundIds: ["re_leg1_alias", "bt_leg2_alias"],
              expectedLegCount: 3,
              requestId,
              approvalStatus: "executed",
              approvalTerminal: false,
              amountMinor: 2500,
              error: "Pending at provider",
              replacementCard: null,
            },
            {
              legId: "cancel",
              label: "Step 2: Cancel unfulfilled items",
              idempotencyKey: "p113-legacy:cancel",
              status: "pending",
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
      }),
      "ord-legacy-c",
    )!;
    const healedBySummary = reconcileIntentWithServerState(legacyBeta16Inflated, {
      refunds: settledRows,
      approvals: [
        {
          id: requestId,
          action: "cm.payment.refund",
          status: "executed",
          reason: "Split refund",
          params: { idOrNumber: "ord-legacy-c", amountMinor: 2500 },
          outcome: {
            ok: true,
            summary: { httpStatus: 201, resourceKind: "refund", hasResourceId: true, status: "pending", refundLegCount: 2, pendingLegCount: 1, failedLegCount: 0 },
          },
        },
      ],
    });
    expect(healedBySummary.outcome.receipts[0]?.status).toBe("succeeded");
    expect(healedBySummary.outcome.receipts[0]?.expectedLegCount).toBe(2);
    expect(healedBySummary.outcome.receipts[0]?.summaryExpectedLegCount).toBe(2);

    const healedByPlan = reconcileIntentWithServerState(legacyBeta16Inflated, {
      refunds: settledRows,
      refundPlans: [{ requestId, refundIds: [requestId, leg2Local] }],
    });
    expect(healedByPlan.outcome.receipts[0]?.status).toBe("succeeded");
    expect(healedByPlan.outcome.receipts[0]?.expectedLegCount).toBe(2);
    expect(healedByPlan.outcome.receipts[0]?.summaryExpectedLegCount).toBe(2);

    // Case D (fail-closed guard): Legacy receipt with expectedLegCount=2 (NO summaryExpectedLegCount, NO plan/approval)
    // carrying local+provider aliases of ONLY ONE settled row must NOT lower its floor to 1 and prematurely advance Step 2.
    const singleSettledRow = [{ id: requestId, stripeRefundId: "re_leg1_alias", status: "succeeded", amountMinor: "1500" }];
    for (const [label, reqId] of [
      ["approval-backed legacy receipt", requestId],
      ["direct legacy receipt without requestId", null],
    ] as const) {
      const legacyMissingSecond = parseCoordinatedRefundIntent(
        JSON.stringify({
          version: 1,
          orderId: "ord-legacy-d",
          baseKey: "p113-legacy",
          fingerprint: "fp-legacy-d",
          requests,
          outcome: {
            status: "pending_provider",
            baseKey: "p113-legacy",
            receipts: [
              {
                legId: "return",
                label: "Step 1: Return fulfilled items",
                idempotencyKey: "p113-legacy:return",
                status: "pending_provider",
                providerStatus: "pending",
                refundId: requestId,
                refundIds: [requestId, "re_leg1_alias"],
                expectedLegCount: 2,
                requestId: reqId,
                ...(reqId ? { approvalStatus: "executed", approvalTerminal: false } : {}),
                amountMinor: 2500,
                error: "Pending at provider",
                replacementCard: null,
              },
              {
                legId: "cancel",
                label: "Step 2: Cancel unfulfilled items",
                idempotencyKey: "p113-legacy:cancel",
                status: "pending",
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
        }),
        "ord-legacy-d",
      )!;
      const keptPending = reconcileIntentWithServerState(legacyMissingSecond, { refunds: singleSettledRow });
      expect(keptPending.outcome.receipts[0]?.status, label).toBe("pending_provider");
      expect(keptPending.outcome.receipts[0]?.expectedLegCount, label).toBe(2);
    }

    // Case E: Legacy executed approval with envelope-only refund.id=requestId plus a 2-leg refundPlan listing distinct gift/card rows
    // must exclude the envelope-only requestId from declaredCanonicalIds (expectedLegCount=2, never 3).
    const envelopeReqId = "apr-envelope-only-2leg";
    const planRows = [
      { id: "rf_gift_row_1", giftTransactionId: "tx_gift_1", status: "succeeded", amountMinor: "1000" },
      { id: "rf_card_row_2", stripeRefundId: "re_card_2", status: "succeeded", amountMinor: "1500" },
    ];
    const envelopeApprovalIntent = parseCoordinatedRefundIntent(
      JSON.stringify({
        version: 1,
        orderId: "ord-legacy-e",
        baseKey: "p113-legacy",
        fingerprint: "fp-legacy-e",
        requests,
        outcome: {
          status: "pending_provider",
          baseKey: "p113-legacy",
          receipts: [
            {
              legId: "return",
              label: "Step 1: Return fulfilled items",
              idempotencyKey: "p113-legacy:return",
              status: "pending_provider",
              providerStatus: "pending",
              refundId: envelopeReqId,
              refundIds: [envelopeReqId],
              expectedLegCount: 1,
              requestId: envelopeReqId,
              approvalStatus: "executed",
              approvalTerminal: false,
              amountMinor: 2500,
              error: "Pending at provider",
              replacementCard: null,
            },
            {
              legId: "cancel",
              label: "Step 2: Cancel unfulfilled items",
              idempotencyKey: "p113-legacy:cancel",
              status: "pending",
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
      }),
      "ord-legacy-e",
    )!;
    const settledEnvelopePlan = reconcileIntentWithServerState(envelopeApprovalIntent, {
      refunds: planRows,
      refundPlans: [{ requestId: envelopeReqId, refundIds: ["rf_gift_row_1", "rf_card_row_2"] }],
      approvals: [
        {
          id: envelopeReqId,
          action: "cm.payment.refund",
          status: "executed",
          reason: "Split gift + card refund",
          params: { idOrNumber: "ord-legacy-e", amountMinor: 2500 },
          outcome: { ok: true, detail: { status: 201, body: { refund: { id: envelopeReqId, status: "pending" } } } },
        },
      ],
    });
    expect(settledEnvelopePlan.outcome.receipts[0]?.status).toBe("succeeded");
    expect(settledEnvelopePlan.outcome.receipts[0]?.expectedLegCount).toBe(2);
    expect(settledEnvelopePlan.outcome.receipts[0]?.refundIds).toEqual(["rf_gift_row_1", "re_card_2"]);
  });

  it("P1-13: handles parallel approval + order read race (approval already has provider IDs while order snapshot still has local-only rows) and converges cleanly after reload", async () => {
    const requestId = "apr-p113-race-2";
    const leg2Local = derivedRefundLegId(requestId, 1);
    const requests = buildTwoLegRequests("p113-race");
    const approvalWithProviderIds: OrderApprovalRef = {
      id: requestId,
      action: "cm.payment.refund",
      status: "executed",
      reason: "Split refund",
      params: { idOrNumber: "ord-race", amountMinor: 2500 },
      outcome: {
        ok: true,
        detail: {
          status: 201,
          body: {
            refund: { id: "re_race_1", status: "succeeded" },
            refundIds: ["re_race_1", "re_race_2"],
            legs: [
              { refundId: "re_race_1", provider: "stripe", status: "succeeded", amountMinor: "1500" },
              { refundId: "re_race_2", provider: "stripe", status: "succeeded", amountMinor: "1000" },
            ],
          },
        },
        summary: {
          httpStatus: 201,
          resourceKind: "refund",
          hasResourceId: true,
          status: "succeeded",
          refundLegCount: 2,
          pendingLegCount: 0,
          failedLegCount: 0,
        },
      },
    };
    const priorReceipt = {
      legId: "return" as const,
      label: "Step 1: Return fulfilled items",
      idempotencyKey: "p113-race:return",
      status: "pending_provider" as const,
      providerStatus: "pending",
      refundId: requestId,
      refundIds: [requestId, leg2Local],
      requestId,
      approvalStatus: "executed" as const,
      approvalTerminal: false,
      amountMinor: 2500,
      error: "Pending",
      replacementCard: null,
    };

    // Race snapshot: approval has provider IDs ["re_race_1", "re_race_2"], while concurrent order snapshot
    // only has row1 linked to re_race_1 and row2 still local-only pending.
    const staleOrderRows = [
      { id: requestId, stripeRefundId: "re_race_1", status: "succeeded", amountMinor: "1500" },
      { id: leg2Local, stripeRefundId: null, status: "pending", amountMinor: "1000" },
    ];
    const duringRace = reconcileApprovalReceipt(priorReceipt, approvalWithProviderIds, staleOrderRows);
    expect(duringRace.status).toBe("pending_provider");
    // Authoritative floor MUST stay 2 (NOT 3)!
    expect(duringRace.summaryExpectedLegCount).toBe(2);

    // Serialize -> reload -> order catches up with stripeRefundId="re_race_2" and status="succeeded" (even WITHOUT approval or plans!)
    const reloaded = parseCoordinatedRefundIntent(
      JSON.stringify({
        version: 1,
        orderId: "ord-race",
        baseKey: "p113-race",
        fingerprint: "fp-race",
        requests,
        outcome: {
          status: "pending_provider",
          baseKey: "p113-race",
          receipts: [
            duringRace,
            {
              legId: "cancel",
              label: "Step 2: Cancel unfulfilled items",
              idempotencyKey: "p113-race:cancel",
              status: "pending",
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
      }),
      "ord-race",
    )!;
    expect(reloaded.outcome.receipts[0]?.summaryExpectedLegCount).toBe(2);

    const caughtUpRows = [
      { id: requestId, stripeRefundId: "re_race_1", status: "succeeded", amountMinor: "1500" },
      { id: leg2Local, stripeRefundId: "re_race_2", status: "succeeded", amountMinor: "1000" },
    ];
    const converged = reconcileIntentWithServerState(reloaded, { refunds: caughtUpRows });
    expect(converged.outcome.receipts[0]?.status).toBe("succeeded");
    expect(converged.outcome.receipts[0]?.expectedLegCount).toBe(2);
    expect(converged.outcome.receipts[0]?.summaryExpectedLegCount).toBe(2);
    expect(converged.outcome.receipts[0]?.refundIds).toEqual(["re_race_1", "re_race_2"]);

    // Direct non-approval executeCoordinatedRefund via checkRefundIdsStatus when receipt has local IDs and plan has provider IDs.
    const postedDirect: string[] = [];
    const { approvalStatus: _as, approvalTerminal: _at, ...directPriorReceipt } = priorReceipt;
    void _as;
    void _at;
    const directRes = await executeCoordinatedRefund({
      baseKey: "p113-race",
      legs: requests,
      priorReceipts: [
        {
          ...directPriorReceipt,
          expectedLegCount: 2,
          summaryExpectedLegCount: 2,
        },
        reloaded.outcome.receipts[1]!,
      ],
      checkRefundIdsStatus: async () => ({
        status: "settled",
        refunds: caughtUpRows,
        refundPlans: [{ requestId, refundIds: ["re_race_1", "re_race_2"] }],
      }),
      call: async (_body, key) => {
        postedDirect.push(key);
        return okAnswer({ refund: { id: "rf_direct_step2", status: "succeeded", amountMinor: 5000, currency: "USD" } });
      },
    });
    expect(postedDirect).toEqual(["p113-race:cancel"]);
    expect(directRes.status).toBe("completed");
    expect(directRes.receipts[0]?.expectedLegCount).toBe(2);
    expect(directRes.receipts[0]?.refundIds).toEqual(["re_race_1", "re_race_2"]);
  });

  it("P1-13 + P1-7 guard: 3 consecutive missing-row checks across reload (2-leg and 18-leg, with and without plans) still stay pending with 0 premature writes even when present rows already transitioned to provider IDs", async () => {
    for (const totalLegs of [2, 18]) {
      for (const withPlans of [false, true]) {
        const requestId = `apr-p17-3chk-${totalLegs}-${withPlans ? "plan" : "noplan"}`;
        const baseKey = `coord-p17-3chk-${totalLegs}-${withPlans ? "plan" : "noplan"}`;
        const requests = buildTwoLegRequests(baseKey);
        const visibleCount = totalLegs - 1;
        const localIds = Array.from({ length: totalLegs }, (_, idx) =>
          idx === 0 ? requestId : derivedRefundLegId(requestId, idx),
        );
        const providerIds = Array.from({ length: totalLegs }, (_, idx) => `re_3chk_${totalLegs}_${idx + 1}`);
        const allRows = localIds.map((id, idx) => ({
          id,
          stripeRefundId: providerIds[idx]!,
          status: "succeeded",
          amountMinor: "100",
        }));
        const partialRows = allRows.slice(0, visibleCount);
        const refundPlans = withPlans
          ? [{ requestId, refundIds: localIds }]
          : [];
        const executedApproval: OrderApprovalRef = {
          id: requestId,
          action: "cm.payment.refund",
          status: "executed",
          reason: "Needs approval",
          params: { idOrNumber: "ord-p17-3chk", amountMinor: 2500 },
          outcome: {
            ok: true,
            summary: {
              httpStatus: 201,
              resourceKind: "refund",
              hasResourceId: true,
              status: "pending",
              refundLegCount: totalLegs,
              pendingLegCount: 1,
              failedLegCount: 0,
            },
          },
        };

        let currentReceipts: RefundLegReceipt[] = [
          {
            legId: "return",
            label: "Step 1: Return fulfilled items",
            idempotencyKey: `${baseKey}:return`,
            status: "pending_approval",
            providerStatus: "pending_approval",
            refundId: null,
            requestId,
            approvalStatus: "pending",
            approvalTerminal: false,
            amountMinor: 2500,
            error: "Waiting for approval",
            replacementCard: null,
          },
          {
            legId: "cancel",
            label: "Step 2: Cancel unfulfilled items",
            idempotencyKey: `${baseKey}:cancel`,
            status: "pending",
            providerStatus: null,
            refundId: null,
            requestId: null,
            amountMinor: 5000,
            error: null,
            replacementCard: null,
          },
        ];

        const prematurePosts: string[] = [];
        for (let checkNum = 1; checkNum <= 3; checkNum += 1) {
          const res = await executeCoordinatedRefund({
            baseKey,
            legs: requests,
            priorReceipts: currentReceipts,
            checkApprovalStatus: async () => ({
              approval: executedApproval,
              refunds: partialRows,
              refundPlans,
            }),
            call: async (_body, key) => {
              prematurePosts.push(key);
              return okAnswer({ refund: { id: "never", status: "succeeded" } });
            },
          });
          expect(res.status).toBe("pending_provider");
          expect(res.receipts[0]?.expectedLegCount).toBe(totalLegs);
          expect(res.receipts[0]?.summaryExpectedLegCount).toBe(totalLegs);

          // Serialize -> reload -> reconcile WITHOUT approval AND WITHOUT plans MUST still stay pending!
          const parsed = parseCoordinatedRefundIntent(
            JSON.stringify({
              version: 1,
              orderId: "ord-p17-3chk",
              baseKey,
              fingerprint: "fp-3chk",
              requests,
              outcome: res,
              savedAt: Date.now(),
            }),
            "ord-p17-3chk",
          )!;
          const reconciled = reconcileIntentWithServerState(parsed, { refunds: partialRows });
          expect(reconciled.outcome.status).toBe("pending_provider");
          expect(reconciled.outcome.receipts[0]?.expectedLegCount).toBe(totalLegs);
          expect(reconciled.outcome.receipts[0]?.summaryExpectedLegCount).toBe(totalLegs);
          currentReceipts = reconciled.outcome.receipts;
        }
        expect(prematurePosts).toEqual([]);

        // Once the missing row succeeds -> advances Step 2 EXACTLY ONCE!
        const finalPosts: string[] = [];
        const settledRes = await executeCoordinatedRefund({
          baseKey,
          legs: requests,
          priorReceipts: currentReceipts,
          checkApprovalStatus: async () => ({
            approval: executedApproval,
            refunds: allRows,
            refundPlans,
          }),
          call: async (_body, key) => {
            finalPosts.push(key);
            return okAnswer({ refund: { id: "rf_step2_done", status: "succeeded", amountMinor: 5000, currency: "USD" } });
          },
        });
        expect(finalPosts).toEqual([`${baseKey}:cancel`]);
        expect(settledRes.status).toBe("completed");
        expect(settledRes.receipts[0]?.expectedLegCount).toBe(totalLegs);
        expect(settledRes.receipts[0]?.refundIds).toEqual(providerIds);
      }
    }
  });

  it("P1-13: deriveServerRefundRecovery deduplicates excludeRefundIds and trackedRefundIds across local and provider aliases", () => {
    const requestId = "apr-p113-srv-rec";
    const leg2 = derivedRefundLegId(requestId, 1);
    const refunds = [
      { id: requestId, stripeRefundId: "re_srv_1", status: "succeeded", amountMinor: "1500" },
      { id: leg2, providerRefundId: "bt_srv_2", status: "succeeded", amountMinor: "1000" },
    ];
    const excluded = deriveServerRefundRecovery({
      orderId: "ord-srv-alias",
      orderNumber: 9011,
      refunds,
      approvals: [
        {
          id: requestId,
          action: "cm.payment.refund",
          status: "executed",
          reason: "Split refund",
          params: { idOrNumber: "ord-srv-alias", amountMinor: 2500 },
          outcome: { ok: true, summary: { httpStatus: 201, resourceKind: "refund", hasResourceId: true, status: "succeeded", refundLegCount: 2, pendingLegCount: 0, failedLegCount: 0 } },
        },
      ],
      trackedApprovalIds: new Set([requestId]),
      // Caller tracks/excludes LOCAL IDs while live order rows now expose provider IDs:
      excludeRefundIds: new Set([requestId, leg2]),
    });
    expect(excluded).toEqual([]);

    const trackedSettled = deriveServerRefundRecovery({
      orderId: "ord-srv-alias",
      orderNumber: 9011,
      refunds: [{ id: "rf_local_only", providerRefundId: "bt_direct_settled", status: "succeeded", amountMinor: "1000" }],
      trackedRefundIds: new Set(["rf_local_only"]),
    });
    expect(trackedSettled).toHaveLength(1);
    expect(trackedSettled[0]?.kind).toBe("settled");
  });

  it.each([
    { label: "approval-backed 2-leg", mode: "approval" as const, totalLegs: 2 },
    { label: "approval-backed 18-leg", mode: "approval" as const, totalLegs: 18 },
    { label: "direct (no requestId) 2-leg", mode: "direct_no_req" as const, totalLegs: 2 },
    { label: "direct (no requestId) 18-leg", mode: "direct_no_req" as const, totalLegs: 18 },
    { label: "direct (with requestId, no approval) 2-leg", mode: "direct_with_req" as const, totalLegs: 2 },
    { label: "direct (with requestId, no approval) 18-leg", mode: "direct_with_req" as const, totalLegs: 18 },
  ])(
    "P1-13 residual: $label legacy mixed-ID receipt (no refundPlan, no summaryExpectedLegCount) does NOT inflate persisted expectedLegCount while bridging row is temporarily missing and converges cleanly after reload",
    async ({ mode, totalLegs }) => {
      const requestId = mode === "direct_no_req" ? null : `req-p113-res-${mode}-${totalLegs}`;
      const baseKey = `coord-p113-res-${mode}-${totalLegs}`;
      const orderId = `ord-p113-res-${mode}-${totalLegs}`;
      const requests = buildTwoLegRequests(baseKey);
      const localIds = Array.from({ length: totalLegs }, (_, idx) =>
        idx === 0
          ? (requestId ?? `loc_direct_${totalLegs}_1`)
          : requestId
            ? derivedRefundLegId(requestId, idx)
            : `loc_direct_${totalLegs}_${idx + 1}`,
      );
      const providerAliasLeg1 = `prov_p113_res_${mode}_${totalLegs}_1`;
      // Legacy receipt carries the correct expectedLegCount (2 or 18) plus ALL local IDs AND a provider alias for leg 1,
      // with NO refundPlan and NO summaryExpectedLegCount.
      const mixedIds = [localIds[0]!, providerAliasLeg1, ...localIds.slice(1)];
      const mixedLegs = mixedIds.map((refundId) => ({
        refundId,
        provider: "braintree",
        status: "pending",
        amountMinor: "100",
      }));

      const initialIntent = parseCoordinatedRefundIntent(
        JSON.stringify({
          version: 1,
          orderId,
          baseKey,
          fingerprint: `fp-${baseKey}`,
          requests,
          outcome: {
            status: "pending_provider",
            baseKey,
            receipts: [
              {
                legId: "return",
                label: "Step 1: Return fulfilled items",
                idempotencyKey: `${baseKey}:return`,
                status: "pending_provider",
                providerStatus: "pending",
                refundId: localIds[0]!,
                refundIds: mixedIds,
                settlementLegs: mixedLegs,
                expectedLegCount: totalLegs,
                requestId,
                ...(mode === "approval" ? { approvalStatus: "executed", approvalTerminal: false } : {}),
                amountMinor: 2500,
                error: "Pending at provider",
                replacementCard: null,
              },
              {
                legId: "cancel",
                label: "Step 2: Cancel unfulfilled items",
                idempotencyKey: `${baseKey}:cancel`,
                status: "pending",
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
        }),
        orderId,
      )!;
      expect(initialIntent.outcome.receipts[0]?.expectedLegCount).toBe(totalLegs);
      expect(initialIntent.outcome.receipts[0]?.summaryExpectedLegCount).toBeUndefined();

      const bridgingRow1 = {
        id: localIds[0]!,
        stripeRefundId: null,
        providerRefundId: providerAliasLeg1,
        status: "succeeded",
        amountMinor: "100",
      };
      const remainingSettledRows = localIds.slice(1).map((id, idx) => ({
        id,
        stripeRefundId: idx % 2 === 0 ? `re_p113_res_${mode}_${totalLegs}_${idx + 2}` : null,
        providerRefundId: idx % 2 === 1 ? `bt_p113_res_${mode}_${totalLegs}_${idx + 2}` : null,
        status: "succeeded",
        amountMinor: "100",
      }));
      const allSettledRows = [bridgingRow1, ...remainingSettledRows];
      const approvalNoSummary: OrderApprovalRef | null =
        mode === "approval" && requestId
          ? {
              id: requestId,
              action: "cm.payment.refund",
              status: "executed",
              reason: "Split refund",
              params: { idOrNumber: orderId, amountMinor: 2500 },
              outcome: { ok: true },
            }
          : null;

      // Also verify direct reconcileApprovalReceipt with zero rows visible does NOT inflate expectedLegCount.
      if (mode === "approval" && approvalNoSummary) {
        const emptyRowsReconciled = reconcileApprovalReceipt(
          initialIntent.outcome.receipts[0]!,
          approvalNoSummary,
          [],
        );
        expect(emptyRowsReconciled.status).toBe("pending_provider");
        expect(emptyRowsReconciled.expectedLegCount).toBe(totalLegs);
        expect(emptyRowsReconciled.refundIds).toContain(localIds[0]!);
        expect(emptyRowsReconciled.refundIds).toContain(providerAliasLeg1);
      }

      // Pass 1 (reconcileIntentWithServerState): bridging row 1 is temporarily missing; rows 2..N are visible & settled.
      const pass1Reconciled = reconcileIntentWithServerState(initialIntent, {
        refunds: remainingSettledRows,
        ...(approvalNoSummary ? { approvals: [approvalNoSummary] } : {}),
      });
      expect(pass1Reconciled.outcome.status).toBe("pending_provider");
      expect(pass1Reconciled.outcome.receipts[0]?.status).toBe("pending_provider");
      expect(pass1Reconciled.outcome.receipts[0]?.expectedLegCount).toBe(totalLegs);
      expect(pass1Reconciled.outcome.receipts[0]?.summaryExpectedLegCount).toBeUndefined();
      expect(pass1Reconciled.outcome.receipts[0]?.refundIds).toContain(localIds[0]!);
      expect(pass1Reconciled.outcome.receipts[0]?.refundIds).toContain(providerAliasLeg1);

      // Full JSON serialize + reload after Pass 1.
      const reloadedAfterPass1 = parseCoordinatedRefundIntent(JSON.stringify(pass1Reconciled), orderId)!;
      expect(reloadedAfterPass1.outcome.receipts[0]?.expectedLegCount).toBe(totalLegs);

      // Pass 1b (executeCoordinatedRefund while bridging row 1 is STILL missing): stays pending_provider, 0 Step 2 POSTs, expectedLegCount stays exact!
      const prematurePosts: string[] = [];
      const pass1bExec = await executeCoordinatedRefund({
        baseKey,
        legs: requests,
        priorReceipts: reloadedAfterPass1.outcome.receipts,
        ...(mode === "approval" && approvalNoSummary
          ? {
              checkApprovalStatus: async () => ({
                approval: approvalNoSummary,
                refunds: remainingSettledRows,
              }),
            }
          : {
              checkRefundIdsStatus: async () => ({
                status: "pending_provider",
                refunds: remainingSettledRows,
              }),
            }),
        call: async (_body, key) => {
          prematurePosts.push(key);
          return okAnswer({ refund: { id: "never", status: "succeeded" } });
        },
      });
      expect(prematurePosts).toEqual([]);
      expect(pass1bExec.status).toBe("pending_provider");
      expect(pass1bExec.receipts[0]?.expectedLegCount).toBe(totalLegs);
      expect(pass1bExec.receipts[0]?.refundIds).toContain(localIds[0]!);
      expect(pass1bExec.receipts[0]?.refundIds).toContain(providerAliasLeg1);

      // Also verify transient checkRefundIdsStatus outage (null / omitted refunds) on direct receipts never inflates expectedLegCount!
      if (mode !== "approval") {
        const outageExec = await executeCoordinatedRefund({
          baseKey,
          legs: requests,
          priorReceipts: pass1bExec.receipts,
          checkRefundIdsStatus: async () => null,
          call: async (_body, key) => {
            prematurePosts.push(key);
            return okAnswer({ refund: { id: "never-outage", status: "succeeded" } });
          },
        });
        expect(prematurePosts).toEqual([]);
        expect(outageExec.status).toBe("pending_provider");
        expect(outageExec.receipts[0]?.expectedLegCount).toBe(totalLegs);

        const singleCheckExec = await executeCoordinatedRefund({
          baseKey,
          legs: requests,
          priorReceipts: pass1bExec.receipts,
          checkRefundStatus: async (id) =>
            id === localIds[0] || id === providerAliasLeg1 ? null : "settled",
          call: async (_body, key) => {
            prematurePosts.push(key);
            return okAnswer({ refund: { id: "never-single", status: "succeeded" } });
          },
        });
        expect(prematurePosts).toEqual([]);
        expect(singleCheckExec.status).toBe("pending_provider");
        expect(singleCheckExec.receipts[0]?.expectedLegCount).toBe(totalLegs);
      }

      // Full JSON serialize + reload before Pass 2.
      const reloadedBeforePass2 = parseCoordinatedRefundIntent(
        JSON.stringify({
          version: 1,
          orderId,
          baseKey,
          fingerprint: `fp-${baseKey}`,
          requests,
          outcome: pass1bExec,
          savedAt: Date.now(),
        }),
        orderId,
      )!;
      expect(reloadedBeforePass2.outcome.receipts[0]?.expectedLegCount).toBe(totalLegs);

      // Pass 2 (reconcileIntentWithServerState): bridging row 1 returns and all N rows are settled -> converges cleanly to succeeded!
      const pass2Reconciled = reconcileIntentWithServerState(reloadedBeforePass2, {
        refunds: allSettledRows,
        ...(approvalNoSummary ? { approvals: [approvalNoSummary] } : {}),
      });
      expect(pass2Reconciled.outcome.receipts[0]?.status).toBe("succeeded");
      expect(pass2Reconciled.outcome.receipts[0]?.expectedLegCount).toBe(totalLegs);
      expect(pass2Reconciled.outcome.receipts[0]?.refundIds).toHaveLength(totalLegs);
      expect(pass2Reconciled.outcome.receipts[0]?.refundIds).toContain(providerAliasLeg1);
      expect(pass2Reconciled.outcome.receipts[0]?.settlementLegs).toHaveLength(totalLegs);

      // Pass 2 (executeCoordinatedRefund from reloaded receipt): converges to completed and dispatches Step 2 EXACTLY ONCE!
      const step2Posts: string[] = [];
      const pass2Exec = await executeCoordinatedRefund({
        baseKey,
        legs: requests,
        priorReceipts: reloadedBeforePass2.outcome.receipts,
        ...(mode === "approval" && approvalNoSummary
          ? {
              checkApprovalStatus: async () => ({
                approval: approvalNoSummary,
                refunds: allSettledRows,
              }),
            }
          : {
              checkRefundIdsStatus: async () => ({
                status: "settled",
                refunds: allSettledRows,
              }),
            }),
        call: async (_body, key) => {
          step2Posts.push(key);
          return okAnswer({
            refund: { id: `rf_step2_${mode}_${totalLegs}`, status: "succeeded", amountMinor: 5000, currency: "USD" },
          });
        },
      });
      expect(step2Posts).toEqual([`${baseKey}:cancel`]);
      expect(pass2Exec.status).toBe("completed");
      expect(pass2Exec.receipts[0]?.status).toBe("succeeded");
      expect(pass2Exec.receipts[0]?.expectedLegCount).toBe(totalLegs);
      expect(pass2Exec.receipts[0]?.refundIds).toHaveLength(totalLegs);
      expect(pass2Exec.receipts[1]?.status).toBe("succeeded");
    },
  );

  it("P1-13 residual fail-closed guard: legacy receipt stays pending_provider across repeated reloads when expectedLegCount=2 with only 1 real row OR refundIds=['loc_1','loc_2'] without expectedLegCount and row 2 missing", async () => {
    for (const mode of ["approval", "direct"] as const) {
      const requestId = mode === "approval" ? "apr-fc-guard" : null;
      const baseKey = `coord-fc-${mode}`;
      const orderId = `ord-fc-${mode}`;
      const requests = buildTwoLegRequests(baseKey);
      const row1Only = [{ id: "loc_1", providerRefundId: "prov_1", status: "succeeded", amountMinor: "1500" }];
      const bothRows = [
        ...row1Only,
        { id: "loc_2", providerRefundId: "prov_2", status: "succeeded", amountMinor: "1000" },
      ];
      const approvalNoSummary: OrderApprovalRef | null =
        mode === "approval"
          ? {
              id: requestId!,
              action: "cm.payment.refund",
              status: "executed",
              reason: "Split refund",
              params: { idOrNumber: orderId, amountMinor: 2500 },
              outcome: { ok: true },
            }
          : null;

      // Case 1: expectedLegCount=2, only 1 real persisted row ("loc_1") -> MUST stay pending_provider across 3 reloads!
      let intent1 = parseCoordinatedRefundIntent(
        JSON.stringify({
          version: 1,
          orderId,
          baseKey,
          fingerprint: `fp-fc1-${mode}`,
          requests,
          outcome: {
            status: "pending_provider",
            baseKey,
            receipts: [
              {
                legId: "return",
                label: "Step 1: Return fulfilled items",
                idempotencyKey: `${baseKey}:return`,
                status: "pending_provider",
                providerStatus: "pending",
                refundId: "loc_1",
                refundIds: ["loc_1"],
                expectedLegCount: 2,
                requestId,
                ...(mode === "approval" ? { approvalStatus: "executed", approvalTerminal: false } : {}),
                amountMinor: 2500,
                error: "Pending at provider",
                replacementCard: null,
              },
              {
                legId: "cancel",
                label: "Step 2: Cancel unfulfilled items",
                idempotencyKey: `${baseKey}:cancel`,
                status: "pending",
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
        }),
        orderId,
      )!;
      for (let round = 0; round < 3; round += 1) {
        intent1 = reconcileIntentWithServerState(intent1, {
          refunds: row1Only,
          ...(approvalNoSummary ? { approvals: [approvalNoSummary] } : {}),
        });
        expect(intent1.outcome.status, `${mode} case1 round ${round}`).toBe("pending_provider");
        expect(intent1.outcome.receipts[0]?.status, `${mode} case1 round ${round}`).toBe("pending_provider");
        expect(intent1.outcome.receipts[0]?.expectedLegCount, `${mode} case1 round ${round}`).toBe(2);
        intent1 = parseCoordinatedRefundIntent(JSON.stringify(intent1), orderId)!;
      }

      // Case 2: refundIds=["loc_1", "loc_2"] with NO expectedLegCount and row 2 missing -> MUST stay pending_provider across 3 reloads, then settle once row 2 appears!
      let intent2 = parseCoordinatedRefundIntent(
        JSON.stringify({
          version: 1,
          orderId,
          baseKey,
          fingerprint: `fp-fc2-${mode}`,
          requests,
          outcome: {
            status: "pending_provider",
            baseKey,
            receipts: [
              {
                legId: "return",
                label: "Step 1: Return fulfilled items",
                idempotencyKey: `${baseKey}:return`,
                status: "pending_provider",
                providerStatus: "pending",
                refundId: "loc_1",
                refundIds: ["loc_1", "loc_2"],
                requestId,
                ...(mode === "approval" ? { approvalStatus: "executed", approvalTerminal: false } : {}),
                amountMinor: 2500,
                error: "Pending at provider",
                replacementCard: null,
              },
              {
                legId: "cancel",
                label: "Step 2: Cancel unfulfilled items",
                idempotencyKey: `${baseKey}:cancel`,
                status: "pending",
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
        }),
        orderId,
      )!;
      const prematurePosts: string[] = [];
      for (let round = 0; round < 3; round += 1) {
        intent2 = reconcileIntentWithServerState(intent2, {
          refunds: row1Only,
          ...(approvalNoSummary ? { approvals: [approvalNoSummary] } : {}),
        });
        expect(intent2.outcome.status, `${mode} case2 round ${round}`).toBe("pending_provider");
        expect(intent2.outcome.receipts[0]?.status, `${mode} case2 round ${round}`).toBe("pending_provider");
        expect(intent2.outcome.receipts[0]?.refundIds, `${mode} case2 round ${round}`).toContain("loc_2");
        intent2 = parseCoordinatedRefundIntent(JSON.stringify(intent2), orderId)!;

        const execStillPending = await executeCoordinatedRefund({
          baseKey,
          legs: requests,
          priorReceipts: intent2.outcome.receipts,
          ...(mode === "approval" && approvalNoSummary
            ? { checkApprovalStatus: async () => ({ approval: approvalNoSummary, refunds: row1Only }) }
            : { checkRefundIdsStatus: async () => ({ status: "pending_provider", refunds: row1Only }) }),
          call: async (_body, key) => {
            prematurePosts.push(key);
            return okAnswer({ refund: { id: "never", status: "succeeded" } });
          },
        });
        expect(execStillPending.status, `${mode} case2 exec round ${round}`).toBe("pending_provider");
        expect(execStillPending.receipts[0]?.refundIds, `${mode} case2 exec round ${round}`).toContain("loc_2");
        intent2 = parseCoordinatedRefundIntent(
          JSON.stringify({ ...intent2, outcome: execStillPending }),
          orderId,
        )!;
      }
      expect(prematurePosts).toEqual([]);

      // Once row 2 appears and settles -> converges cleanly to succeeded with 2 legs!
      const settled2 = reconcileIntentWithServerState(intent2, {
        refunds: bothRows,
        ...(approvalNoSummary ? { approvals: [approvalNoSummary] } : {}),
      });
      expect(settled2.outcome.receipts[0]?.status).toBe("succeeded");
      expect(settled2.outcome.receipts[0]?.expectedLegCount).toBe(2);
      expect(settled2.outcome.receipts[0]?.refundIds).toEqual(["prov_1", "prov_2"]);
    }
  });

  it.each([
    { label: "2-leg approval mixed body.refundIds (no summary)", source: "approval_body_refundIds" as const, totalLegs: 2 },
    { label: "18-leg approval mixed body.refundIds (no summary)", source: "approval_body_refundIds" as const, totalLegs: 18 },
    { label: "2-leg approval mixed body.legs (no summary)", source: "approval_body_legs" as const, totalLegs: 2 },
    { label: "18-leg approval mixed body.legs (no summary)", source: "approval_body_legs" as const, totalLegs: 18 },
    { label: "2-leg approval mixed body.refunds (no summary)", source: "approval_body_refunds" as const, totalLegs: 2 },
    { label: "18-leg approval mixed body.refunds (no summary)", source: "approval_body_refunds" as const, totalLegs: 18 },
    { label: "2-leg approval mixed body.refundIds + scalar summary.refundLegCount=2", source: "approval_body_refundIds_with_summary" as const, totalLegs: 2 },
    { label: "18-leg approval mixed body.refundIds + scalar summary.refundLegCount=18", source: "approval_body_refundIds_with_summary" as const, totalLegs: 18 },
    { label: "2-leg refundPlan mixed refundIds", source: "refund_plan_mixed_refundIds" as const, totalLegs: 2 },
    { label: "18-leg refundPlan mixed refundIds", source: "refund_plan_mixed_refundIds" as const, totalLegs: 18 },
  ])(
    "P1-13 v9: $label does NOT inflate summaryExpectedLegCount or expectedLegCount while bridging row is absent and converges cleanly after reload",
    async ({ source, totalLegs }) => {
      const requestId = `apr-p113-v9-${source}-${totalLegs}`;
      const baseKey = `coord-p113-v9-${source}-${totalLegs}`;
      const orderId = `ord-p113-v9-${source}-${totalLegs}`;
      const requests = buildTwoLegRequests(baseKey);
      const localIds = Array.from({ length: totalLegs }, (_, idx) =>
        idx === 0 ? requestId : derivedRefundLegId(requestId, idx),
      );
      const providerAliasLeg1 = `prov_v9_${source}_${totalLegs}_1`;
      const mixedIds = [localIds[0]!, providerAliasLeg1, ...localIds.slice(1)];
      expect(mixedIds).toHaveLength(totalLegs + 1);

      const bridgingRow1 = {
        id: localIds[0]!,
        stripeRefundId: null,
        providerRefundId: providerAliasLeg1,
        status: "succeeded",
        amountMinor: "100",
      };
      const remainingSettledRows = localIds.slice(1).map((id, idx) => ({
        id,
        stripeRefundId: idx % 2 === 0 ? `re_v9_${source}_${totalLegs}_${idx + 2}` : null,
        providerRefundId: idx % 2 === 1 ? `bt_v9_${source}_${totalLegs}_${idx + 2}` : null,
        status: "succeeded",
        amountMinor: "100",
      }));
      const allSettledRows = [bridgingRow1, ...remainingSettledRows];
      const hasSummary = source === "approval_body_refundIds_with_summary";

      const approval: OrderApprovalRef = (() => {
        const base = {
          id: requestId,
          action: "cm.payment.refund",
          status: "executed" as const,
          reason: "Split refund",
          params: { idOrNumber: orderId, amountMinor: 2500 },
        };
        if (source === "approval_body_refundIds") {
          return {
            ...base,
            outcome: {
              ok: true,
              detail: {
                status: 201,
                body: {
                  refund: { id: localIds[0]!, status: "pending" },
                  refundIds: mixedIds,
                },
              },
            },
          };
        }
        if (source === "approval_body_legs") {
          return {
            ...base,
            outcome: {
              ok: true,
              detail: {
                status: 201,
                body: {
                  refund: { id: localIds[0]!, status: "pending" },
                  legs: mixedIds.map((refundId) => ({
                    refundId,
                    provider: "braintree",
                    status: "pending",
                    amountMinor: "100",
                  })),
                },
              },
            },
          };
        }
        if (source === "approval_body_refunds") {
          return {
            ...base,
            outcome: {
              ok: true,
              detail: {
                status: 201,
                body: {
                  refunds: mixedIds.map((id) => ({
                    id,
                    provider: "braintree",
                    status: "pending",
                    amountMinor: "100",
                  })),
                },
              },
            },
          };
        }
        if (source === "approval_body_refundIds_with_summary") {
          return {
            ...base,
            outcome: {
              ok: true,
              detail: {
                status: 201,
                body: {
                  refund: { id: localIds[0]!, status: "pending" },
                  refundIds: mixedIds,
                },
              },
              summary: {
                httpStatus: 201,
                resourceKind: "refund",
                hasResourceId: true,
                status: "pending",
                refundLegCount: totalLegs,
                pendingLegCount: 1,
                failedLegCount: 0,
              },
            },
          };
        }
        return {
          ...base,
          outcome: { ok: true },
        };
      })();

      const refundPlans =
        source === "refund_plan_mixed_refundIds"
          ? [
              {
                requestId,
                refundIds: mixedIds,
                legs: localIds.map((refundId, idx) => ({
                  refundId: idx === 0 ? providerAliasLeg1 : refundId,
                  provider: "braintree",
                  status: "pending",
                  amountMinor: "100",
                })),
              },
            ]
          : [];

      const initialIntent = parseCoordinatedRefundIntent(
        JSON.stringify({
          version: 1,
          orderId,
          baseKey,
          fingerprint: `fp-${baseKey}`,
          requests,
          outcome: {
            status: "pending_approval",
            baseKey,
            receipts: [
              {
                legId: "return",
                label: "Step 1: Return fulfilled items",
                idempotencyKey: `${baseKey}:return`,
                status: "pending_approval",
                providerStatus: "pending_approval",
                refundId: null,
                requestId,
                approvalStatus: "pending",
                approvalTerminal: false,
                amountMinor: 2500,
                error: "Waiting for approval",
                replacementCard: null,
              },
              {
                legId: "cancel",
                label: "Step 2: Cancel unfulfilled items",
                idempotencyKey: `${baseKey}:cancel`,
                status: "pending",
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
        }),
        orderId,
      )!;

      // Pass 1: bridging row 1 is temporarily absent from orderRefunds; remaining rows are settled.
      const pass1 = reconcileIntentWithServerState(initialIntent, {
        refunds: remainingSettledRows,
        approvals: [approval],
        refundPlans,
      });
      expect(pass1.outcome.status).toBe("pending_provider");
      expect(pass1.outcome.receipts[0]?.status).toBe("pending_provider");
      expect(pass1.outcome.receipts[0]?.refundIds).toContain(localIds[0]!);
      expect(pass1.outcome.receipts[0]?.refundIds).toContain(providerAliasLeg1);
      if (hasSummary) {
        expect(pass1.outcome.receipts[0]?.summaryExpectedLegCount).toBe(totalLegs);
        expect(pass1.outcome.receipts[0]?.expectedLegCount).toBe(totalLegs);
      } else {
        expect(pass1.outcome.receipts[0]?.summaryExpectedLegCount).toBeUndefined();
        expect(pass1.outcome.receipts[0]?.expectedLegCount).toBe(totalLegs - 1);
      }

      // Serialize -> reload after Pass 1.
      const reloadedAfterPass1 = parseCoordinatedRefundIntent(JSON.stringify(pass1), orderId)!;
      expect(reloadedAfterPass1.outcome.receipts[0]?.summaryExpectedLegCount).toBe(
        hasSummary ? totalLegs : undefined,
      );
      expect(reloadedAfterPass1.outcome.receipts[0]?.expectedLegCount).toBe(
        hasSummary ? totalLegs : totalLegs - 1,
      );

      // Pass 1b (executeCoordinatedRefund while bridging row 1 is STILL missing): 0 premature Step 2 POSTs, counts never inflated!
      const prematurePosts: string[] = [];
      const pass1bExec = await executeCoordinatedRefund({
        baseKey,
        legs: requests,
        priorReceipts: reloadedAfterPass1.outcome.receipts,
        checkApprovalStatus: async () => ({
          approval,
          refunds: remainingSettledRows,
          refundPlans,
        }),
        call: async (_body, key) => {
          prematurePosts.push(key);
          return okAnswer({ refund: { id: "never", status: "succeeded" } });
        },
      });
      expect(prematurePosts).toEqual([]);
      expect(pass1bExec.status).toBe("pending_provider");
      expect(pass1bExec.receipts[0]?.summaryExpectedLegCount).toBe(hasSummary ? totalLegs : undefined);
      expect(pass1bExec.receipts[0]?.expectedLegCount).toBe(hasSummary ? totalLegs : totalLegs - 1);

      const reloadedBeforePass2 = parseCoordinatedRefundIntent(
        JSON.stringify({ ...reloadedAfterPass1, outcome: pass1bExec }),
        orderId,
      )!;

      // Pass 2a (reconcileIntentWithServerState WITH approval/plans): bridging row 1 returns and all rows settled -> succeeded!
      const pass2WithApproval = reconcileIntentWithServerState(reloadedBeforePass2, {
        refunds: allSettledRows,
        approvals: [approval],
        refundPlans,
      });
      expect(pass2WithApproval.outcome.receipts[0]?.status).toBe("succeeded");
      expect(pass2WithApproval.outcome.receipts[0]?.expectedLegCount).toBe(totalLegs);
      expect(pass2WithApproval.outcome.receipts[0]?.summaryExpectedLegCount).toBe(totalLegs);
      expect(pass2WithApproval.outcome.receipts[0]?.refundIds).toHaveLength(totalLegs);
      expect(pass2WithApproval.outcome.receipts[0]?.refundIds).toContain(providerAliasLeg1);

      // Pass 2b (reconcileIntentWithServerState WITHOUT approval AND WITHOUT plans): STILL converges cleanly to succeeded!
      const pass2WithoutApproval = reconcileIntentWithServerState(reloadedBeforePass2, {
        refunds: allSettledRows,
      });
      expect(pass2WithoutApproval.outcome.receipts[0]?.status).toBe("succeeded");
      expect(pass2WithoutApproval.outcome.receipts[0]?.expectedLegCount).toBe(totalLegs);
      expect(pass2WithoutApproval.outcome.receipts[0]?.refundIds).toHaveLength(totalLegs);
      expect(pass2WithoutApproval.outcome.receipts[0]?.refundIds).toContain(providerAliasLeg1);

      // Pass 2c (executeCoordinatedRefund from reloaded receipt): converges to completed and dispatches Step 2 EXACTLY ONCE!
      const step2Posts: string[] = [];
      const pass2Exec = await executeCoordinatedRefund({
        baseKey,
        legs: requests,
        priorReceipts: reloadedBeforePass2.outcome.receipts,
        checkApprovalStatus: async () => ({
          approval,
          refunds: allSettledRows,
          refundPlans,
        }),
        call: async (_body, key) => {
          step2Posts.push(key);
          return okAnswer({
            refund: { id: `rf_v9_step2_${source}_${totalLegs}`, status: "succeeded", amountMinor: 5000, currency: "USD" },
          });
        },
      });
      expect(step2Posts).toEqual([`${baseKey}:cancel`]);
      expect(pass2Exec.status).toBe("completed");
      expect(pass2Exec.receipts[0]?.status).toBe("succeeded");
      expect(pass2Exec.receipts[0]?.expectedLegCount).toBe(totalLegs);
      expect(pass2Exec.receipts[0]?.summaryExpectedLegCount).toBe(totalLegs);
      expect(pass2Exec.receipts[0]?.refundIds).toHaveLength(totalLegs);
      expect(pass2Exec.receipts[1]?.status).toBe("succeeded");
    },
  );

  it("P1-13 v9 fail-closed guard: approval outcome with 2 genuinely distinct legs (loc_1, loc_2) and NO summary.refundLegCount stays pending_provider across reloads even if approval disappears", async () => {
    for (const shape of ["refundIds", "legs", "refunds"] as const) {
      const requestId = `apr-v9-fc-${shape}`;
      const baseKey = `coord-v9-fc-${shape}`;
      const orderId = `ord-v9-fc-${shape}`;
      const requests = buildTwoLegRequests(baseKey);
      const row1Only = [{ id: "loc_1", providerRefundId: "prov_1", status: "succeeded", amountMinor: "1500" }];
      const bothRows = [
        ...row1Only,
        { id: "loc_2", providerRefundId: "prov_2", status: "succeeded", amountMinor: "1000" },
      ];
      const approvalBody =
        shape === "refundIds"
          ? { refund: { id: "loc_1", status: "pending" }, refundIds: ["loc_1", "loc_2"] }
          : shape === "legs"
            ? {
                refund: { id: "loc_1", status: "pending" },
                legs: [
                  { refundId: "loc_1", provider: "braintree", status: "succeeded", amountMinor: "1500" },
                  { refundId: "loc_2", provider: "braintree", status: "pending", amountMinor: "1000" },
                ],
              }
            : {
                refunds: [
                  { id: "loc_1", provider: "braintree", status: "succeeded", amountMinor: "1500" },
                  { id: "loc_2", provider: "braintree", status: "pending", amountMinor: "1000" },
                ],
              };
      const approval: OrderApprovalRef = {
        id: requestId,
        action: "cm.payment.refund",
        status: "executed",
        reason: "Split refund",
        params: { idOrNumber: orderId, amountMinor: 2500 },
        outcome: { ok: true, detail: { status: 201, body: approvalBody } },
      };

      let intent = parseCoordinatedRefundIntent(
        JSON.stringify({
          version: 1,
          orderId,
          baseKey,
          fingerprint: `fp-${baseKey}`,
          requests,
          outcome: {
            status: "pending_approval",
            baseKey,
            receipts: [
              {
                legId: "return",
                label: "Step 1: Return fulfilled items",
                idempotencyKey: `${baseKey}:return`,
                status: "pending_approval",
                providerStatus: "pending_approval",
                refundId: null,
                requestId,
                approvalStatus: "pending",
                approvalTerminal: false,
                amountMinor: 2500,
                error: "Waiting for approval",
                replacementCard: null,
              },
              {
                legId: "cancel",
                label: "Step 2: Cancel unfulfilled items",
                idempotencyKey: `${baseKey}:cancel`,
                status: "pending",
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
        }),
        orderId,
      )!;

      // Pass 1 (with approval, ONLY loc_1 present): MUST stay pending_provider and persist loc_2 in refundIds!
      intent = reconcileIntentWithServerState(intent, {
        refunds: row1Only,
        approvals: [approval],
      });
      expect(intent.outcome.status, `${shape} pass 1`).toBe("pending_provider");
      expect(intent.outcome.receipts[0]?.status, `${shape} pass 1`).toBe("pending_provider");
      expect(intent.outcome.receipts[0]?.refundIds, `${shape} pass 1`).toEqual(["prov_1", "loc_2"]);
      expect(intent.outcome.receipts[0]?.summaryExpectedLegCount, `${shape} pass 1`).toBeUndefined();
      intent = parseCoordinatedRefundIntent(JSON.stringify(intent), orderId)!;

      // Passes 2..4 (after reload, approval DISAPPEARS completely, ONLY loc_1 in orderRefunds): MUST stay pending_provider with 0 Step 2 POSTs!
      const prematurePosts: string[] = [];
      for (let round = 2; round <= 4; round += 1) {
        intent = reconcileIntentWithServerState(intent, { refunds: row1Only });
        expect(intent.outcome.status, `${shape} reload round ${round}`).toBe("pending_provider");
        expect(intent.outcome.receipts[0]?.status, `${shape} reload round ${round}`).toBe("pending_provider");
        expect(intent.outcome.receipts[0]?.refundIds, `${shape} reload round ${round}`).toEqual(["prov_1", "loc_2"]);
        intent = parseCoordinatedRefundIntent(JSON.stringify(intent), orderId)!;

        const execRes = await executeCoordinatedRefund({
          baseKey,
          legs: requests,
          priorReceipts: intent.outcome.receipts,
          checkApprovalStatus: async () => ({
            approval: { id: requestId, action: "cm.payment.refund", status: "executed", reason: "Split refund", params: { idOrNumber: orderId }, outcome: { ok: true } },
            refunds: row1Only,
          }),
          call: async (_body, key) => {
            prematurePosts.push(key);
            return okAnswer({ refund: { id: "never", status: "succeeded" } });
          },
        });
        expect(execRes.status, `${shape} exec round ${round}`).toBe("pending_provider");
        expect(execRes.receipts[0]?.refundIds, `${shape} exec round ${round}`).toEqual(["prov_1", "loc_2"]);
        intent = parseCoordinatedRefundIntent(JSON.stringify({ ...intent, outcome: execRes }), orderId)!;
      }
      expect(prematurePosts).toEqual([]);

      // Once loc_2 finally appears and settles -> converges cleanly to succeeded with 2 legs!
      const settled = reconcileIntentWithServerState(intent, { refunds: bothRows });
      expect(settled.outcome.receipts[0]?.status, `${shape} settled`).toBe("succeeded");
      expect(settled.outcome.receipts[0]?.expectedLegCount, `${shape} settled`).toBe(2);
      expect(settled.outcome.receipts[0]?.refundIds, `${shape} settled`).toEqual(["prov_1", "prov_2"]);
    }
  });

  it("P1-13 v9: executeCoordinatedRefund never latches unresolved refundIds/plan counts on direct pending_provider POST or plan-only status responses, while still failing closed when plan introduces unchecked IDs", async () => {
    const baseKey = "coord-v9-direct-mixed";
    const orderId = "ord-v9-direct-mixed";
    const requests = buildTwoLegRequests(baseKey);
    const bridgingRow1 = { id: "loc_dir_1", providerRefundId: "prov_dir_1", status: "succeeded", amountMinor: "1500" };
    const row2 = { id: "loc_dir_2", providerRefundId: "prov_dir_2", status: "succeeded", amountMinor: "1000" };

    // 1. Fresh direct POST returning pending_provider with mixed IDs ["loc_dir_1", "prov_dir_1", "loc_dir_2"] (2 real legs).
    const initial = await executeCoordinatedRefund({
      baseKey,
      legs: requests,
      call: async () =>
        okAnswer(
          {
            refund: { id: "loc_dir_1", status: "pending" },
            refundIds: ["loc_dir_1", "prov_dir_1", "loc_dir_2"],
          },
          { status: 201, requestId: "req-v9-direct-mixed" },
        ),
    });
    expect(initial.status).toBe("pending_provider");
    expect(initial.receipts[0]?.summaryExpectedLegCount).toBeUndefined();
    expect(initial.receipts[0]?.expectedLegCount).toBeUndefined();
    expect(initial.receipts[0]?.refundIds).toEqual(["loc_dir_1", "prov_dir_1", "loc_dir_2"]);

    // 2. Plan-only checkRefundIdsStatus response (no refunds array) with mixed plan IDs MUST NOT latch count=3!
    const prematurePosts: string[] = [];
    const planOnlyCheck = await executeCoordinatedRefund({
      baseKey,
      legs: requests,
      priorReceipts: initial.receipts,
      checkRefundIdsStatus: async () => ({
        status: "pending_provider",
        refundPlans: [{ requestId: "req-v9-direct-mixed", refundIds: ["loc_dir_1", "prov_dir_1", "loc_dir_2"] }],
      }),
      call: async (_body, key) => {
        prematurePosts.push(key);
        return okAnswer({ refund: { id: "never", status: "succeeded" } });
      },
    });
    expect(prematurePosts).toEqual([]);
    expect(planOnlyCheck.status).toBe("pending_provider");
    expect(planOnlyCheck.receipts[0]?.summaryExpectedLegCount).toBeUndefined();
    expect(planOnlyCheck.receipts[0]?.expectedLegCount).toBeUndefined();

    // 3. Reload -> bridging row 1 missing (only row 2 present) -> stays pending without inflating to 3.
    const reloadedMid = parseCoordinatedRefundIntent(
      JSON.stringify({
        version: 1,
        orderId,
        baseKey,
        fingerprint: "fp-v9-direct",
        requests,
        outcome: planOnlyCheck,
        savedAt: Date.now(),
      }),
      orderId,
    )!;
    const stillPending = reconcileIntentWithServerState(reloadedMid, { refunds: [row2] });
    expect(stillPending.outcome.receipts[0]?.status).toBe("pending_provider");
    expect(stillPending.outcome.receipts[0]?.summaryExpectedLegCount).toBeUndefined();
    expect(stillPending.outcome.receipts[0]?.expectedLegCount).toBe(1);

    // 4. Reload -> bridging row 1 returns and both rows settle -> completes and dispatches Step 2 ONCE!
    const reloadedBeforeFinal = parseCoordinatedRefundIntent(JSON.stringify(stillPending), orderId)!;
    const finalPosts: string[] = [];
    const completed = await executeCoordinatedRefund({
      baseKey,
      legs: requests,
      priorReceipts: reloadedBeforeFinal.outcome.receipts,
      checkRefundIdsStatus: async () => ({
        status: "settled",
        refunds: [bridgingRow1, row2],
      }),
      call: async (_body, key) => {
        finalPosts.push(key);
        return okAnswer({ refund: { id: "rf_v9_direct_step2", status: "succeeded", amountMinor: 5000, currency: "USD" } });
      },
    });
    expect(finalPosts).toEqual([`${baseKey}:cancel`]);
    expect(completed.status).toBe("completed");
    expect(completed.receipts[0]?.expectedLegCount).toBe(2);
    expect(completed.receipts[0]?.refundIds).toHaveLength(2);

    // 5. Fail-closed guard: plan-only response (no refunds array) introducing an unchecked ID MUST downgrade "settled" to "pending_provider"!
    const uncheckedPlanPosts: string[] = [];
    const downgraded = await executeCoordinatedRefund({
      baseKey: "coord-v9-unchecked-plan",
      legs: buildTwoLegRequests("coord-v9-unchecked-plan"),
      priorReceipts: [
        {
          legId: "return",
          label: "Step 1: Return fulfilled items",
          idempotencyKey: "coord-v9-unchecked-plan:return",
          status: "pending_provider",
          providerStatus: "pending",
          refundId: "loc_only_1",
          refundIds: ["loc_only_1"],
          requestId: "req-v9-unchecked-plan",
          amountMinor: 2500,
          error: "Pending",
          replacementCard: null,
        },
        {
          legId: "cancel",
          label: "Step 2: Cancel unfulfilled items",
          idempotencyKey: "coord-v9-unchecked-plan:cancel",
          status: "pending",
          providerStatus: null,
          refundId: null,
          requestId: null,
          amountMinor: 5000,
          error: null,
          replacementCard: null,
        },
      ],
      checkRefundIdsStatus: async () => ({
        status: "settled",
        refundPlans: [{ requestId: "req-v9-unchecked-plan", refundIds: ["loc_only_1", "loc_unchecked_2"] }],
      }),
      call: async (_body, key) => {
        uncheckedPlanPosts.push(key);
        return okAnswer({ refund: { id: "never", status: "succeeded" } });
      },
    });
    expect(uncheckedPlanPosts).toEqual([]);
    expect(downgraded.status).toBe("pending_provider");
    expect(downgraded.receipts[0]?.refundIds).toEqual(["loc_only_1", "loc_unchecked_2"]);
  });
});
