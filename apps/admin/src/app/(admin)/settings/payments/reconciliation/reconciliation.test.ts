import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proxyPathProblem } from "../../../../../lib/proxy-prefixes.ts";
import { unknownOutcomeMessage } from "../../../../../lib/settings-write.ts";
import {
  LATE_CREDIT_AFTER_FAILED_REFUND_ERROR,
  RESOLUTION_OPTIONS,
  RESOLVED_BIND_CANDIDATE_STATUSES,
  RESOLVED_CONFIRM_STATUSES,
  RESOLVED_MARK_FAILED_STATUSES,
  RESOLVED_REFUND_OR_VOID_STATUSES,
  allowedResolutionsFor,
  buildResolutionPayload,
  defaultResolutionFor,
  filterReconciliationItems,
  formatReconciliationAmount,
  isResolutionFullyResolved,
  kindLabel,
  normalizeReconciliationCounts,
  normalizeReconciliationItem,
  parseResolveReconciliationResponse,
  providerLabel,
  recomputeReconciliationCounts,
  reconcileRefreshedQueue,
  reconciliationIdempotencyKey,
  reconciliationResponseContradiction,
  resolutionOptionsFor,
  resolveReconciliationOperation,
  type ReconciliationCounts,
  type ReconciliationItem,
  type ResolveReconciliationResponse,
} from "./reconciliation.ts";

const hooks = vi.hoisted(() => {
  const slots: unknown[] = [];
  let cursor = 0;
  return {
    active: false,
    begin() { cursor = 0; },
    reset() { slots.length = 0; cursor = 0; },
    useState(initial: unknown) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      return [slots[i], (next: unknown) => { slots[i] = typeof next === "function" ? (next as (v: unknown) => unknown)(slots[i]) : next; }];
    },
    useRef(initial: unknown) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i] as { current: unknown };
    },
  };
});

vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => (hooks.active ? hooks.useState(initial) : actual.useState(initial)),
    useRef: (initial: unknown) => (hooks.active ? hooks.useRef(initial) : actual.useRef(initial)),
    useMemo: (make: () => unknown, deps: unknown[]) => (hooks.active ? make() : actual.useMemo(make, deps)),
  };
});
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  usePathname: () => "/settings/payments/reconciliation",
  useSearchParams: () => new URLSearchParams(),
}));

const sessionMock = vi.hoisted(() => ({
  role: "owner" as "owner" | "staff" | "agent",
}));

vi.mock("../../../../../lib/principal.ts", () => ({
  requireServerSession: async () => ({
    principal: {
      id: "user-1",
      name: "Store owner",
      kind: sessionMock.role === "agent" ? "agent" : "person",
      role: sessionMock.role,
      orgId: "org-1",
      orgName: "Fieldwork Goods",
      currency: "USD",
      timezone: "UTC",
    },
    key: "fixture",
    exp: 1800000000,
    sid: "fixture-sid",
  }),
}));

import { DialogDescription } from "../../../../../components/ui/dialog.tsx";
import { ReconciliationQueue } from "./reconciliation-queue.tsx";
import PaymentReconciliationPage from "./page.tsx";

const PAYPAL_MISMATCH: ReconciliationItem = {
  operationId: "op-pp-1",
  provider: "paypal",
  kind: "confirm",
  state: "needs_manual_resolution",
  reason: "provider:conflict:shipping_address_mismatch_after_capture",
  orderId: null,
  orderNumber: null,
  checkoutId: "chk-101",
  providerOperationId: "PP-CAP-9001",
  amountMinor: "4999",
  currency: "USD",
  candidates: [],
  createdAt: "2026-12-20T10:00:00.000Z",
  updatedAt: "2026-12-20T10:05:00.000Z",
};

const BRAINTREE_AMBIGUOUS: ReconciliationItem = {
  operationId: "op-bt-1",
  provider: "braintree",
  kind: "refund",
  state: "needs_manual_resolution",
  reason: "braintree_ambiguous_refund",
  orderId: "ord-202",
  orderNumber: 1088,
  checkoutId: null,
  providerOperationId: null,
  amountMinor: "2500",
  currency: "USD",
  candidates: [
    { id: "bt_ref_001", amountMinor: "2500", currency: "USD", status: "settled", createdAt: null, correlationTag: "rf_1088_a" },
    { id: "bt_ref_002", amountMinor: "2500", currency: "USD", status: "submitted_for_settlement", createdAt: "2026-12-20T11:02:00.000Z", correlationTag: null },
  ],
  createdAt: "2026-12-20T11:00:00.000Z",
  updatedAt: "2026-12-20T11:04:00.000Z",
};

const STRIPE_PENDING: ReconciliationItem = {
  operationId: "op-st-1",
  provider: "stripe",
  kind: "external_refund",
  state: "reconciling",
  reason: "pending_refund_settlement",
  orderId: "ord-303",
  orderNumber: 1099,
  checkoutId: null,
  providerOperationId: "re_3abc",
  amountMinor: "1200",
  currency: "EUR",
  candidates: [],
  createdAt: "2026-12-20T12:00:00.000Z",
  updatedAt: "2026-12-20T12:01:00.000Z",
};

const ADYEN_NULL_AMOUNT: ReconciliationItem = {
  operationId: "op-ad-1",
  provider: "adyen",
  kind: "createSession",
  state: "unknown",
  reason: "unknown_outcome",
  orderId: null,
  orderNumber: null,
  checkoutId: "chk-404",
  providerOperationId: null,
  amountMinor: null,
  currency: null,
  candidates: [],
  createdAt: "2026-12-20T12:30:00.000Z",
  updatedAt: "2026-12-20T12:31:00.000Z",
};

const ALL_ITEMS = [PAYPAL_MISMATCH, BRAINTREE_AMBIGUOUS, STRIPE_PENDING];
const ALL_COUNTS: ReconciliationCounts = {
  total: 3,
  reconciling: 1,
  needsManualResolution: 2,
  unknown: 0,
};

type Props = Record<string, unknown> & { children?: ReactNode };

function elements(node: unknown): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...Object.values(node.props).flatMap((v) => (Array.isArray(v) || isValidElement(v) ? elements(v) : []))];
}

const one = (tree: ReactNode, match: (el: ReactElement<Props>) => boolean, what: string) => {
  const found = elements(tree).filter(match);
  expect(found, what).toHaveLength(1);
  return found[0]!.props;
};

