import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fetchReconciliationPage,
  filterReconciliationItems,
  mergeReconciliationPages,
  recomputeReconciliationCounts,
  settlementStageOf,
  type ReconciliationItem,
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
  };
});

vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => (hooks.active ? hooks.useState(initial) : actual.useState(initial)),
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
});
