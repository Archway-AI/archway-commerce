import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RESOLUTION_STATUS_META,
  decrementReconciliationCounts,
  fetchReconciliationPage,
  filterReconciliationItems,
  mergeReconciliationPages,
  recomputeReconciliationCounts,
  settlementStageOf,
  type ReconciliationItem,
  type ReconciliationResolutionStatus,
  type ReconciliationWorkerHealth,
} from "../../src/app/(admin)/settings/payments/reconciliation/reconciliation.ts";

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
vi.mock("../../src/lib/principal.ts", () => ({
  requireServerSession: async () => ({
    principal: {
      id: "user-1",
      name: "Store owner",
      kind: "person",
      role: "owner",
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

import { ReconciliationQueue } from "../../src/app/(admin)/settings/payments/reconciliation/reconciliation-queue.tsx";
import PaymentReconciliationPage from "../../src/app/(admin)/settings/payments/reconciliation/page.tsx";

const UNRESOLVED_OP: ReconciliationItem = {
  operationId: "op-unresolved-1",
  provider: "braintree",
  kind: "refund",
  state: "unknown",
  reason: "lease_expired",
  orderId: null,
  orderNumber: null,
  checkoutId: "chk-1",
  providerOperationId: null,
  amountMinor: "1800",
  currency: "USD",
  candidates: [],
  createdAt: "2026-12-20T09:00:00.000Z",
  updatedAt: "2026-12-20T09:05:00.000Z",
};

const CONFIRMED_AWAITING_ORDER: ReconciliationItem = {
  operationId: "op-unsettled-confirmed-1",
  provider: "paypal",
  kind: "confirm",
  state: "unsettled_confirmed",
  reason: "provider_confirmed_awaiting_local_settlement",
  orderId: null,
  orderNumber: null,
  checkoutId: "chk-2",
  providerOperationId: "PP-CAP-777",
  amountMinor: "6400",
  currency: "USD",
  candidates: [],
  createdAt: "2026-12-20T10:00:00.000Z",
  updatedAt: "2026-12-20T10:01:00.000Z",
};

const LOCALLY_SETTLED_ITEM: ReconciliationItem = {
  operationId: "op-settled-1",
  provider: "stripe",
  kind: "confirm",
  state: "settled",
  reason: "order_committed",
  orderId: "ord-555",
  orderNumber: 1205,
  checkoutId: "chk-3",
  providerOperationId: "pi_3settled",
  amountMinor: "4200",
  currency: "USD",
  candidates: [],
  createdAt: "2026-12-20T11:00:00.000Z",
  updatedAt: "2026-12-20T11:02:00.000Z",
};

const WORKER_HEALTH: ReconciliationWorkerHealth = {
  oldestUnresolvedAt: "2026-12-20T09:00:00.000Z",
  backlogCount: 47,
  lastSuccessAt: "2026-12-20T11:55:00.000Z",
  status: "degraded",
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

const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("Reconciliation queue merchant clarity, worker health, and cursor pagination (Section 5.9)", () => {
  beforeEach(() => {
    hooks.active = false;
    hooks.reset();
  });

  afterEach(() => {
    hooks.active = false;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("classifies unresolved provider operations, provider-confirmed awaiting order, and locally settled orders distinctly", () => {
    expect(settlementStageOf(UNRESOLVED_OP)).toBe("unresolved_provider");
    expect(settlementStageOf(CONFIRMED_AWAITING_ORDER)).toBe("provider_confirmed_awaiting_order");
    expect(settlementStageOf(LOCALLY_SETTLED_ITEM)).toBe("locally_settled");

    // Also classifies explicit providerConfirmed without orderId
    expect(
      settlementStageOf({ ...UNRESOLVED_OP, state: "needs_manual_resolution", providerConfirmed: true }),
    ).toBe("provider_confirmed_awaiting_order");

    expect(
      filterReconciliationItems(
        [UNRESOLVED_OP, CONFIRMED_AWAITING_ORDER, LOCALLY_SETTLED_ITEM],
        { provider: "all", state: "unsettled_confirmed", kind: "all", query: "" },
      ).map((i) => i.operationId),
    ).toEqual(["op-unsettled-confirmed-1"]);

    expect(recomputeReconciliationCounts([UNRESOLVED_OP, CONFIRMED_AWAITING_ORDER])).toEqual({
      total: 2,
      reconciling: 0,
      needsManualResolution: 0,
      unknown: 1,
      unsettledConfirmed: 1,
    });
  });

  it("renders distinct merchant-facing badges, workerHealth backlog/oldest timestamp, and Load more button when present", () => {
    const html = renderToStaticMarkup(
      createElement(ReconciliationQueue, {
        initialItems: [UNRESOLVED_OP, CONFIRMED_AWAITING_ORDER, LOCALLY_SETTLED_ITEM],
        initialCounts: { total: 47, reconciling: 0, needsManualResolution: 0, unknown: 1, unsettledConfirmed: 1 },
        initialWorkerHealth: WORKER_HEALTH,
        initialNextCursor: "cur_page_2",
        timeZone: "UTC",
      }),
    );

    expect(html).not.toContain("<h1");
    expect(html).toContain("Unresolved provider operation");
    expect(html).toContain("Provider confirmed · awaiting order");
    expect(html).toContain("Awaiting local order");
    expect(html).toContain("Locally settled order");
    expect(html).toContain("Order #1205");

    expect(html).toContain('data-testid="reconciliation-worker-health"');
    expect(html).toContain('data-testid="reconciliation-worker-backlog"');
    expect(html).toContain(">47<");
    expect(html).toContain('data-testid="reconciliation-worker-oldest"');
    expect(html).toContain("degraded");

    expect(html).toContain('data-testid="reconciliation-pagination"');
    expect(html).toContain('data-testid="reconciliation-load-more"');
    expect(html).toContain("Load more");
  });

  it("omits workerHealth and pagination cleanly when API response omits them", () => {
    const html = renderToStaticMarkup(
      createElement(ReconciliationQueue, {
        initialItems: [UNRESOLVED_OP],
        initialCounts: { total: 1, reconciling: 0, needsManualResolution: 0, unknown: 1 },
        timeZone: "UTC",
      }),
    );

    expect(html).not.toContain('data-testid="reconciliation-worker-health"');
    expect(html).not.toContain('data-testid="reconciliation-pagination"');
    expect(html).not.toContain("Load more");
  });

  it("loads the next cursor page, deduplicates overlapping items, updates cursor, and surfaces load-more errors", async () => {
    const fetchedUrls: string[] = [];
    vi.stubGlobal("fetch", async (url: URL | string) => {
      fetchedUrls.push(String(url));
      if (String(url).includes("cursor=cur_2")) {
        return Response.json({
          items: [
            CONFIRMED_AWAITING_ORDER,
            { ...LOCALLY_SETTLED_ITEM, operationId: "op-page-2" },
          ],
          counts: { total: 3, reconciling: 0, needsManualResolution: 0, unknown: 1, unsettledConfirmed: 1 },
          nextCursor: null,
          workerHealth: { ...WORKER_HEALTH, backlogCount: 3, status: "healthy" },
        });
      }
      return Response.json({ error: "Cursor expired" }, { status: 400 });
    });

    const pageRes = await fetchReconciliationPage({ cursor: "cur_2" });
    expect(pageRes.ok).toBe(true);
    if (pageRes.ok) {
      const merged = mergeReconciliationPages([UNRESOLVED_OP, CONFIRMED_AWAITING_ORDER], pageRes.data.items);
      expect(merged.map((i) => i.operationId)).toEqual([
        "op-unresolved-1",
        "op-unsettled-confirmed-1",
        "op-page-2",
      ]);
    }

    hooks.active = true;
    const render = () => {
      hooks.begin();
      return ReconciliationQueue({
        initialItems: [UNRESOLVED_OP, CONFIRMED_AWAITING_ORDER],
        initialCounts: { total: 3, reconciling: 0, needsManualResolution: 0, unknown: 1, unsettledConfirmed: 1 },
        initialWorkerHealth: WORKER_HEALTH,
        initialNextCursor: "cur_2",
        timeZone: "UTC",
      });
    };

    let tree = render();
    const loadMoreBtn = one(tree, (el) => el.props["data-testid"] === "reconciliation-load-more", "load more button");
    (loadMoreBtn.onClick as () => void)();
    await settle();

    tree = render();
    expect(fetchedUrls.some((u) => u === "/api/admin/payments/reconciliation?cursor=cur_2")).toBe(true);
    expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-row-op-page-2")).toBe(true);
    // nextCursor became null so pagination footer hides
    expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-load-more")).toBe(false);

    // Error handling preserves cursor and renders alert
    hooks.reset();
    const renderErrorCase = () => {
      hooks.begin();
      return ReconciliationQueue({
        initialItems: [UNRESOLVED_OP],
        initialCounts: { total: 5, reconciling: 0, needsManualResolution: 0, unknown: 1 },
        initialNextCursor: "cur_expired",
        timeZone: "UTC",
      });
    };
    let errTree = renderErrorCase();
    (one(errTree, (el) => el.props["data-testid"] === "reconciliation-load-more", "load more err").onClick as () => void)();
    await settle();
    errTree = renderErrorCase();
    expect(one(errTree, (el) => el.props["data-testid"] === "reconciliation-load-more-error", "load more error").children).toBe("Cursor expired");
    expect(elements(errTree).some((el) => el.props["data-testid"] === "reconciliation-load-more")).toBe(true);
  });

  it("PaymentReconciliationPage forwards optional workerHealth and nextCursor from engine response", async () => {
    vi.stubGlobal("fetch", async (url: URL | string) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname.endsWith("/payments/reconciliation")) {
        return Response.json({
          items: [CONFIRMED_AWAITING_ORDER],
          counts: { total: 12, reconciling: 0, needsManualResolution: 0, unknown: 0, unsettledConfirmed: 12 },
          workerHealth: WORKER_HEALTH,
          nextCursor: "cur_next_12",
        });
      }
      if (pathname.endsWith("/shop")) {
        return Response.json({ ianaTimezone: "UTC" });
      }
      throw new Error(`unexpected fetch: ${pathname}`);
    });

    const html = renderToStaticMarkup(await PaymentReconciliationPage());
    expect(html).not.toContain("<h1");
    expect(html).toContain('data-testid="reconciliation-worker-health"');
    expect(html).toContain('data-testid="reconciliation-load-more"');
    expect(html).toContain("Provider confirmed · awaiting order");
  });

  it("computes and decrements unsettledConfirmed using confirmed_checkout_unsettled reason and settlementStageOf", () => {
    const backendUnsettledConfirmed: ReconciliationItem = {
      operationId: "op-backend-unsettled-1",
      provider: "paypal",
      kind: "confirm",
      state: "needs_manual_resolution",
      reason: "confirmed_checkout_unsettled",
      orderId: null,
      orderNumber: null,
      checkoutId: "chk-live-1",
      providerOperationId: "PP-CAP-LIVE-1",
      amountMinor: "8900",
      currency: "USD",
      candidates: [],
      createdAt: "2026-12-20T10:00:00.000Z",
      updatedAt: "2026-12-20T10:01:00.000Z",
    };

    expect(settlementStageOf(backendUnsettledConfirmed)).toBe("provider_confirmed_awaiting_order");
    expect(recomputeReconciliationCounts([UNRESOLVED_OP, backendUnsettledConfirmed])).toEqual({
      total: 2,
      reconciling: 0,
      needsManualResolution: 1,
      unknown: 1,
      unsettledConfirmed: 1,
    });
    expect(
      decrementReconciliationCounts(
        { total: 5, reconciling: 1, needsManualResolution: 2, unknown: 2, unsettledConfirmed: 2 },
        backendUnsettledConfirmed,
      ),
    ).toEqual({
      total: 4,
      reconciling: 1,
      needsManualResolution: 1,
      unknown: 2,
      unsettledConfirmed: 1,
    });
  });

  it("only forwards backend-valid state query parameters in fetchReconciliationPage", async () => {
    const fetchedUrls: string[] = [];
    vi.stubGlobal("fetch", async (url: URL | string) => {
      fetchedUrls.push(String(url));
      return Response.json({
        items: [],
        counts: { total: 0, reconciling: 0, needsManualResolution: 0, unknown: 0 },
        nextCursor: null,
      });
    });

    await fetchReconciliationPage({ cursor: "c1", state: "reconciling" });
    await fetchReconciliationPage({ cursor: "c2", state: "needs_manual_resolution" });
    await fetchReconciliationPage({ cursor: "c3", state: "unknown" });
    await fetchReconciliationPage({ cursor: "c4", state: "unsettled_confirmed" });
    await fetchReconciliationPage({ cursor: "c5", state: "settled" });

    expect(fetchedUrls).toEqual([
      "/api/admin/payments/reconciliation?cursor=c1&state=reconciling",
      "/api/admin/payments/reconciliation?cursor=c2&state=needs_manual_resolution",
      "/api/admin/payments/reconciliation?cursor=c3&state=unknown",
      "/api/admin/payments/reconciliation?cursor=c4",
      "/api/admin/payments/reconciliation?cursor=c5",
    ]);
  });

  it("keeps Load more visible even when local filters match zero items on the current page", () => {
    hooks.active = true;
    const render = () => {
      hooks.begin();
      return ReconciliationQueue({
        initialItems: [UNRESOLVED_OP],
        initialCounts: { total: 10, reconciling: 0, needsManualResolution: 0, unknown: 1 },
        initialNextCursor: "cur_page_2",
        timeZone: "UTC",
      });
    };

    let tree = render();
    const providerSelect = one(tree, (el) => el.props.id === "recon-provider", "provider select");
    (providerSelect.onChange as (e: unknown) => void)({ target: { value: "paypal" } });

    tree = render();
    expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-row-op-unresolved-1")).toBe(false);
    expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-pagination")).toBe(true);
    expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-load-more")).toBe(true);
  });

  it("keeps item in queue, shows warning banner, and refreshes from GET /payments/reconciliation when POST /resolve returns checkout_release_pending", async () => {
    const backendUnsettled: ReconciliationItem = {
      operationId: "op-pp-release-fail",
      provider: "paypal",
      kind: "confirm",
      state: "needs_manual_resolution",
      reason: "confirmed_checkout_unsettled",
      orderId: null,
      orderNumber: null,
      checkoutId: "chk-stuck-1",
      providerOperationId: "PP-CAP-STUCK-1",
      amountMinor: "5000",
      currency: "USD",
      candidates: [],
      createdAt: "2026-12-20T10:00:00.000Z",
      updatedAt: "2026-12-20T10:01:00.000Z",
    };

    const requests: { method: string; url: string }[] = [];
    vi.stubGlobal("fetch", async (url: URL | string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      requests.push({ method, url: String(url) });
      if (method === "POST") {
        return Response.json({
          ok: true,
          operationId: "op-pp-release-fail",
          provider: "paypal",
          resolution: "refund_or_void",
          state: "reconciling",
          resolutionStatus: "checkout_release_pending",
          resolved: false,
          providerStatus: "succeeded",
          nextDueAt: "2026-12-20T16:15:00.000Z",
          checkoutReleased: false,
          providerReferenceId: "PP-REV-99",
          resolvedBy: "owner@example.com",
          resolvedAt: "2026-12-20T16:00:00.000Z",
        });
      }
      return Response.json({
        items: [
          {
            ...backendUnsettled,
            state: "reconciling",
            reason: "checkout_release_pending",
            providerOperationId: "PP-REV-99",
            updatedAt: "2026-12-20T16:00:00.000Z",
          },
          UNRESOLVED_OP,
        ],
        counts: { total: 5, reconciling: 1, needsManualResolution: 0, unknown: 4, unsettledConfirmed: 0 },
        nextCursor: "cur_more",
      });
    });

    hooks.active = true;
    const render = () => {
      hooks.begin();
      return ReconciliationQueue({
        initialItems: [backendUnsettled, UNRESOLVED_OP],
        initialCounts: { total: 5, reconciling: 0, needsManualResolution: 1, unknown: 4, unsettledConfirmed: 1 },
        initialNextCursor: "cur_more",
        timeZone: "UTC",
      });
    };

    let tree = render();
    (one(tree, (el) => el.props["data-testid"] === "resolve-open-op-pp-release-fail", "open resolve").onClick as () => void)();
    tree = render();
    (one(tree, (el) => el.type === "input" && el.props.name === "resolution" && el.props.value === "refund_or_void", "select refund_or_void").onChange as () => void)();
    tree = render();
    (one(tree, (el) => el.props.id === "recon-reason", "reason").onChange as (e: unknown) => void)({ target: { value: "Reversed capture in PayPal" } });
    tree = render();
    await (one(tree, (el) => el.type === "form", "form").onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined });

    tree = render();
    // Authoritative server refresh GET /api/admin/payments/reconciliation was called after non-final resolution!
    expect(requests).toEqual([
      { method: "POST", url: "/api/admin/payments/reconciliation/op-pp-release-fail/resolve" },
      { method: "GET", url: "/api/admin/payments/reconciliation" },
    ]);
    // Item MUST stay in the queue updated to reconciling, NOT removed!
    expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-row-op-pp-release-fail")).toBe(true);
    // Must show warning banner with providerStatus + nextDueAt, NOT green settled banner!
    expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-pending-receipts")).toBe(true);
    expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-resolved-receipts")).toBe(false);
    expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-receipt-provider-status-op-pp-release-fail")).toBe(true);
    expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-receipt-next-due-op-pp-release-fail")).toBe(true);
    const countsBox = elements(tree).find((el) => el.props["data-testid"] === "reconciliation-counts");
    const statValues = elements(countsBox)
      .filter((el) => typeof el.props.label === "string" && typeof el.props.value === "string")
      .map((el) => [el.props.label, el.props.value]);
    expect(statValues).toEqual([
      ["Total open", "5"],
      ["Needs manual resolution", "0"],
      ["Reconciling", "1"],
      ["Outcome unknown", "4"],
      ["Provider confirmed · awaiting order", "0"],
    ]);
  });

  it.each<
    [
      Exclude<ReconciliationResolutionStatus, "resolved">,
      "reconciling" | "needs_manual_resolution",
      string,
      string | null,
      boolean | undefined,
    ]
  >([
    ["ownership_bound_pending", "reconciling", "pending", "2026-12-20T17:00:00.000Z", undefined],
    ["provider_pending", "reconciling", "submitted_for_settlement", "2026-12-20T17:05:00.000Z", undefined],
    ["provider_failed", "needs_manual_resolution", "failed", null, undefined],
    ["local_settlement_pending", "reconciling", "completed", "2026-12-20T17:15:00.000Z", undefined],
    ["checkout_release_pending", "reconciling", "succeeded", "2026-12-20T17:20:00.000Z", false],
  ])(
    "keeps row visible, renders truthful badge/providerStatus/nextDueAt, and refreshes queue for %s",
    async (resolutionStatus, state, providerStatus, nextDueAt, checkoutReleased) => {
      hooks.reset();
      hooks.active = true;
      const isBindCase = resolutionStatus === "ownership_bound_pending";
      const expectedResolution =
        resolutionStatus === "checkout_release_pending"
          ? "refund_or_void"
          : isBindCase
            ? "bind_candidate"
            : "confirm";
      const testOp: ReconciliationItem = isBindCase
        ? UNRESOLVED_OP
        : { ...UNRESOLVED_OP, kind: "confirm" };
      const calls: string[] = [];
      vi.stubGlobal("fetch", async (url: URL | string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        calls.push(`${method} ${String(url)}`);
        if (method === "POST") {
          return Response.json({
            ok: true,
            operationId: testOp.operationId,
            provider: testOp.provider,
            resolution: expectedResolution,
            state,
            resolutionStatus,
            resolved: false,
            providerStatus,
            nextDueAt,
            ...(checkoutReleased !== undefined ? { checkoutReleased } : {}),
            resolvedBy: "owner@example.com",
            resolvedAt: "2026-12-20T16:30:00.000Z",
          });
        }
        return Response.json({
          items: [
            {
              ...testOp,
              state: resolutionStatus === "provider_failed" ? "needs_manual_resolution" : "reconciling",
              reason: resolutionStatus,
            },
          ],
          counts: {
            total: 1,
            reconciling: resolutionStatus === "provider_failed" ? 0 : 1,
            needsManualResolution: resolutionStatus === "provider_failed" ? 1 : 0,
            unknown: 0,
          },
          nextCursor: null,
        });
      });

      const render = () => {
        hooks.begin();
        return ReconciliationQueue({
          initialItems: [testOp],
          initialCounts: { total: 1, reconciling: 0, needsManualResolution: 0, unknown: 1 },
          timeZone: "UTC",
        });
      };

      let tree = render();
      (one(tree, (el) => el.props["data-testid"] === `resolve-open-${UNRESOLVED_OP.operationId}`, "open").onClick as () => void)();
      tree = render();
      if (resolutionStatus === "checkout_release_pending") {
        (one(tree, (el) => el.type === "input" && el.props.name === "resolution" && el.props.value === "refund_or_void", "select refund_or_void").onChange as () => void)();
        tree = render();
      }
      if (isBindCase) {
        (one(tree, (el) => el.props.id === "recon-provider-ref", "provider ref").onChange as (e: unknown) => void)({ target: { value: "bt_ref_bound_1" } });
        tree = render();
      }
      (one(tree, (el) => el.props.id === "recon-reason", "reason").onChange as (e: unknown) => void)({ target: { value: "Checked provider console" } });
      tree = render();
      await (one(tree, (el) => el.type === "form", "form").onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined });

      tree = render();
      expect(calls).toEqual([
        `POST /api/admin/payments/reconciliation/${UNRESOLVED_OP.operationId}/resolve`,
        "GET /api/admin/payments/reconciliation",
      ]);
      // Row remains visible and is NEVER reported as Resolved.
      expect(elements(tree).some((el) => el.props["data-testid"] === `reconciliation-row-${UNRESOLVED_OP.operationId}`)).toBe(true);
      expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-pending-receipts")).toBe(true);
      expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-resolved-receipts")).toBe(false);
      // Explicit status badge label, providerStatus, and nextDueAt (when scheduled) are rendered.
      const expectedBadge = RESOLUTION_STATUS_META[resolutionStatus].label;
      expect(elements(tree).some((el) => el.props.label === expectedBadge)).toBe(true);
      expect(elements(tree).some((el) => el.props["data-testid"] === `reconciliation-receipt-provider-status-${UNRESOLVED_OP.operationId}`)).toBe(true);
      expect(
        elements(tree).some((el) => el.props["data-testid"] === `reconciliation-receipt-next-due-${UNRESOLVED_OP.operationId}`),
      ).toBe(nextDueAt !== null);
    },
  );

  it("preserves pending Braintree settlement item and accurate unresolved counts across refresh, and does not mislabel it as locally settled", async () => {
    const braintreeSettling: ReconciliationItem = {
      operationId: "op-bt-settling-1",
      provider: "braintree",
      kind: "confirm",
      state: "unknown",
      reason: "lease_expired",
      orderId: "ord-bt-1",
      orderNumber: 2050,
      checkoutId: "chk-bt-1",
      providerOperationId: "bt_tx_777",
      amountMinor: "5500",
      currency: "USD",
      candidates: [],
      createdAt: "2026-12-20T10:00:00.000Z",
      updatedAt: "2026-12-20T10:05:00.000Z",
    };

    let refreshCall = 0;
    vi.stubGlobal("fetch", async (_url: URL | string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "POST") {
        return Response.json({
          ok: true,
          operationId: braintreeSettling.operationId,
          provider: "braintree",
          resolution: "confirm",
          state: "reconciling",
          resolutionStatus: "provider_pending",
          resolved: false,
          providerStatus: "submitted_for_settlement",
          nextDueAt: "2026-12-20T18:00:00.000Z",
          providerReferenceId: "bt_tx_777",
          resolvedBy: "owner@example.com",
          resolvedAt: "2026-12-20T17:00:00.000Z",
        });
      }
      refreshCall += 1;
      if (refreshCall === 1) {
        // First refresh: simulate backend transiently omitting the row and reporting 0 counts -> fallback preserves item AND lifts counts to 1!
        return Response.json({
          items: [],
          counts: { total: 0, reconciling: 0, needsManualResolution: 0, unknown: 0 },
          nextCursor: null,
        });
      }
      // Second explicit refresh: server returns the pending settlement item -> preserved with truthful counts & metadata!
      return Response.json({
        items: [
          {
            ...braintreeSettling,
            state: "reconciling",
            reason: "reconciled_provider_pending",
            providerStatus: "submitted_for_settlement",
            nextDueAt: "2026-12-20T18:00:00.000Z",
          },
        ],
        counts: { total: 1, reconciling: 1, needsManualResolution: 0, unknown: 0 },
        nextCursor: null,
      });
    });

    hooks.reset();
    hooks.active = true;
    const render = () => {
      hooks.begin();
      return ReconciliationQueue({
        initialItems: [braintreeSettling],
        initialCounts: { total: 1, reconciling: 0, needsManualResolution: 0, unknown: 1 },
        timeZone: "UTC",
      });
    };

    let tree = render();
    (one(tree, (el) => el.props["data-testid"] === "resolve-open-op-bt-settling-1", "open").onClick as () => void)();
    tree = render();
    (one(tree, (el) => el.props.id === "recon-reason", "reason").onChange as (e: unknown) => void)({ target: { value: "Verified submitted_for_settlement" } });
    tree = render();
    await (one(tree, (el) => el.type === "form", "form").onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined });

    tree = render();
    // Row stayed visible AND Total open / Reconciling counts are 1 (NOT 0!)
    expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-row-op-bt-settling-1")).toBe(true);
    const countsAfterPost = elements(elements(tree).find((el) => el.props["data-testid"] === "reconciliation-counts"))
      .filter((el) => typeof el.props.label === "string" && typeof el.props.value === "string")
      .map((el) => [el.props.label, el.props.value]);
    expect(countsAfterPost).toEqual([
      ["Total open", "1"],
      ["Needs manual resolution", "0"],
      ["Reconciling", "1"],
      ["Outcome unknown", "0"],
    ]);

    // Explicit Refresh preserves the pending settlement item returned by server and never labels it "Locally settled order".
    await (one(tree, (el) => el.props["data-testid"] === "reconciliation-refresh", "refresh button").onClick as () => Promise<void>)();
    tree = render();
    const rowAfterRefresh = elements(tree).find((el) => el.props["data-testid"] === "reconciliation-row-op-bt-settling-1");
    expect(rowAfterRefresh).toBeDefined();
    expect(elements(rowAfterRefresh).some((el) => el.props.label === "Locally settled order")).toBe(false);
    expect(elements(rowAfterRefresh).some((el) => el.props.label === "Provider settlement pending")).toBe(true);
  });

  it("deduplicates receipts by operationId when a pending operation is re-resolved, replacing the old banner cleanly (R2 Low #7)", async () => {
    const dedupOp: ReconciliationItem = { ...UNRESOLVED_OP, kind: "confirm" };
    let postCount = 0;
    vi.stubGlobal("fetch", async (_url: URL | string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "POST") {
        postCount += 1;
        if (postCount === 1) {
          return Response.json({
            ok: true,
            operationId: dedupOp.operationId,
            provider: dedupOp.provider,
            resolution: "confirm",
            state: "reconciling",
            resolutionStatus: "provider_pending",
            resolved: false,
            providerStatus: "submitted_for_settlement",
            nextDueAt: "2026-12-20T18:00:00.000Z",
            resolvedBy: "owner@example.com",
            resolvedAt: "2026-12-20T17:00:00.000Z",
          });
        }
        if (postCount === 2) {
          return Response.json({
            ok: true,
            operationId: dedupOp.operationId,
            provider: dedupOp.provider,
            resolution: "confirm",
            state: "needs_manual_resolution",
            resolutionStatus: "provider_failed",
            resolved: false,
            providerStatus: "failed",
            nextDueAt: null,
            resolvedBy: "owner@example.com",
            resolvedAt: "2026-12-20T17:05:00.000Z",
          });
        }
        return Response.json({
          ok: true,
          operationId: dedupOp.operationId,
          provider: dedupOp.provider,
          resolution: "confirm",
          state: "confirmed",
          resolutionStatus: "resolved",
          resolved: true,
          providerStatus: "settled",
          nextDueAt: null,
          resolvedBy: "owner@example.com",
          resolvedAt: "2026-12-20T17:10:00.000Z",
        });
      }
      return Response.json({
        items: [{ ...dedupOp, state: postCount === 2 ? "needs_manual_resolution" : "reconciling" }],
        counts: {
          total: 1,
          reconciling: postCount === 2 ? 0 : 1,
          needsManualResolution: postCount === 2 ? 1 : 0,
          unknown: 0,
        },
        nextCursor: null,
      });
    });

    hooks.reset();
    hooks.active = true;
    const render = () => {
      hooks.begin();
      return ReconciliationQueue({
        initialItems: [dedupOp],
        initialCounts: { total: 1, reconciling: 0, needsManualResolution: 0, unknown: 1 },
        timeZone: "UTC",
      });
    };

    // 1st resolution: pending_provider -> warning banner shown, 1 entry.
    let tree = render();
    (one(tree, (el) => el.props["data-testid"] === `resolve-open-${UNRESOLVED_OP.operationId}`, "open 1").onClick as () => void)();
    tree = render();
    (one(tree, (el) => el.props.id === "recon-reason", "reason 1").onChange as (e: unknown) => void)({ target: { value: "First check" } });
    tree = render();
    await (one(tree, (el) => el.type === "form", "form 1").onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined });
    tree = render();
    const pendingBanner1 = elements(tree).find((el) => el.props["data-testid"] === "reconciliation-pending-receipts");
    expect(pendingBanner1).toBeDefined();
    expect(elements(pendingBanner1).filter((el) => el.type === "li")).toHaveLength(1);
    expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-resolved-receipts")).toBe(false);

    // 2nd resolution (updated pending state): replaces previous pending receipt (still 1 entry, NOT 2!).
    (one(tree, (el) => el.props["data-testid"] === `resolve-open-${UNRESOLVED_OP.operationId}`, "open 2").onClick as () => void)();
    tree = render();
    (one(tree, (el) => el.props.id === "recon-reason", "reason 2").onChange as (e: unknown) => void)({ target: { value: "Second check" } });
    tree = render();
    await (one(tree, (el) => el.type === "form", "form 2").onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined });
    tree = render();
    const pendingBanner2 = elements(tree).find((el) => el.props["data-testid"] === "reconciliation-pending-receipts");
    expect(pendingBanner2).toBeDefined();
    expect(elements(pendingBanner2).filter((el) => el.type === "li")).toHaveLength(1);
    expect(elements(pendingBanner2).some((el) => el.props.label === "Provider reported failure")).toBe(true);
    expect(elements(pendingBanner2).some((el) => el.props.label === "Provider settlement pending")).toBe(false);

    // 3rd resolution (fully resolved): replaces prior pending receipt so ONLY the green resolved banner renders!
    (one(tree, (el) => el.props["data-testid"] === `resolve-open-${UNRESOLVED_OP.operationId}`, "open 3").onClick as () => void)();
    tree = render();
    (one(tree, (el) => el.props.id === "recon-reason", "reason 3").onChange as (e: unknown) => void)({ target: { value: "Final confirmation" } });
    tree = render();
    await (one(tree, (el) => el.type === "form", "form 3").onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: () => undefined });
    tree = render();
    expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-pending-receipts")).toBe(false);
    const resolvedBanner = elements(tree).find((el) => el.props["data-testid"] === "reconciliation-resolved-receipts");
    expect(resolvedBanner).toBeDefined();
    expect(elements(resolvedBanner).filter((el) => el.type === "li")).toHaveLength(1);
  });

  it("Copilot M3: discards stale load-more pagination responses when a queue refresh finishes first", async () => {
    hooks.active = true;
    let resolvePage2!: (res: Response) => void;
    const page2Promise = new Promise<Response>((resolve) => {
      resolvePage2 = resolve;
    });
    const freshItem: ReconciliationItem = {
      ...UNRESOLVED_OP,
      operationId: "op-fresh-after-refresh",
    };
    const stalePage2Item: ReconciliationItem = {
      ...UNRESOLVED_OP,
      operationId: "op-stale-page-2",
    };

    vi.stubGlobal("fetch", (url: URL | string) => {
      const s = String(url);
      if (s.includes("cursor=cursor-page-2")) return page2Promise;
      return Promise.resolve(
        Response.json({
          items: [freshItem],
          counts: { total: 1, reconciling: 0, needsManualResolution: 1, unknown: 0 },
          nextCursor: null,
        }),
      );
    });

    const render = () => {
      hooks.begin();
      return ReconciliationQueue({
        initialItems: [UNRESOLVED_OP],
        initialCounts: { total: 2, reconciling: 0, needsManualResolution: 2, unknown: 0 },
        initialNextCursor: "cursor-page-2",
        timeZone: "UTC",
      });
    };

    let tree = render();
    const loadMoreBtn = one(tree, (el) => el.props["data-testid"] === "reconciliation-load-more", "load more");
    const refreshBtn = one(tree, (el) => el.props["data-testid"] === "reconciliation-refresh", "refresh");

    const flush = async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve();
    };

    // Start Load More (in flight), then run Refresh to completion first.
    (loadMoreBtn.onClick as () => void)();
    (refreshBtn.onClick as () => void)();
    await flush();
    tree = render();
    expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-row-op-fresh-after-refresh")).toBe(true);
    expect(elements(tree).some((el) => el.props["data-testid"] === `reconciliation-row-${UNRESOLVED_OP.operationId}`)).toBe(false);

    // Late page-2 response settles after refresh -> MUST be ignored!
    resolvePage2(
      Response.json({
        items: [stalePage2Item],
        counts: { total: 2, reconciling: 0, needsManualResolution: 2, unknown: 0 },
        nextCursor: null,
      }),
    );
    await flush();
    tree = render();
    expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-row-op-fresh-after-refresh")).toBe(true);
    expect(elements(tree).some((el) => el.props["data-testid"] === "reconciliation-row-op-stale-page-2")).toBe(false);
    expect(elements(tree).some((el) => el.props["data-testid"] === `reconciliation-row-${UNRESOLVED_OP.operationId}`)).toBe(false);
  });
});