describe("payment reconciliation helpers", () => {
  it("filters by provider, state, kind, and search query across IDs, order numbers, reasons, and candidates", () => {
    expect(filterReconciliationItems(ALL_ITEMS, { provider: "paypal", state: "all", kind: "all", query: "" }).map((i) => i.operationId)).toEqual(["op-pp-1"]);
    expect(filterReconciliationItems(ALL_ITEMS, { provider: "all", state: "reconciling", kind: "all", query: "" }).map((i) => i.operationId)).toEqual(["op-st-1"]);
    expect(filterReconciliationItems(ALL_ITEMS, { provider: "all", state: "all", kind: "confirm", query: "" }).map((i) => i.operationId)).toEqual(["op-pp-1"]);
    expect(filterReconciliationItems(ALL_ITEMS, { provider: "all", state: "all", kind: "external_refund", query: "" }).map((i) => i.operationId)).toEqual(["op-st-1"]);
    expect(filterReconciliationItems(ALL_ITEMS, { provider: "all", state: "all", kind: "refund", query: "" }).map((i) => i.operationId)).toEqual(["op-bt-1"]);
    expect(filterReconciliationItems(ALL_ITEMS, { provider: "all", state: "all", kind: "all", query: "bt_ref_002" }).map((i) => i.operationId)).toEqual(["op-bt-1"]);
    expect(filterReconciliationItems(ALL_ITEMS, { provider: "all", state: "all", kind: "all", query: "rf_1088_a" }).map((i) => i.operationId)).toEqual(["op-bt-1"]);
    expect(filterReconciliationItems(ALL_ITEMS, { provider: "all", state: "all", kind: "all", query: "#1099" }).map((i) => i.operationId)).toEqual(["op-st-1"]);
    expect(filterReconciliationItems(ALL_ITEMS, { provider: "all", state: "all", kind: "all", query: "address_mismatch" }).map((i) => i.operationId)).toEqual(["op-pp-1"]);
  });

  it("formats all backend providers, kinds, unknown future values, and nullable amounts safely", () => {
    expect(providerLabel("adyen")).toBe("Adyen");
    expect(providerLabel("nmi")).toBe("NMI");
    expect(providerLabel("authorizenet")).toBe("Authorize.Net");
    expect(providerLabel("future_psp")).toBe("future_psp");

    expect(kindLabel("confirm")).toBe("Payment confirmation");
    expect(kindLabel("external_refund")).toBe("External refund");
    expect(kindLabel("refund_poll")).toBe("Refund poll");
    expect(kindLabel("createSession")).toBe("Session creation");
    expect(kindLabel("chargeMit")).toBe("chargeMit");

    expect(formatReconciliationAmount(null, null)).toBe("—");
    expect(formatReconciliationAmount(null, "USD")).toBe("—");
    expect(formatReconciliationAmount("4999", null)).toBe("4999 minor units");
    expect(formatReconciliationAmount("4999", "USD")).toBe("$49.99");
  });

  it("picks sensible default resolutions based on candidates and reason", () => {
    expect(defaultResolutionFor(BRAINTREE_AMBIGUOUS)).toBe("bind_candidate");
    expect(defaultResolutionFor(PAYPAL_MISMATCH)).toBe("refund_or_void");
    expect(defaultResolutionFor(STRIPE_PENDING)).toBe("confirm");
  });

  it("validates audit reason and candidate binding and produces deterministic Idempotency-Keys", () => {
    expect(buildResolutionPayload(BRAINTREE_AMBIGUOUS, {
      resolution: "bind_candidate",
      providerReferenceId: "bt_ref_002",
      reason: "   ",
    })).toEqual({
      ok: false,
      error: "Enter an audit reason explaining how this operation was verified.",
    });

    expect(buildResolutionPayload(BRAINTREE_AMBIGUOUS, {
      resolution: "bind_candidate",
      providerReferenceId: "",
      reason: "Verified in Braintree portal",
    })).toEqual({
      ok: false,
      error: "Select a matching provider candidate before binding.",
    });

    expect(buildResolutionPayload(BRAINTREE_AMBIGUOUS, {
      resolution: "bind_candidate",
      providerReferenceId: undefined,
      reason: "Verified in Braintree portal",
    })).toEqual({
      ok: false,
      error: "Select a matching provider candidate before binding.",
    });

    const first = buildResolutionPayload(BRAINTREE_AMBIGUOUS, {
      resolution: "bind_candidate",
      providerReferenceId: " bt_ref_002 ",
      reason: " Verified transaction timestamp in Braintree portal ",
    });
    const second = buildResolutionPayload(BRAINTREE_AMBIGUOUS, {
      resolution: "bind_candidate",
      providerReferenceId: "bt_ref_002",
      reason: "Verified transaction timestamp in Braintree portal",
    });
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.body).toEqual({
      resolution: "bind_candidate",
      providerReferenceId: "bt_ref_002",
      reason: "Verified transaction timestamp in Braintree portal",
    });
    expect(first.idempotencyKey).toBe(second.idempotencyKey);
    expect(first.idempotencyKey).toBe(reconciliationIdempotencyKey("op-bt-1", first.body));

    const differentAction = buildResolutionPayload(BRAINTREE_AMBIGUOUS, {
      resolution: "mark_failed",
      providerReferenceId: "",
      reason: "Verified no settlement occurred",
    });
    expect(differentAction.ok).toBe(true);
    if (differentAction.ok) {
      expect(differentAction.body).toEqual({
        resolution: "mark_failed",
        reason: "Verified no settlement occurred",
      });
      expect(differentAction.idempotencyKey).not.toBe(first.idempotencyKey);
    }
  });

  it("recomputes queue counts accurately after removing resolved items", () => {
    expect(recomputeReconciliationCounts(ALL_ITEMS)).toEqual({
      ...ALL_COUNTS,
      unsettledConfirmed: 1,
    });
    expect(recomputeReconciliationCounts([PAYPAL_MISMATCH, STRIPE_PENDING])).toEqual({
      total: 2,
      reconciling: 1,
      needsManualResolution: 1,
      unknown: 0,
      unsettledConfirmed: 1,
    });
  });

  it("maps HTTP 409 in_progress to retryable unknownOutcomeMessage so operators reuse the deterministic key", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({ error: "in_progress" }, { status: 409 }),
    );
    try {
      const result = await resolveReconciliationOperation(
        "op-bt-1",
        { resolution: "bind_candidate", providerReferenceId: "bt_ref_001", reason: "Verified" },
        "recon-op-bt-1-bind_candidate-abc",
      );
      expect(result).toEqual({
        kind: "error",
        message: unknownOutcomeMessage(true),
        userErrors: [],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("fails closed when POST /resolve returns HTTP 200 with {}, {ok:false}, or missing shared wire contract fields", async () => {
    const malformedBodies: unknown[] = [
      {},
      { ok: false },
      { ok: false, error: "Ownership check failed." },
      { ok: true, operationId: "op-bt-1", resolution: "bind_candidate", state: "confirmed" },
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "bind_candidate",
        state: "confirmed",
        resolutionStatus: "unknown_status",
        resolved: true,
        providerStatus: null,
        nextDueAt: null,
      },
      {
        ok: true,
        operationId: "op-different",
        resolution: "bind_candidate",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "settled",
        nextDueAt: null,
      },
    ];

    for (const payload of malformedBodies) {
      expect(parseResolveReconciliationResponse(payload, "op-bt-1")).toBeNull();
      vi.stubGlobal("fetch", async () => Response.json(payload, { status: 200 }));
      try {
        const res = await resolveReconciliationOperation(
          "op-bt-1",
          { resolution: "bind_candidate", providerReferenceId: "bt_ref_001", reason: "Verified" },
          "recon-op-bt-1-bind_candidate-abc",
        );
        expect(res.kind, JSON.stringify(payload)).toBe("error");
      } finally {
        vi.unstubAllGlobals();
      }
    }

    // Contradictory responses (including the exact v5 audit fixture and every field-mismatch combination) MUST fail closed.
    const contradictoryBodies: unknown[] = [
      // Exact v5 audit fixture:
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "refund_or_void",
        state: "reconciling",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "pending",
        nextDueAt: null,
        checkoutReleased: false,
      },
      // resolved=true paired with non-terminal states:
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "confirm",
        state: "reconciling",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "settled",
        nextDueAt: null,
      },
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "confirm",
        state: "needs_manual_resolution",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "settled",
        nextDueAt: null,
      },
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "confirm",
        state: "unknown",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "settled",
        nextDueAt: null,
      },
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "confirm",
        state: "sent",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "settled",
        nextDueAt: null,
      },
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "confirm",
        state: "pending",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "settled",
        nextDueAt: null,
      },
      // resolved=true paired with non-resolved resolutionStatus:
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "provider_pending",
        resolved: true,
        providerStatus: "settled",
        nextDueAt: null,
      },
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "refund_or_void",
        state: "refused",
        resolutionStatus: "checkout_release_pending",
        resolved: true,
        providerStatus: "succeeded",
        nextDueAt: null,
      },
      // resolved=true paired with pending/processing/settling providerStatus:
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "pending",
        nextDueAt: null,
      },
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "processing",
        nextDueAt: null,
      },
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "submitted_for_settlement",
        nextDueAt: null,
      },
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "settling",
        nextDueAt: null,
      },
      // resolved=true paired with scheduled nextDueAt:
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "settled",
        nextDueAt: "2026-12-20T16:00:00.000Z",
      },
      // resolved=true paired with checkoutReleased=false:
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "refund_or_void",
        state: "refused",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "succeeded",
        nextDueAt: null,
        checkoutReleased: false,
      },
      // state=confirmed + resolved=true paired with failed providerStatus:
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "failed",
        nextDueAt: null,
      },
      // resolved=false paired with resolutionStatus=resolved:
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "confirm",
        state: "reconciling",
        resolutionStatus: "resolved",
        resolved: false,
        providerStatus: "pending",
        nextDueAt: "2026-12-20T16:00:00.000Z",
      },
      // resolved=false paired with terminal state=refused:
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "mark_failed",
        state: "refused",
        resolutionStatus: "provider_pending",
        resolved: false,
        providerStatus: "pending",
        nextDueAt: "2026-12-20T16:00:00.000Z",
      },
      // checkout_release_pending paired with checkoutReleased=true:
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "refund_or_void",
        state: "reconciling",
        resolutionStatus: "checkout_release_pending",
        resolved: false,
        providerStatus: "succeeded",
        nextDueAt: "2026-12-20T16:00:00.000Z",
        checkoutReleased: true,
      },
    ];

    for (const payload of contradictoryBodies) {
      expect(parseResolveReconciliationResponse(payload, "op-bt-1"), JSON.stringify(payload)).toBeNull();
      vi.stubGlobal("fetch", async () => Response.json(payload, { status: 200 }));
      try {
        const res = await resolveReconciliationOperation(
          "op-bt-1",
          { resolution: "confirm", reason: "Verified" },
          "recon-op-bt-1-confirm-contradictory",
        );
        expect(res.kind, JSON.stringify(payload)).toBe("error");
      } finally {
        vi.unstubAllGlobals();
      }
    }

    // isResolutionFullyResolved also rejects a manually constructed contradictory object as defense-in-depth.
    expect(
      reconciliationResponseContradiction({
        ok: true,
        operationId: "op-bt-1",
        resolution: "refund_or_void",
        state: "reconciling",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "pending",
        nextDueAt: null,
        checkoutReleased: false,
      }),
    ).not.toBeNull();
    expect(
      isResolutionFullyResolved({
        ok: true,
        operationId: "op-bt-1",
        resolution: "refund_or_void",
        state: "reconciling",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "pending",
        nextDueAt: null,
        checkoutReleased: false,
      }),
    ).toBe(false);

    // Coherent responses parse cleanly.
    const validResolved = parseResolveReconciliationResponse(
      {
        ok: true,
        operationId: "op-bt-1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "settled",
        nextDueAt: null,
      },
      "op-bt-1",
    );
    expect(validResolved).not.toBeNull();
    expect(isResolutionFullyResolved(validResolved!)).toBe(true);
  });

  it("enforces the canonical server/CLI/MCP reconciliation contract across all resolution, state, providerStatus, and pending-branch invariants (R2 High #2)", () => {
    const baseResolved = {
      ok: true as const,
      operationId: "op-canon-1",
      resolution: "confirm" as const,
      state: "confirmed" as const,
      resolutionStatus: "resolved" as const,
      resolved: true,
      providerStatus: "settled" as string | null,
      nextDueAt: null as string | null,
    };

    // 1. Unknown/arbitrary resolution values must be rejected in BOTH parser and contradiction checker.
    for (const badResolution of ["override", "force_resolve", "unknown", ""]) {
      const payload = { ...baseResolved, resolution: badResolution };
      expect(parseResolveReconciliationResponse(payload, "op-canon-1"), badResolution).toBeNull();
      expect(reconciliationResponseContradiction(payload), badResolution).not.toBeNull();
    }

    // 2. resolution <-> state consistency when resolved === true.
    const mismatchedResolutionStates: unknown[] = [
      { ...baseResolved, resolution: "confirm", state: "refused" },
      { ...baseResolved, resolution: "bind_candidate", state: "refused" },
      { ...baseResolved, resolution: "refund_or_void", state: "confirmed", providerStatus: "voided" },
      { ...baseResolved, resolution: "mark_failed", state: "confirmed", providerStatus: "declined" },
    ];
    for (const payload of mismatchedResolutionStates) {
      expect(parseResolveReconciliationResponse(payload, "op-canon-1"), JSON.stringify(payload)).toBeNull();
      expect(reconciliationResponseContradiction(payload as Parameters<typeof reconciliationResponseContradiction>[0])).not.toBeNull();
    }

    // 3. resolved === true rejects providerStatus === null.
    const nullProviderStatus = { ...baseResolved, providerStatus: null };
    expect(parseResolveReconciliationResponse(nullProviderStatus, "op-canon-1")).toBeNull();
    expect(reconciliationResponseContradiction(nullProviderStatus)).not.toBeNull();

    // 4. resolved === true rejects every canonical NON_TERMINAL_PROVIDER_STATUSES value (case-insensitively).
    const nonTerminalStatuses = [
      "pending",
      "processing",
      "submitted",
      "submitted_for_settlement",
      "settling",
      "settlement_pending",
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
      "open",
      "requires_action",
      "requires_capture",
      "requires_confirmation",
      "requires_payment_method",
      "reconciling",
      "queued",
      "in_progress",
      "unknown",
      "SUBMITTED_FOR_SETTLEMENT",
      "PendingSettlement",
      "PAYER_ACTION_REQUIRED",
    ];
    for (const status of nonTerminalStatuses) {
      const payload = { ...baseResolved, providerStatus: status };
      expect(parseResolveReconciliationResponse(payload, "op-canon-1"), status).toBeNull();
      expect(reconciliationResponseContradiction(payload), status).not.toBeNull();
    }

    // 5. resolved === true + state === "confirmed" rejects every CONFIRMED_FAILED_PROVIDER_STATUSES value...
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
    ];
    for (const status of confirmedFailedStatuses) {
      const payload = { ...baseResolved, state: "confirmed" as const, providerStatus: status };
      expect(parseResolveReconciliationResponse(payload, "op-canon-1"), status).toBeNull();
      expect(reconciliationResponseContradiction(payload), status).not.toBeNull();
    }
    // ...but ALLOWS "voided" on state === "confirmed" (confirming a void / order_void)!
    const confirmedVoid = parseResolveReconciliationResponse(
      { ...baseResolved, resolution: "confirm", state: "confirmed", providerStatus: "voided" },
      "op-canon-1",
    );
    expect(confirmedVoid).not.toBeNull();
    expect(isResolutionFullyResolved(confirmedVoid!)).toBe(true);

    // Valid resolved refund_or_void and mark_failed responses with state="refused" parse cleanly.
    for (const validRefused of [
      { ...baseResolved, resolution: "refund_or_void", state: "refused", providerStatus: "voided", checkoutReleased: true },
      { ...baseResolved, resolution: "mark_failed", state: "refused", providerStatus: "declined" },
      { ...baseResolved, provider: "paypal" as const, resolution: "bind_candidate", state: "confirmed", providerStatus: "succeeded" },
    ]) {
      const parsed = parseResolveReconciliationResponse(validRefused, "op-canon-1");
      expect(parsed, JSON.stringify(validRefused)).not.toBeNull();
      expect(isResolutionFullyResolved(parsed!), JSON.stringify(validRefused)).toBe(true);
    }

    // 6. resolved === false invariants across all pending resolutionStatus values.
    const invalidUnresolvedPayloads: unknown[] = [
      // Terminal state="confirmed" with resolved=false
      {
        ok: true,
        operationId: "op-canon-1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "ownership_bound_pending",
        resolved: false,
        providerStatus: "pending",
        nextDueAt: "2026-12-20T18:00:00.000Z",
      },
      {
        ok: true,
        operationId: "op-canon-1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "local_settlement_pending",
        resolved: false,
        providerStatus: "paid",
        nextDueAt: "2026-12-20T18:00:00.000Z",
      },
      // ownership_bound_pending / provider_pending require state="reconciling" AND non-null nextDueAt
      {
        ok: true,
        operationId: "op-canon-1",
        resolution: "bind_candidate",
        state: "needs_manual_resolution",
        resolutionStatus: "ownership_bound_pending",
        resolved: false,
        providerStatus: "pending",
        nextDueAt: "2026-12-20T18:00:00.000Z",
      },
      {
        ok: true,
        operationId: "op-canon-1",
        resolution: "confirm",
        state: "reconciling",
        resolutionStatus: "ownership_bound_pending",
        resolved: false,
        providerStatus: "pending",
        nextDueAt: null,
      },
      {
        ok: true,
        operationId: "op-canon-1",
        resolution: "confirm",
        state: "needs_manual_resolution",
        resolutionStatus: "provider_pending",
        resolved: false,
        providerStatus: "processing",
        nextDueAt: "2026-12-20T18:00:00.000Z",
      },
      {
        ok: true,
        operationId: "op-canon-1",
        resolution: "confirm",
        state: "reconciling",
        resolutionStatus: "provider_pending",
        resolved: false,
        providerStatus: "processing",
        nextDueAt: null,
      },
      // checkout_release_pending requires state="reconciling", nextDueAt!==null, AND checkoutReleased===false
      {
        ok: true,
        operationId: "op-canon-1",
        resolution: "refund_or_void",
        state: "needs_manual_resolution",
        resolutionStatus: "checkout_release_pending",
        resolved: false,
        providerStatus: "voided",
        nextDueAt: "2026-12-20T18:00:00.000Z",
        checkoutReleased: false,
      },
      {
        ok: true,
        operationId: "op-canon-1",
        resolution: "refund_or_void",
        state: "reconciling",
        resolutionStatus: "checkout_release_pending",
        resolved: false,
        providerStatus: "voided",
        nextDueAt: null,
        checkoutReleased: false,
      },
      {
        ok: true,
        operationId: "op-canon-1",
        resolution: "refund_or_void",
        state: "reconciling",
        resolutionStatus: "checkout_release_pending",
        resolved: false,
        providerStatus: "voided",
        nextDueAt: "2026-12-20T18:00:00.000Z",
      },
      // provider_failed requires state="needs_manual_resolution" AND nextDueAt===null
      {
        ok: true,
        operationId: "op-canon-1",
        resolution: "confirm",
        state: "reconciling",
        resolutionStatus: "provider_failed",
        resolved: false,
        providerStatus: "failed",
        nextDueAt: null,
      },
      {
        ok: true,
        operationId: "op-canon-1",
        resolution: "confirm",
        state: "needs_manual_resolution",
        resolutionStatus: "provider_failed",
        resolved: false,
        providerStatus: "failed",
        nextDueAt: "2026-12-20T18:00:00.000Z",
      },
      // local_settlement_pending forbids reconciling+null nextDueAt and needs_manual_resolution+non-null nextDueAt
      {
        ok: true,
        operationId: "op-canon-1",
        resolution: "confirm",
        state: "reconciling",
        resolutionStatus: "local_settlement_pending",
        resolved: false,
        providerStatus: "paid",
        nextDueAt: null,
      },
      {
        ok: true,
        operationId: "op-canon-1",
        resolution: "confirm",
        state: "needs_manual_resolution",
        resolutionStatus: "local_settlement_pending",
        resolved: false,
        providerStatus: "paid",
        nextDueAt: "2026-12-20T18:00:00.000Z",
      },
    ];
    for (const payload of invalidUnresolvedPayloads) {
      expect(parseResolveReconciliationResponse(payload, "op-canon-1"), JSON.stringify(payload)).toBeNull();
    }

    // Valid unresolved responses across all 5 non-resolved resolutionStatus values parse cleanly.
    const validUnresolvedPayloads = [
      {
        ok: true,
        operationId: "op-canon-1",
        provider: "paypal",
        resolution: "bind_candidate",
        state: "reconciling",
        resolutionStatus: "ownership_bound_pending",
        resolved: false,
        providerStatus: "pending",
        nextDueAt: "2026-12-20T18:00:00.000Z",
      },
      {
        ok: true,
        operationId: "op-canon-1",
        resolution: "confirm",
        state: "reconciling",
        resolutionStatus: "provider_pending",
        resolved: false,
        providerStatus: "submitted_for_settlement",
        nextDueAt: "2026-12-20T18:00:00.000Z",
      },
      {
        ok: true,
        operationId: "op-canon-1",
        resolution: "refund_or_void",
        state: "reconciling",
        resolutionStatus: "checkout_release_pending",
        resolved: false,
        providerStatus: "voided",
        nextDueAt: "2026-12-20T18:00:00.000Z",
        checkoutReleased: false,
      },
      {
        ok: true,
        operationId: "op-canon-1",
        provider: "braintree",
        resolution: "bind_candidate",
        state: "needs_manual_resolution",
        resolutionStatus: "provider_failed",
        resolved: false,
        providerStatus: "failed",
        nextDueAt: null,
      },
      {
        ok: true,
        operationId: "op-canon-1",
        resolution: "confirm",
        state: "reconciling",
        resolutionStatus: "local_settlement_pending",
        resolved: false,
        providerStatus: "paid",
        nextDueAt: "2026-12-20T18:00:00.000Z",
      },
      {
        ok: true,
        operationId: "op-canon-1",
        resolution: "confirm",
        state: "needs_manual_resolution",
        resolutionStatus: "local_settlement_pending",
        resolved: false,
        providerStatus: "paid",
        nextDueAt: null,
      },
    ];
    for (const payload of validUnresolvedPayloads) {
      const parsed = parseResolveReconciliationResponse(payload, "op-canon-1");
      expect(parsed, JSON.stringify(payload)).not.toBeNull();
      expect(isResolutionFullyResolved(parsed!), JSON.stringify(payload)).toBe(false);
    }

    // normalizeReconciliationCounts and reconcileRefreshedQueue preserve pending settlement items and lift under-reported counts.
    const pendingItem: ReconciliationItem = {
      ...BRAINTREE_AMBIGUOUS,
      state: "reconciling",
      resolutionStatus: "provider_pending",
      providerStatus: "submitted_for_settlement",
      nextDueAt: "2026-12-20T17:00:00.000Z",
    };
    expect(
      normalizeReconciliationCounts([pendingItem], { total: 0, reconciling: 0, needsManualResolution: 0, unknown: 0 }),
    ).toEqual({
      total: 1,
      reconciling: 1,
      needsManualResolution: 0,
      unknown: 0,
    });
    const reconciled = reconcileRefreshedQueue(
      {
        items: [],
        counts: { total: 0, reconciling: 0, needsManualResolution: 0, unknown: 0 },
        nextCursor: null,
      },
      {
        operationId: pendingItem.operationId,
        resolution: {
          ok: true,
          operationId: pendingItem.operationId,
          resolution: "confirm",
          state: "reconciling",
          resolutionStatus: "provider_pending",
          resolved: false,
          providerStatus: "submitted_for_settlement",
          nextDueAt: "2026-12-20T17:00:00.000Z",
        },
        fallbackItem: pendingItem,
      },
    );
    expect(reconciled.items.map((i) => i.operationId)).toEqual([pendingItem.operationId]);
    expect(reconciled.counts).toEqual({ total: 1, reconciling: 1, needsManualResolution: 0, unknown: 0 });

    // Copilot M4: when Braintree escalates a reconciling row to needs_manual_resolution,
    // refresh MUST NOT restore stale provider_pending / nextDueAt metadata from an earlier receipt.
    const escalatedItem: ReconciliationItem = {
      ...BRAINTREE_AMBIGUOUS,
      state: "needs_manual_resolution",
      reason: "Braintree settlement declined",
    };
    const refreshedEscalated = reconcileRefreshedQueue(
      {
        items: [escalatedItem],
        counts: { total: 1, reconciling: 0, needsManualResolution: 1, unknown: 0 },
        nextCursor: null,
      },
      null,
      [
        {
          ok: true,
          operationId: escalatedItem.operationId,
          resolution: "confirm",
          state: "reconciling",
          resolutionStatus: "provider_pending",
          resolved: false,
          providerStatus: "submitted_for_settlement",
          nextDueAt: "2026-12-20T17:00:00.000Z",
        },
      ],
    );
    expect(refreshedEscalated.items[0]?.state).toBe("needs_manual_resolution");
    expect(refreshedEscalated.items[0]?.resolutionStatus).toBeUndefined();
    expect(refreshedEscalated.items[0]?.providerStatus).toBeUndefined();
    expect(refreshedEscalated.items[0]?.nextDueAt).toBeUndefined();
  });

  it("allows owner and staff reconciliation proxy routes and blocks agent keys", () => {
    expect(proxyPathProblem(["payments", "reconciliation"], "GET", "owner")).toBeNull();
    expect(proxyPathProblem(["payments", "reconciliation", "op-bt-1", "resolve"], "POST", "owner")).toBeNull();
    expect(proxyPathProblem(["payments", "reconciliation", "op-bt-1", "resolve"], "POST", "staff")).toBeNull();
    expect(proxyPathProblem(["payments", "reconciliation"], "GET", "agent")).toMatchObject({ status: 403 });
    expect(proxyPathProblem(["payments", "reconciliation", "op-bt-1", "resolve"], "POST", "agent")).toMatchObject({ status: 403 });
  });

  it("P1-10: enforces canonical positive allowlists and operation-family narrowing for resolved reconciliation responses", () => {
    const baseResolved = {
      ok: true as const,
      operationId: "op-allow-1",
      resolution: "confirm" as const,
      state: "confirmed" as const,
      resolutionStatus: "resolved" as const,
      resolved: true,
      providerStatus: "settled" as string,
      nextDueAt: null,
    };

    // Exact canonical allowlist sets:
    expect([...RESOLVED_CONFIRM_STATUSES].sort()).toEqual([
      "authorized", "captured", "completed", "paid", "refunded", "settled", "succeeded", "voided",
    ]);
    expect([...RESOLVED_BIND_CANDIDATE_STATUSES].sort()).toEqual([
      "completed", "refunded", "settled", "succeeded",
    ]);
    expect([...RESOLVED_REFUND_OR_VOID_STATUSES].sort()).toEqual([
      "completed", "refunded", "settled", "succeeded", "voided",
    ]);
    expect([...RESOLVED_MARK_FAILED_STATUSES].sort()).toEqual([
      "absent", "authorization_expired", "authorized", "canceled", "cancelled", "declined", "denied",
      "expired", "failed", "gateway_rejected", "not_found", "paid", "payment_failed", "processor_declined",
      "refused", "rejected", "settlement_declined", "voided",
    ]);

    // Every rejected probe for resolved confirm (no negative blocklist leaks):
    for (const badStatus of [
      "cancelled",
      "canceled",
      "authorization_expired",
      "payment_failed",
      "requires_review",
      "pending",
      "submitted_for_settlement",
      "failed",
      "on_hold",
      "disputed",
      "partially_settled",
      "unknown_provider_status",
      "CANCELLED",
      "REQUIRES_REVIEW",
    ]) {
      const payload = { ...baseResolved, providerStatus: badStatus };
      expect(parseResolveReconciliationResponse(payload, "op-allow-1"), badStatus).toBeNull();
      expect(reconciliationResponseContradiction(payload), badStatus).not.toBeNull();
    }

    // Operation-family narrowing: capture / order_capture
    for (const op of ["capture", "order_capture"]) {
      for (const okStatus of ["paid", "settled", "captured", "completed", "succeeded"]) {
        expect(parseResolveReconciliationResponse({ ...baseResolved, operation: op, providerStatus: okStatus }, "op-allow-1"), `${op}:confirm:${okStatus}`).not.toBeNull();
        expect(parseResolveReconciliationResponse({ ...baseResolved, resolution: "mark_failed", state: "refused", providerStatus: okStatus }, "op-allow-1", op), `${op}:mark_failed:${okStatus}`).toBeNull();
      }
      for (const badConfirm of ["authorized", "voided", "refunded", "failed", "requires_review"]) {
        expect(parseResolveReconciliationResponse({ ...baseResolved, operation: op, providerStatus: badConfirm }, "op-allow-1"), `${op}:confirm:${badConfirm}`).toBeNull();
      }
      expect(parseResolveReconciliationResponse({ ...baseResolved, resolution: "mark_failed", state: "refused", providerStatus: "authorized" }, "op-allow-1", op)).not.toBeNull();
      expect(parseResolveReconciliationResponse({ ...baseResolved, resolution: "refund_or_void", state: "refused", providerStatus: "voided" }, "op-allow-1", op)).toBeNull();
      expect(parseResolveReconciliationResponse({ ...baseResolved, resolution: "bind_candidate", state: "confirmed", providerStatus: "succeeded" }, "op-allow-1", op)).toBeNull();
    }

    // Operation-family narrowing: void / order_void
    for (const op of ["void", "order_void"]) {
      expect(parseResolveReconciliationResponse({ ...baseResolved, operation: op, providerStatus: "voided" }, "op-allow-1")).not.toBeNull();
      for (const badConfirm of ["paid", "authorized", "succeeded", "completed", "settled", "captured", "refunded"]) {
        expect(parseResolveReconciliationResponse({ ...baseResolved, operation: op, providerStatus: badConfirm }, "op-allow-1"), `${op}:confirm:${badConfirm}`).toBeNull();
      }
      for (const badMarkFailed of ["voided", "canceled", "cancelled"]) {
        expect(parseResolveReconciliationResponse({ ...baseResolved, resolution: "mark_failed", state: "refused", providerStatus: badMarkFailed }, "op-allow-1", op), `${op}:mark_failed:${badMarkFailed}`).toBeNull();
      }
      for (const okMarkFailed of ["authorized", "paid", "failed", "declined", "not_found"]) {
        expect(parseResolveReconciliationResponse({ ...baseResolved, resolution: "mark_failed", state: "refused", providerStatus: okMarkFailed }, "op-allow-1", op), `${op}:mark_failed:${okMarkFailed}`).not.toBeNull();
      }
    }

    // Operation-family narrowing: refund / refund_poll / credit / external_refund
    for (const op of ["refund", "external_refund"] as const) {
      const resolutions = op === "external_refund" ? (["confirm"] as const) : (["confirm", "bind_candidate"] as const);
      for (const res of resolutions) {
        for (const okStatus of ["succeeded", "completed", "refunded", "settled"]) {
          expect(
            parseResolveReconciliationResponse({ ...baseResolved, provider: "paypal", operation: op, resolution: res, providerStatus: okStatus }, "op-allow-1"),
            `${op}:${res}:${okStatus}`,
          ).not.toBeNull();
        }
        for (const badStatus of ["paid", "authorized", "voided", "captured", "failed", "requires_review"]) {
          expect(
            parseResolveReconciliationResponse({ ...baseResolved, provider: "paypal", operation: op, resolution: res, providerStatus: badStatus }, "op-allow-1"),
            `${op}:${res}:${badStatus}`,
          ).toBeNull();
        }
      }
      if (op === "external_refund") {
        expect(parseResolveReconciliationResponse({ ...baseResolved, provider: "paypal", operation: op, resolution: "bind_candidate", providerStatus: "refunded" }, "op-allow-1"), "external_refund forbids bind_candidate").toBeNull();
      }
      for (const badMarkFailed of ["paid", "authorized", "succeeded", "completed", "refunded", "settled"]) {
        expect(parseResolveReconciliationResponse({ ...baseResolved, provider: "paypal", resolution: "mark_failed", state: "refused", providerStatus: badMarkFailed }, "op-allow-1", op), `${op}:mark_failed:${badMarkFailed}`).toBeNull();
      }
      expect(parseResolveReconciliationResponse({ ...baseResolved, provider: "paypal", resolution: "mark_failed", state: "refused", providerStatus: "absent" }, "op-allow-1", op)).not.toBeNull();
      expect(parseResolveReconciliationResponse({ ...baseResolved, provider: "paypal", resolution: "refund_or_void", state: "refused", providerStatus: "refunded" }, "op-allow-1", op)).toBeNull();
    }

    // Medium #9 & #10: refund_poll and credit allow mark_failed ONLY (reject confirm and bind_candidate).
    for (const op of ["refund_poll", "credit"] as const) {
      expect(parseResolveReconciliationResponse({ ...baseResolved, provider: "paypal", operation: op, resolution: "confirm", providerStatus: "refunded" }, "op-allow-1"), `${op} forbids confirm`).toBeNull();
      expect(parseResolveReconciliationResponse({ ...baseResolved, provider: "paypal", operation: op, resolution: "bind_candidate", providerStatus: "refunded" }, "op-allow-1"), `${op} forbids bind_candidate`).toBeNull();
      expect(parseResolveReconciliationResponse({ ...baseResolved, provider: "paypal", operation: op, resolution: "mark_failed", state: "refused", providerStatus: "failed" }, "op-allow-1"), `${op} allows mark_failed`).not.toBeNull();
      for (const badMarkFailed of ["paid", "authorized", "succeeded", "completed", "refunded", "settled"]) {
        expect(parseResolveReconciliationResponse({ ...baseResolved, provider: "paypal", resolution: "mark_failed", state: "refused", providerStatus: badMarkFailed }, "op-allow-1", op), `${op}:mark_failed:${badMarkFailed}`).toBeNull();
      }
    }

    // Operation-family narrowing: confirm / payment / authorize / chargeMit
    for (const op of ["confirm", "payment", "authorize", "chargeMit"] as const) {
      for (const okStatus of ["paid", "settled", "captured", "completed", "succeeded"]) {
        expect(parseResolveReconciliationResponse({ ...baseResolved, operation: op, providerStatus: okStatus }, "op-allow-1"), `${op}:confirm:${okStatus}`).not.toBeNull();
      }
      const authorizedParsed = parseResolveReconciliationResponse({ ...baseResolved, operation: op, providerStatus: "authorized" }, "op-allow-1");
      if (op === "chargeMit") {
        expect(authorizedParsed, "chargeMit forbids authorized").toBeNull();
      } else {
        expect(authorizedParsed, `${op} allows authorized`).not.toBeNull();
      }
      expect(parseResolveReconciliationResponse({ ...baseResolved, operation: op, providerStatus: "voided" }, "op-allow-1")).toBeNull();
      for (const okRev of ["refunded", "voided", "succeeded", "completed", "settled"]) {
        const revParsed = parseResolveReconciliationResponse({ ...baseResolved, operation: op, resolution: "refund_or_void", state: "refused", providerStatus: okRev }, "op-allow-1");
        if (op === "confirm") {
          expect(revParsed, `${op}:rev:${okRev}`).not.toBeNull();
        } else {
          expect(revParsed, `${op} forbids refund_or_void`).toBeNull();
        }
      }
      expect(parseResolveReconciliationResponse({ ...baseResolved, operation: op, resolution: "refund_or_void", state: "refused", providerStatus: "paid" }, "op-allow-1")).toBeNull();
      for (const badMarkFailed of ["paid", "authorized", "succeeded", "completed", "settled", "captured", "refunded"]) {
        expect(parseResolveReconciliationResponse({ ...baseResolved, resolution: "mark_failed", state: "refused", providerStatus: badMarkFailed }, "op-allow-1", op), `${op}:mark_failed:${badMarkFailed}`).toBeNull();
      }
      for (const okMarkFailed of ["failed", "declined", "voided", "expired", "authorization_expired", "payment_failed", "not_found"]) {
        expect(parseResolveReconciliationResponse({ ...baseResolved, resolution: "mark_failed", state: "refused", providerStatus: okMarkFailed }, "op-allow-1", op), `${op}:mark_failed:${okMarkFailed}`).not.toBeNull();
      }
    }

    // Medium #9, #10 & Low #11: provider validation, missing provider on bind_candidate, (provider, operation) enforcement for resolved=true/false, and exact case.
    for (const badPayload of [
      // Unknown provider rejected for both resolved=true and resolved=false
      { ...baseResolved, provider: "mystery" },
      { ...baseResolved, provider: "unknown" },
      { ok: true, operationId: "op-allow-1", provider: "mystery", resolution: "confirm", state: "reconciling", resolutionStatus: "provider_pending", resolved: false, providerStatus: "pending", nextDueAt: "2026-12-20T18:00:00.000Z" },
      // bind_candidate requires paypal/braintree even when provider is omitted
      { ...baseResolved, resolution: "bind_candidate", providerStatus: "refunded" },
      { ...baseResolved, provider: "stripe", resolution: "bind_candidate", providerStatus: "refunded" },
      { ok: true, operationId: "op-allow-1", resolution: "bind_candidate", state: "reconciling", resolutionStatus: "ownership_bound_pending", resolved: false, providerStatus: "pending", nextDueAt: "2026-12-20T18:00:00.000Z" },
      // (provider, operation) enforcement for both resolved=true and resolved=false
      { ...baseResolved, provider: "stripe", operation: "refund", resolution: "confirm", providerStatus: "refunded" },
      { ...baseResolved, provider: "adyen", operation: "refund", resolution: "confirm", providerStatus: "refunded" },
      { ok: true, operationId: "op-allow-1", provider: "stripe", operation: "refund", resolution: "confirm", state: "reconciling", resolutionStatus: "provider_pending", resolved: false, providerStatus: "pending", nextDueAt: "2026-12-20T18:00:00.000Z" },
      { ...baseResolved, provider: "stripe", operation: "external_refund", resolution: "confirm", providerStatus: "refunded" },
      { ...baseResolved, provider: "stripe", operation: "external_refund", resolution: "mark_failed", state: "refused", providerStatus: "failed" },
      { ok: true, operationId: "op-allow-1", provider: "stripe", operation: "external_refund", resolution: "mark_failed", state: "needs_manual_resolution", resolutionStatus: "provider_failed", resolved: false, providerStatus: "failed", nextDueAt: null },
      // Exact-case enforcement
      { ...baseResolved, resolution: "CONFIRM" },
      { ...baseResolved, state: "CONFIRMED" },
      { ...baseResolved, resolutionStatus: "RESOLVED" },
    ]) {
      expect(parseResolveReconciliationResponse(badPayload, "op-allow-1"), JSON.stringify(badPayload)).toBeNull();
      expect(
        reconciliationResponseContradiction(badPayload as unknown as ResolveReconciliationResponse),
        JSON.stringify(badPayload),
      ).not.toBeNull();
    }

    // Mismatched response.operation vs expectedOperation is rejected:
    expect(
      parseResolveReconciliationResponse(
        { ...baseResolved, operation: "void", providerStatus: "voided" },
        "op-allow-1",
        "capture",
      ),
    ).toBeNull();
  });

  it("P2: derives exact operation-and-provider-specific resolution options, fixes bind_candidate copy, and blocks invalid payloads", () => {
    const makeItem = (provider: ReconciliationItem["provider"], kind: string, overrides: Partial<ReconciliationItem> = {}): ReconciliationItem => ({
      ...STRIPE_PENDING,
      operationId: `op-${provider}-${kind}`,
      provider,
      kind,
      ...overrides,
    });

    // Stripe capture / order_capture
    expect(allowedResolutionsFor(makeItem("stripe", "capture"))).toEqual(["confirm", "mark_failed"]);
    expect(allowedResolutionsFor(makeItem("stripe", "order_capture"))).toEqual(["confirm", "mark_failed"]);
    // Stripe checkout confirm vs payment
    expect(allowedResolutionsFor(makeItem("stripe", "confirm"))).toEqual(["confirm", "refund_or_void", "mark_failed"]);
    expect(allowedResolutionsFor(makeItem("stripe", "payment"))).toEqual(["confirm", "mark_failed"]);
    // Non-PayPal/Braintree refund family -> mark_failed only (no bind_candidate or generic confirm), external_refund -> []
    for (const kind of ["refund", "refund_poll", "credit"]) {
      expect(allowedResolutionsFor(makeItem("stripe", kind)), `stripe:${kind}`).toEqual(["mark_failed"]);
      expect(allowedResolutionsFor(makeItem("adyen", kind)), `adyen:${kind}`).toEqual(["mark_failed"]);
    }
    expect(allowedResolutionsFor(makeItem("stripe", "external_refund")), "stripe:external_refund").toEqual([]);
    expect(allowedResolutionsFor(makeItem("adyen", "external_refund")), "adyen:external_refund").toEqual([]);
    // PayPal refund allows confirm, bind_candidate, mark_failed; ordinary Braintree refund hides unsupported confirm (P2-4);
    // Braintree late-credit exception allows confirm, bind_candidate, mark_failed; external_refund allows confirm/mark_failed; refund_poll/credit allow mark_failed only.
    expect(allowedResolutionsFor(makeItem("paypal", "refund")), "paypal:refund").toEqual([
      "confirm",
      "bind_candidate",
      "mark_failed",
    ]);
    expect(allowedResolutionsFor(makeItem("braintree", "refund")), "braintree:refund (ordinary)").toEqual([
      "bind_candidate",
      "mark_failed",
    ]);
    expect(
      allowedResolutionsFor(makeItem("braintree", "refund", { lastErrorCode: "braintree_ambiguous_refund" })),
      "braintree:refund (non-late-credit error code)",
    ).toEqual(["bind_candidate", "mark_failed"]);
    expect(
      allowedResolutionsFor(makeItem("braintree", "refund", { lastErrorCode: LATE_CREDIT_AFTER_FAILED_REFUND_ERROR })),
      "braintree:refund (late credit exception)",
    ).toEqual(["confirm", "bind_candidate", "mark_failed"]);
    expect(
      allowedResolutionsFor(makeItem("stripe", "refund", { lastErrorCode: LATE_CREDIT_AFTER_FAILED_REFUND_ERROR })),
      "stripe:refund (stays mark_failed only)",
    ).toEqual(["mark_failed"]);
    // Server-provided allowedResolutions takes precedence after filtering to known valid resolutions.
    expect(
      allowedResolutionsFor(
        makeItem("braintree", "refund", {
          allowedResolutions: ["bind_candidate", "bogus_action" as never, "mark_failed", "bind_candidate"],
        }),
      ),
      "server-provided allowedResolutions filtered and deduplicated",
    ).toEqual(["bind_candidate", "mark_failed"]);
    expect(
      allowedResolutionsFor(makeItem("paypal", "confirm", { allowedResolutions: [] })),
      "server-provided empty allowedResolutions respected",
    ).toEqual([]);
    expect(
      normalizeReconciliationItem({
        ...makeItem("braintree", "refund"),
        allowedResolutions: ["confirm", "unknown_op" as never, "confirm"],
        lastErrorCode: "  late_credit_after_failed_refund  ",
      }),
    ).toMatchObject({
      allowedResolutions: ["confirm"],
      lastErrorCode: LATE_CREDIT_AFTER_FAILED_REFUND_ERROR,
    });
    for (const provider of ["paypal", "braintree"] as const) {
      expect(allowedResolutionsFor(makeItem(provider, "external_refund")), `${provider}:external_refund`).toEqual([
        "confirm",
        "mark_failed",
      ]);
      for (const kind of ["refund_poll", "credit"]) {
        expect(allowedResolutionsFor(makeItem(provider, kind)), `${provider}:${kind}`).toEqual(["mark_failed"]);
      }
    }
    // Manual void / order_void / authorize / chargeMit
    for (const kind of ["void", "order_void", "authorize", "chargeMit"]) {
      expect(allowedResolutionsFor(makeItem("stripe", kind)), kind).toEqual(["confirm", "mark_failed"]);
      expect(allowedResolutionsFor(makeItem("paypal", kind)), kind).toEqual(["confirm", "mark_failed"]);
    }
    // Non-reconcilable operations and unknown providers fail closed
    expect(allowedResolutionsFor(makeItem("paypal", "createSession"))).toEqual([]);
    expect(allowedResolutionsFor({ provider: "mystery" as ReconciliationItem["provider"], kind: "confirm" })).toEqual([]);

    // bind_candidate copy must accurately describe PayPal and Braintree refunds and NEVER claim Stripe.
    const bindOpt = RESOLUTION_OPTIONS.find((opt) => opt.value === "bind_candidate");
    expect(bindOpt).toBeDefined();
    expect(bindOpt!.description).toContain("PayPal");
    expect(bindOpt!.description).toContain("Braintree");
    expect(bindOpt!.description.toLowerCase()).toContain("refund");
    expect(bindOpt!.description.toLowerCase()).not.toContain("stripe");
    expect(bindOpt!.label.toLowerCase()).not.toContain("stripe");

    // defaultResolutionFor never selects an option unsupported by (provider, kind, lastErrorCode) even without candidates.
    expect(
      defaultResolutionFor(makeItem("braintree", "refund", { candidates: [] })),
      "ordinary Braintree refund without candidates defaults to bind_candidate, never confirm",
    ).toBe("bind_candidate");
    expect(
      defaultResolutionFor(
        makeItem("braintree", "refund", { candidates: [], lastErrorCode: LATE_CREDIT_AFTER_FAILED_REFUND_ERROR }),
      ),
      "late-credit Braintree refund without candidates allows confirm",
    ).toBe("confirm");
    expect(
      defaultResolutionFor(
        makeItem("stripe", "refund", {
          candidates: [{ id: "re_1", status: "succeeded", amountMinor: "1000", currency: "USD", createdAt: null }],
        }),
      ),
    ).toBe("mark_failed");
    expect(
      defaultResolutionFor(makeItem("stripe", "capture", { reason: "shipping_address_mismatch" })),
    ).toBe("confirm");
    expect(resolutionOptionsFor(makeItem("stripe", "refund")).map((o) => o.value)).toEqual(["mark_failed"]);

    // buildResolutionPayload rejects disallowed resolutions (including confirm on ordinary Braintree refund).
    expect(
      buildResolutionPayload(makeItem("braintree", "refund"), {
        resolution: "confirm",
        reason: "Trying generic confirm on ordinary Braintree refund",
      }),
    ).toMatchObject({ ok: false });
    expect(
      buildResolutionPayload(makeItem("braintree", "refund", { lastErrorCode: LATE_CREDIT_AFTER_FAILED_REFUND_ERROR }), {
        resolution: "confirm",
        reason: "Confirming verified Braintree late credit",
      }),
    ).toMatchObject({ ok: true });
    expect(
      buildResolutionPayload(makeItem("stripe", "refund"), {
        resolution: "bind_candidate",
        providerReferenceId: "re_123",
        reason: "Trying bind on Stripe",
      }),
    ).toMatchObject({ ok: false });
    expect(
      buildResolutionPayload(makeItem("stripe", "capture"), {
        resolution: "refund_or_void",
        reason: "Trying refund_or_void on capture",
      }),
    ).toMatchObject({ ok: false });
  });

  it("P1-16: rejects HTTP 200 envelope errors (top-level and nested userErrors, error, errors, success=false, applied=false) and mismatched resolution/operationId in validator and HTTP client", async () => {
    const validBase = {
      ok: true,
      operationId: "op-admin-1",
      operation: "confirm",
      provider: "stripe",
      resolution: "confirm",
      state: "confirmed",
      resolutionStatus: "resolved",
      resolved: true,
      providerStatus: "paid",
      nextDueAt: null,
    };

    for (const [label, extra] of [
      ["non-empty userErrors", { userErrors: [{ field: null, message: "Operation locked", code: "CONFLICT" }] }],
      ["non-empty error", { error: "downstream write failed" }],
      ["non-empty errors", { errors: [{ message: "ledger failed" }] }],
      ["success=false", { success: false }],
      ["applied=false", { applied: false }],
      ["nested data.userErrors", { data: { userErrors: [{ field: null, message: "Nested lock", code: "CONFLICT" }] } }],
      ["nested result.error", { result: { error: "nested capture failure" } }],
      ["nested payload.error", { payload: { error: "payload capture failure" } }],
      ["nested response.userErrors", { response: { userErrors: [{ field: null, message: "response conflict", code: "CONFLICT" }] } }],
      ["nested data.ok=false", { data: { ok: false } }],
      ["nested result.success=false", { result: { success: false } }],
    ] as const) {
      const payload = { ...validBase, ...extra };
      expect(parseResolveReconciliationResponse(payload, "op-admin-1", "confirm", "confirm"), label).toBeNull();
      expect(reconciliationResponseContradiction(payload as unknown as ResolveReconciliationResponse), label).not.toBeNull();
      vi.stubGlobal("fetch", async () => Response.json(payload, { status: 200 }));
      try {
        const res = await resolveReconciliationOperation(
          "op-admin-1",
          { resolution: "confirm", reason: "Verify" },
          "recon-env-err",
          "confirm",
        );
        expect(res.kind, `${label} (HTTP client)`).toBe("error");
      } finally {
        vi.unstubAllGlobals();
      }
    }

    // Mismatched operationId and resolution rejected in validator and HTTP client.
    expect(parseResolveReconciliationResponse(validBase, "op-other", "confirm", "confirm")).toBeNull();
    expect(parseResolveReconciliationResponse(validBase, "op-admin-1", "confirm", "mark_failed")).toBeNull();
    const mismatchCases: readonly [string, string, "confirm" | "mark_failed"][] = [
      ["mismatched operationId", "op-other", "confirm"],
      ["mismatched resolution", "op-admin-1", "mark_failed"],
    ];
    for (const [label, reqOpId, reqRes] of mismatchCases) {
      vi.stubGlobal("fetch", async () => Response.json(validBase, { status: 200 }));
      try {
        const res = await resolveReconciliationOperation(
          reqOpId,
          { resolution: reqRes, reason: "Verify" },
          `recon-mm-${reqOpId}-${reqRes}`,
          "confirm",
        );
        expect(res.kind, label).toBe("error");
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });

  it("matches 100% of shared src/payments/reconciliation-contract.fixtures.json across validator and HTTP client (P1-16 & P2-4)", async () => {
    const fixturePath = fileURLToPath(
      new URL("../../../../../../../../src/payments/reconciliation-contract.fixtures.json", import.meta.url),
    );
    expect(existsSync(fixturePath), `shared fixtures missing at ${fixturePath}`).toBe(true);

    const fixtures = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      allowedResolutionsCases: {
        id: string;
        description: string;
        provider: string;
        operation: string;
        lastErrorCode?: string | null;
        expected: string[];
      }[];
      resolveResponseCases: {
        id: string;
        description: string;
        expectValid: boolean;
        envelopeError?: boolean;
        request?: { operationId?: string; resolution?: string };
        payload: Record<string, unknown> & { operationId: string; resolution?: string; resolved: boolean };
      }[];
    };

    expect(fixtures.allowedResolutionsCases.length).toBeGreaterThanOrEqual(25);
    const seenAllowed = new Set<string>();
    for (const tc of fixtures.allowedResolutionsCases) {
      expect(seenAllowed.has(tc.id), `duplicate allowedResolutionsCases id: ${tc.id}`).toBe(false);
      seenAllowed.add(tc.id);
      expect(
        allowedResolutionsFor({
          provider: tc.provider as ReconciliationItem["provider"],
          kind: tc.operation,
          ...(tc.lastErrorCode !== undefined ? { lastErrorCode: tc.lastErrorCode } : {}),
        }),
        `${tc.id}: ${tc.description}`,
      ).toEqual(tc.expected);
    }

    expect(fixtures.resolveResponseCases.length).toBeGreaterThanOrEqual(75);
    const knownResolutions = new Set(["confirm", "bind_candidate", "refund_or_void", "mark_failed"]);
    const seenResolve = new Set<string>();
    for (const tc of fixtures.resolveResponseCases) {
      expect(seenResolve.has(tc.id), `duplicate resolveResponseCases id: ${tc.id}`).toBe(false);
      seenResolve.add(tc.id);
      const reqOperationId = tc.request?.operationId ?? (typeof tc.payload.operationId === "string" ? tc.payload.operationId : "op_1");
      const reqResolution = (
        tc.request?.resolution ??
        (typeof tc.payload.resolution === "string" && knownResolutions.has(tc.payload.resolution)
          ? tc.payload.resolution
          : "confirm")
      ) as ReconciliationItem["provider"] extends string ? "confirm" | "bind_candidate" | "refund_or_void" | "mark_failed" : never;

      const parsed = parseResolveReconciliationResponse(
        tc.payload,
        reqOperationId,
        undefined,
        tc.request?.resolution,
      );
      const contradiction = reconciliationResponseContradiction(
        tc.payload as unknown as ResolveReconciliationResponse,
        undefined,
        tc.request?.resolution,
        reqOperationId,
      );

      vi.stubGlobal("fetch", async () => Response.json(tc.payload, { status: 200 }));
      let httpResult: Awaited<ReturnType<typeof resolveReconciliationOperation>>;
      try {
        httpResult = await resolveReconciliationOperation(
          reqOperationId,
          {
            resolution: reqResolution,
            ...(reqResolution === "bind_candidate" ? { providerReferenceId: "ref_1" } : {}),
            reason: "shared fixture verification",
          },
          `fixture-${tc.id}`,
        );
      } finally {
        vi.unstubAllGlobals();
      }

      if (tc.expectValid) {
        expect(parsed, `${tc.id}: ${tc.description}`).not.toBeNull();
        expect(contradiction, `${tc.id}: ${tc.description}`).toBeNull();
        expect(isResolutionFullyResolved(parsed!), `${tc.id}: ${tc.description}`).toBe(tc.payload.resolved === true);
        expect(httpResult.kind, `${tc.id} (HTTP): ${tc.description}`).toBe("ok");
        if (httpResult.kind === "ok") {
          expect(isResolutionFullyResolved(httpResult.data), `${tc.id} (HTTP): ${tc.description}`).toBe(tc.payload.resolved === true);
        }
      } else {
        expect(parsed, `${tc.id} (${tc.description}) must be rejected`).toBeNull();
        expect(contradiction, `${tc.id} (${tc.description}) must report contradiction`).not.toBeNull();
        expect(httpResult.kind, `${tc.id} (HTTP: ${tc.description}) must be rejected`).toBe("error");
        if (!tc.request) {
          expect(
            isResolutionFullyResolved(tc.payload as unknown as ResolveReconciliationResponse),
            `${tc.id} (${tc.description}) must never be considered resolved`,
          ).toBe(false);
        }
      }
    }
  });

  it("matches Server contract on 2,500+ adversarial reconciliation mutations with 0 discrepancies (P1-16)", async () => {
    const fixturePath = fileURLToPath(
      new URL("../../../../../../../../src/payments/reconciliation-contract.fixtures.json", import.meta.url),
    );
    const serverContractUrl = new URL(
      "../../../../../../../../src/payments/reconciliation-contract.ts",
      import.meta.url,
    ).href;
    const { validateReconciliationResolveResponse } = (await import(/* @vite-ignore */ serverContractUrl)) as {
      validateReconciliationResolveResponse: (
        raw: unknown,
        expected?: { operationId?: string | null; resolution?: string | null },
      ) => { ok: boolean };
    };

    const fixtures = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      resolveResponseCases: { id: string; expectValid: boolean; payload: Record<string, unknown> }[];
    };
    const validBases = fixtures.resolveResponseCases.filter((tc) => tc.expectValid);
    expect(validBases.length).toBeGreaterThanOrEqual(28);

    const flipCase = (s: string): string => (s === s.toUpperCase() ? s.toLowerCase() : s.toUpperCase());
    const titleCase = (s: string): string => (s.length > 0 ? s[0]!.toUpperCase() + s.slice(1).toLowerCase() : s);
    const knownResolutions = new Set(["confirm", "refund_or_void", "bind_candidate", "mark_failed"]);
    const stringEnumFields = ["operation", "provider", "resolution", "state", "resolutionStatus", "providerStatus", "nextDueAt", "operationId"] as const;
    const requiredFields = ["ok", "operationId", "resolution", "state", "resolutionStatus", "resolved", "providerStatus", "nextDueAt"] as const;
    const invalidDates: unknown[] = ["not-a-date", "2027-99-99", "2027-02-30T00:00:00Z", " 2027-01-02T00:00:00Z ", "2027-01-02", 12345, ""];
    const flagMutations: [string, Record<string, unknown>][] = [
      ["unknown=true", { unknown: true }],
      ["uncertain=true", { uncertain: true }],
      ["failed=true", { failed: true }],
      ["refused=true", { refused: true }],
      ["declined=true", { declined: true }],
      ["rejected=true", { rejected: true }],
      ["error=true", { error: true }],
      ["pending=true", { pending: true }],
      ["approvalId", { approvalId: "appr_1" }],
      ["approvalRequired=true", { approvalRequired: true }],
      ["requiresApproval=true", { requiresApproval: true }],
      ["ok=false", { ok: false }],
      ["success=false", { success: false }],
      ["applied=false", { applied: false }],
      ["error=str", { error: "downstream failure" }],
      ["errors=arr", { errors: [{ message: "err" }] }],
      ["userErrors=arr", { userErrors: [{ message: "uerr" }] }],
      ["errorMessage=str", { errorMessage: "emsg" }],
      ["failureReason=str", { failureReason: "declined" }],
    ];
    const statusOutcomeValues = ["failed", "declined", "pending", "unknown", "error", "processing", "requires_action", "needs_approval"] as const;

    let totalMutations = 0;
    const discrepancies: string[] = [];
    const check = (label: string, payload: Record<string, unknown>, reqOpId: string, reqResolution: string) => {
      totalMutations++;
      const serverValid = validateReconciliationResolveResponse(payload, { operationId: reqOpId, resolution: reqResolution }).ok;
      const adminValid = parseResolveReconciliationResponse(payload, reqOpId, undefined, reqResolution) !== null;
      if (serverValid !== adminValid) {
        discrepancies.push(`${label}: server=${serverValid} admin=${adminValid}`);
      }
    };

    for (const tc of validBases) {
      const base = tc.payload;
      const reqOpId = String(base.operationId);
      const reqResolution = typeof base.resolution === "string" && knownResolutions.has(base.resolution) ? base.resolution : "confirm";

      check(`${tc.id}::base`, { ...base }, reqOpId, reqResolution);
      for (const field of stringEnumFields) {
        const val = base[field];
        if (typeof val !== "string") continue;
        check(`${tc.id}::pad-both:${field}`, { ...base, [field]: ` ${val} ` }, reqOpId, reqResolution);
        check(`${tc.id}::pad-lead:${field}`, { ...base, [field]: ` ${val}` }, reqOpId, reqResolution);
        check(`${tc.id}::pad-trail:${field}`, { ...base, [field]: `${val} ` }, reqOpId, reqResolution);
        check(`${tc.id}::flip-case:${field}`, { ...base, [field]: flipCase(val) }, reqOpId, reqResolution);
        check(`${tc.id}::title-case:${field}`, { ...base, [field]: titleCase(val) }, reqOpId, reqResolution);
      }
      for (const wrapKey of ["data", "result", "payload"] as const) {
        check(`${tc.id}::wrap-clean:${wrapKey}`, { [wrapKey]: { ...base } }, reqOpId, reqResolution);
        check(`${tc.id}::wrap-status-failed:${wrapKey}`, { status: "failed", [wrapKey]: { ...base } }, reqOpId, reqResolution);
        check(`${tc.id}::wrap-ok-false:${wrapKey}`, { ok: false, [wrapKey]: { ...base } }, reqOpId, reqResolution);
        check(`${tc.id}::wrap-status-pending:${wrapKey}`, { status: "pending", [wrapKey]: { ...base } }, reqOpId, reqResolution);
      }
      for (const badDate of invalidDates) {
        check(`${tc.id}::bad-nextDueAt:${String(badDate)}`, { ...base, nextDueAt: badDate }, reqOpId, reqResolution);
      }
      for (const [fLabel, patch] of flagMutations) {
        check(`${tc.id}::root-flag:${fLabel}`, { ...base, ...patch }, reqOpId, reqResolution);
        check(`${tc.id}::data-flag:${fLabel}`, { ...base, data: { ...patch } }, reqOpId, reqResolution);
        check(`${tc.id}::result-flag:${fLabel}`, { ...base, result: { ...patch } }, reqOpId, reqResolution);
      }
      check(`${tc.id}::data-opposite-resolved`, { ...base, data: { resolved: !base.resolved } }, reqOpId, reqResolution);
      check(`${tc.id}::result-opposite-resolved`, { ...base, result: { resolved: !base.resolved } }, reqOpId, reqResolution);
      for (const st of statusOutcomeValues) {
        check(`${tc.id}::root-status:${st}`, { ...base, status: st }, reqOpId, reqResolution);
        check(`${tc.id}::root-outcome:${st}`, { ...base, outcome: st }, reqOpId, reqResolution);
        check(`${tc.id}::data-status:${st}`, { ...base, data: { status: st } }, reqOpId, reqResolution);
        check(`${tc.id}::result-outcome:${st}`, { ...base, result: { outcome: st } }, reqOpId, reqResolution);
      }
      for (const field of requiredFields) {
        const clone = { ...base };
        delete clone[field];
        check(`${tc.id}::missing:${field}`, clone, reqOpId, reqResolution);
      }
      check(`${tc.id}::wrong-type:ok-str`, { ...base, ok: "true" }, reqOpId, reqResolution);
      check(`${tc.id}::wrong-type:resolved-str`, { ...base, resolved: "true" }, reqOpId, reqResolution);
      check(`${tc.id}::wrong-type:checkoutReleased-str`, { ...base, checkoutReleased: "true" }, reqOpId, reqResolution);
      check(`${tc.id}::wrong-type:operation-null`, { ...base, operation: null }, reqOpId, reqResolution);
      check(`${tc.id}::wrong-type:provider-null`, { ...base, provider: null }, reqOpId, reqResolution);
      check(`${tc.id}::wrong-type:operationId-num`, { ...base, operationId: 12345 }, reqOpId, reqResolution);
    }

    expect(totalMutations).toBeGreaterThanOrEqual(2500);
    expect(discrepancies).toEqual([]);
  });
});

describe("ReconciliationQueue component", () => {
  beforeEach(() => {
    hooks.active = false;
    hooks.reset();
  });

  afterEach(() => {
    hooks.active = false;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders count summary, scrollable table, candidate badges, order links, and no h1", () => {
    const html = renderToStaticMarkup(
      createElement(ReconciliationQueue, {
        initialItems: ALL_ITEMS,
        initialCounts: ALL_COUNTS,
        timeZone: "UTC",
      }),
    );
    expect(html).not.toContain("<h1");
    expect(html).toContain('data-testid="reconciliation-counts"');
    expect(html).toContain("min-w-0 max-w-full overflow-x-auto");
    expect(html).toContain("PayPal");
    expect(html).toContain("Braintree");
    expect(html).toContain("Stripe");
    expect(html).toContain("$49.99");
    expect(html).toContain("$25.00");
    expect(html).toContain("€12.00");
    expect(html).toContain("Payment confirmation");
    expect(html).toContain("External refund");
    expect(html).toContain("2 candidates");
    expect(html).toContain("bt_ref_001, bt_ref_002");
    expect(html).toContain('href="/orders/ord-202"');
    expect(html).toContain("Order #1088");
  });

  it("handles J1 live confirm/external_refund payloads, single-candidate auto-bind with null createdAt, nullable amounts, and unknown future kinds without throwing", () => {
    const singleCandidateOp: ReconciliationItem = {
      ...BRAINTREE_AMBIGUOUS,
      operationId: "op-bt-single",
      candidates: [
        { id: "bt_ref_only", status: "settled", amountMinor: "2500", currency: "USD", createdAt: null, correlationTag: "rf_single" },
      ],
    };
    const unknownKindOp: ReconciliationItem = {
      ...ADYEN_NULL_AMOUNT,
      operationId: "op-future-1",
      kind: "chargeMit",
      amountMinor: "1500",
      currency: null,
    };

    const html = renderToStaticMarkup(
      createElement(ReconciliationQueue, {
        initialItems: [PAYPAL_MISMATCH, ADYEN_NULL_AMOUNT, unknownKindOp],
        initialCounts: { total: 3, reconciling: 0, needsManualResolution: 1, unknown: 2 },
        timeZone: "UTC",
      }),
    );
    expect(html).toContain("Adyen");
    expect(html).toContain("Session creation");
    expect(html).toContain("chargeMit");
    expect(html).toContain("1500 minor units");
    expect(html).not.toContain("$15.00");

    hooks.active = true;
    const render = (items: ReconciliationItem[]) => {
      hooks.begin();
      return ReconciliationQueue({
        initialItems: items,
        initialCounts: recomputeReconciliationCounts(items),
        timeZone: "UTC",
      });
    };

    // Opening resolve dialog on PayPal kind:"confirm" and future unknown kind never throws on KIND_LABELS[kind].toLowerCase()
    let tree = render([PAYPAL_MISMATCH, singleCandidateOp, unknownKindOp]);
    (one(tree, (el) => el.props["data-testid"] === "resolve-open-op-pp-1", "open paypal confirm").onClick as () => void)();
    tree = render([PAYPAL_MISMATCH, singleCandidateOp, unknownKindOp]);
    expect(one(tree, (el) => el.type === DialogDescription, "paypal confirm dialog description").children)
      .toBe("PayPal payment confirmation · $49.99");

    (one(tree, (el) => el.props["data-testid"] === "resolve-open-op-future-1", "open unknown kind").onClick as () => void)();
    tree = render([PAYPAL_MISMATCH, singleCandidateOp, unknownKindOp]);
    expect(one(tree, (el) => el.type === DialogDescription, "unknown kind dialog description").children)
      .toBe("Adyen chargemit · 1500 minor units");

    // Opening resolve dialog on single-candidate item auto-selects candidate.id (not undefined) and renders correlationTag with null createdAt
    (one(tree, (el) => el.props["data-testid"] === "resolve-open-op-bt-single", "open single candidate").onClick as () => void)();
    tree = render([PAYPAL_MISMATCH, singleCandidateOp, unknownKindOp]);
    const radio = one(tree, (el) => el.type === "input" && el.props.name === "candidate", "single candidate radio");
    expect(radio.value).toBe("bt_ref_only");
    expect(radio.checked).toBe(true);
    expect(elements(tree).some((el) => el.props.children === "rf_single")).toBe(true);
    expect(elements(tree).some((el) => el.props.children === "bt_ref_only")).toBe(true);
  });

  it("submits audited candidate binding with deterministic Idempotency-Key, removes resolved item, and displays receipt", async () => {
    const calls: { url: string; method: string; idempotencyKey: string | null; body: unknown }[] = [];
    vi.stubGlobal("fetch", async (url: URL | string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(url),
        method: init?.method ?? "GET",
        idempotencyKey: headers.get("idempotency-key"),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      });
      return Response.json({
        ok: true,
        operationId: "op-bt-1",
        provider: "braintree",
        resolution: "bind_candidate",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "settled",
        nextDueAt: null,
        providerReferenceId: "bt_ref_002",
        resolvedBy: "owner@example.com",
        resolvedAt: "2026-12-20T15:00:00.000Z",
      });
    });

    hooks.active = true;
    const render = () => {
      hooks.begin();
      return ReconciliationQueue({ initialItems: ALL_ITEMS, initialCounts: ALL_COUNTS, timeZone: "UTC" });
    };

    let tree = render();
    const openBtn = one(tree, (el) => el.props["data-testid"] === "resolve-open-op-bt-1", "open resolve dialog");
    (openBtn.onClick as () => void)();

    tree = render();
    const candidateRadios = elements(tree).filter((el) => el.type === "input" && el.props.name === "candidate");
    expect(candidateRadios).toHaveLength(2);
    (candidateRadios[1]!.props.onChange as () => void)();

    tree = render();
    expect(one(tree, (el) => el.props["data-testid"] === "reconciliation-submit", "submit btn").disabled).toBe(true);

    const reasonInput = one(tree, (el) => el.props.id === "recon-reason", "audit reason textarea");
    (reasonInput.onChange as (e: unknown) => void)({ target: { value: "Matched bt_ref_002 in Braintree settlement batch" } });

    tree = render();
    const submitBtn = one(tree, (el) => el.props["data-testid"] === "reconciliation-submit", "submit btn enabled");
    expect(submitBtn.disabled).toBe(false);

    const form = one(tree, (el) => el.type === "form", "resolve form");
    await (form.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/api/admin/payments/reconciliation/op-bt-1/resolve");
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toEqual({
      resolution: "bind_candidate",
      providerReferenceId: "bt_ref_002",
      reason: "Matched bt_ref_002 in Braintree settlement batch",
    });
    expect(calls[0]?.idempotencyKey).toBe(
      reconciliationIdempotencyKey("op-bt-1", {
        resolution: "bind_candidate",
        providerReferenceId: "bt_ref_002",
        reason: "Matched bt_ref_002 in Braintree settlement batch",
      }),
    );

    tree = render();
    expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-resolved-receipts")).toBe(true);
    expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-row-op-bt-1")).toBe(false);
  });

  it("P2: renders ONLY operation-and-provider-valid resolution radios in the dialog and resets selection when switching items", () => {
    const stripeCapture: ReconciliationItem = {
      ...STRIPE_PENDING,
      operationId: "op-st-cap",
      provider: "stripe",
      kind: "capture",
      reason: "capture_timeout",
    };
    const stripeConfirm: ReconciliationItem = {
      ...STRIPE_PENDING,
      operationId: "op-st-confirm",
      provider: "stripe",
      kind: "confirm",
      reason: "confirm_unknown",
    };
    const stripeRefund: ReconciliationItem = {
      ...STRIPE_PENDING,
      operationId: "op-st-refund",
      provider: "stripe",
      kind: "refund",
      reason: "refund_pending",
    };
    const paypalRefund: ReconciliationItem = {
      ...PAYPAL_MISMATCH,
      operationId: "op-pp-refund",
      provider: "paypal",
      kind: "refund",
      reason: "paypal_ambiguous_refund",
    };
    const braintreeRefund: ReconciliationItem = {
      ...BRAINTREE_AMBIGUOUS,
      operationId: "op-bt-refund",
    };
    const braintreeRefundNoCandidates: ReconciliationItem = {
      ...BRAINTREE_AMBIGUOUS,
      operationId: "op-bt-refund-empty",
      candidates: [],
    };
    const braintreeLateCredit: ReconciliationItem = {
      ...BRAINTREE_AMBIGUOUS,
      operationId: "op-bt-late-credit",
      reason: LATE_CREDIT_AFTER_FAILED_REFUND_ERROR,
      lastErrorCode: LATE_CREDIT_AFTER_FAILED_REFUND_ERROR,
      allowedResolutions: ["confirm", "bind_candidate", "mark_failed"],
      candidates: [],
    };
    const manualVoid: ReconciliationItem = {
      ...STRIPE_PENDING,
      operationId: "op-void-1",
      provider: "braintree",
      kind: "order_void",
      reason: "void_unknown",
    };
    const matrix = [
      stripeCapture,
      stripeConfirm,
      stripeRefund,
      paypalRefund,
      braintreeRefund,
      braintreeRefundNoCandidates,
      braintreeLateCredit,
      manualVoid,
    ];

    hooks.active = true;
    const render = () => {
      hooks.begin();
      return ReconciliationQueue({
        initialItems: matrix,
        initialCounts: recomputeReconciliationCounts(matrix),
        timeZone: "UTC",
      });
    };

    const radioValuesAndChecked = (tree: ReactNode) => {
      const radios = elements(tree).filter((el) => el.type === "input" && el.props.name === "resolution");
      return {
        values: radios.map((el) => el.props.value),
        checked: radios.find((el) => el.props.checked)?.props.value,
      };
    };

    const cases: [string, string[], string][] = [
      ["op-bt-refund", ["bind_candidate", "mark_failed"], "bind_candidate"],
      ["op-bt-refund-empty", ["bind_candidate", "mark_failed"], "bind_candidate"],
      ["op-bt-late-credit", ["confirm", "bind_candidate", "mark_failed"], "confirm"],
      ["op-st-refund", ["mark_failed"], "mark_failed"],
      ["op-pp-refund", ["confirm", "bind_candidate", "mark_failed"], "confirm"],
      ["op-st-cap", ["confirm", "mark_failed"], "confirm"],
      ["op-st-confirm", ["confirm", "refund_or_void", "mark_failed"], "confirm"],
      ["op-void-1", ["confirm", "mark_failed"], "confirm"],
    ];

    let tree = render();
    for (const [opId, expectedOptions, expectedDefault] of cases) {
      (one(tree, (el) => el.props["data-testid"] === `resolve-open-${opId}`, `open ${opId}`).onClick as () => void)();
      tree = render();
      const state = radioValuesAndChecked(tree);
      expect(state.values, opId).toEqual(expectedOptions);
      expect(state.checked, opId).toBe(expectedDefault);
    }

    // Explicitly verify selecting refund_or_void on Stripe confirm and then switching to Stripe capture resets to confirm!
    (one(tree, (el) => el.props["data-testid"] === "resolve-open-op-st-confirm", "reopen confirm").onClick as () => void)();
    tree = render();
    const revRadio = one(tree, (el) => el.type === "input" && el.props.name === "resolution" && el.props.value === "refund_or_void", "select refund_or_void");
    (revRadio.onChange as () => void)();
    tree = render();
    expect(radioValuesAndChecked(tree).checked).toBe("refund_or_void");

    (one(tree, (el) => el.props["data-testid"] === "resolve-open-op-st-cap", "switch to capture").onClick as () => void)();
    tree = render();
    expect(radioValuesAndChecked(tree)).toEqual({
      values: ["confirm", "mark_failed"],
      checked: "confirm",
    });
  });

  it("displays an inline error banner and preserves the item when the resolution API rejects", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({ error: "Candidate bt_ref_001 is already bound to another refund." }, { status: 409 }),
    );

    hooks.active = true;
    const render = () => {
      hooks.begin();
      return ReconciliationQueue({ initialItems: [BRAINTREE_AMBIGUOUS], initialCounts: { total: 1, reconciling: 0, needsManualResolution: 1, unknown: 0 }, timeZone: "UTC" });
    };

    let tree = render();
    (one(tree, (el) => el.props["data-testid"] === "resolve-open-op-bt-1", "open").onClick as () => void)();
    tree = render();
    const radios = elements(tree).filter((el) => el.type === "input" && el.props.name === "candidate");
    (radios[0]!.props.onChange as () => void)();
    tree = render();
    (one(tree, (el) => el.props.id === "recon-reason", "reason").onChange as (e: unknown) => void)({ target: { value: "Binding candidate 1" } });
    tree = render();
    await (one(tree, (el) => el.type === "form", "form").onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined });

    tree = render();
    const errBanner = one(tree, (el) => el.props["data-testid"] === "reconciliation-dialog-error", "dialog error");
    expect(errBanner.children).toBe("Candidate bt_ref_001 is already bound to another refund.");
    expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-row-op-bt-1")).toBe(true);
  });

  it("fails closed in the UI and keeps the row visible when HTTP 200 returns {}, {ok: false}, or the v5 contradictory resolution payload", async () => {
    const contradictoryV5 = {
      ok: true,
      operationId: "op-bt-1",
      resolution: "bind_candidate",
      state: "reconciling",
      resolutionStatus: "resolved",
      resolved: true,
      providerStatus: "pending",
      nextDueAt: null,
      checkoutReleased: false,
    };
    for (const payload of [{}, { ok: false }, contradictoryV5]) {
      hooks.reset();
      hooks.active = true;
      vi.stubGlobal("fetch", async () => Response.json(payload, { status: 200 }));

      const render = () => {
        hooks.begin();
        return ReconciliationQueue({
          initialItems: [BRAINTREE_AMBIGUOUS],
          initialCounts: { total: 1, reconciling: 0, needsManualResolution: 1, unknown: 0 },
          timeZone: "UTC",
        });
      };

      let tree = render();
      (one(tree, (el) => el.props["data-testid"] === "resolve-open-op-bt-1", "open").onClick as () => void)();
      tree = render();
      const radios = elements(tree).filter((el) => el.type === "input" && el.props.name === "candidate");
      (radios[0]!.props.onChange as () => void)();
      tree = render();
      (one(tree, (el) => el.props.id === "recon-reason", "reason").onChange as (e: unknown) => void)({ target: { value: "Binding candidate 1" } });
      tree = render();
      await (one(tree, (el) => el.type === "form", "form").onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined });

      tree = render();
      expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-dialog-error")).toBe(true);
      expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-row-op-bt-1")).toBe(true);
      expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-resolved-receipts")).toBe(false);
      vi.unstubAllGlobals();
    }
  });

  it("renders PaymentReconciliationPage server route using Page frame with zero h1 and blocks agents", async () => {
    vi.stubGlobal("fetch", async (url: URL | string) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith("/payments/reconciliation")) {
        return Response.json({ items: ALL_ITEMS, counts: ALL_COUNTS });
      }
      if (pathname.endsWith("/shop")) {
        return Response.json({ ianaTimezone: "UTC" });
      }
      throw new Error(`unexpected fetch: ${pathname}`);
    });
    try {
      sessionMock.role = "owner";
      const html = renderToStaticMarkup(await PaymentReconciliationPage());
      expect(html).not.toContain("<h1");
      expect(html).toContain('data-testid="reconciliation-counts"');
      expect(html).toContain("op-pp-1");
      expect(html).toContain("op-bt-1");

      sessionMock.role = "agent";
      const agentHtml = renderToStaticMarkup(await PaymentReconciliationPage());
      expect(agentHtml).toContain("Agent credentials cannot open store settings");
      expect(agentHtml).not.toContain("op-pp-1");
    } finally {
      sessionMock.role = "owner";
      vi.unstubAllGlobals();
    }
  });
});
