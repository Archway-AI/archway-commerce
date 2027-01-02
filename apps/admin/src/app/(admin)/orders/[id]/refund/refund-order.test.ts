import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => {
  const slots: unknown[] = [];
  let cursor = 0;
  let effects: (() => unknown)[] = [];
  return {
    begin() { cursor = 0; effects = []; },
    reset() { slots.length = 0; cursor = 0; effects = []; },
    useState(initial: unknown) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === "function" ? (initial as () => unknown)() : initial;
      return [slots[i], (next: unknown) => { slots[i] = typeof next === "function" ? (next as (v: unknown) => unknown)(slots[i]) : next; }];
    },
    useRef(initial: unknown) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i];
    },
    useEffect(effect: () => unknown) { effects.push(effect); },
    runEffects() {
      const pending = effects;
      effects = [];
      for (const effect of pending) effect();
    },
  };
});

type ApiCall = { path: string; method?: string | undefined; body?: unknown; idempotencyKey?: string | undefined };
const api = vi.hoisted(() => ({
  calls: [] as ApiCall[],
  handler: ((_path: string, init?: { method?: string; body?: unknown; idempotencyKey?: string }) => {
    const items = (init?.body as { refundLineItems?: { quantity: number }[] } | undefined)?.refundLineItems ?? [];
    const qty = items.reduce((sum, item) => sum + item.quantity, 0);
    const amountMinor = String(qty * 2500);
    return {
      ok: true,
      status: 200,
      pending: null,
      error: null,
      requestId: null,
      data: {
        suggestedRefund: {
          amountMinor,
          subtotalMinor: amountMinor,
          totalTaxMinor: "0",
          maximumRefundableMinor: "7500",
          shipping: { amountMinor: "0", maximumRefundableMinor: "0" },
          suggestedTransactions: [{ gateway: "stripe", amountMinor, maximumRefundableMinor: "7500" }],
        },
      },
    };
  }) as (path: string, init?: { method?: string; body?: unknown; idempotencyKey?: string }) => unknown,
}));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: hooks.useState,
  useRef: hooks.useRef,
  useEffect: hooks.useEffect,
  useMemo: (make: () => unknown) => make(),
  useCallback: (fn: unknown) => fn,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/orders/ord-1/refund",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("../../../../../components/governed-notice.tsx", async (original) => ({
  ...await original<typeof import("../../../../../components/governed-notice.tsx")>(),
  callAdminApi: async (path: string, init?: { method?: string; body?: unknown; idempotencyKey?: string }) => {
    api.calls.push({ path, method: init?.method, body: init?.body, idempotencyKey: init?.idempotencyKey });
    return api.handler(path, init);
  },
}));
vi.mock("../../../../../components/use-governed-action.ts", () => ({
  useGovernedAction: () => ({
    feedback: null,
    setFeedback: () => undefined,
    startOver: null,
    busy: false,
    run: vi.fn(),
    refuse: vi.fn(),
    unsettled: false,
  }),
}));

import { ConfirmDialog } from "../../../../../components/ui/dialog.tsx";
import { NativeSelect } from "../../../../../components/ui/native-select.tsx";
import { RefundOrder } from "./refund-order.tsx";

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

describe("RefundOrder partial fulfillment quote/submit parity", () => {
  beforeEach(() => {
    hooks.reset();
    api.calls.length = 0;
  });

  afterEach(() => vi.restoreAllMocks());

  const renderPartial = () => {
    hooks.begin();
    return RefundOrder({
      orderId: "ord-1",
      orderNumber: 1042,
      currency: "USD",
      email: "buyer@example.com",
      refundableMinor: 7500,
      locations: [{ id: "loc-east", name: "East Warehouse" }],
      lines: [
        {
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
        },
      ],
    });
  };

  it("quotes single CANCEL/RETURN legs and coordinates mixed RETURN + CANCEL with derived keys and per-leg receipts on failure", async () => {
    const defaultHandler = api.handler;
    let tree = renderPartial();
    hooks.runEffects();
    await settle();
    tree = renderPartial();

    const unfulfilledInput = one(
      tree,
      (el) => el.props["aria-label"] === "Quantity of Canvas Tote to refund (unfulfilled)",
      "unfulfilled quantity input",
    );
    expect(unfulfilledInput.max).toBe(2);
    (unfulfilledInput.onChange as (e: unknown) => void)({ target: { value: "2" } });

    api.calls.length = 0;
    tree = renderPartial();
    hooks.runEffects();
    await settle();
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]?.path).toBe("/orders/ord-1/refunds/suggest");
    expect(api.calls[0]?.body).toEqual({
      refundLineItems: [{ lineItemId: "line-1", quantity: 2, restockType: "CANCEL" }],
    });

    tree = renderPartial();
    const fulfilledInput = one(
      tree,
      (el) => el.props["aria-label"] === "Quantity of Canvas Tote to refund (fulfilled)",
      "fulfilled quantity input",
    );
    expect(fulfilledInput.max).toBe(1);
    (fulfilledInput.onChange as (e: unknown) => void)({ target: { value: "1" } });

    tree = renderPartial();
    const locSelect = one(
      tree,
      (el) => el.type === NativeSelect && !el.props.disabled,
      "location select",
    );
    (locSelect.onChange as (e: unknown) => void)({ target: { value: "loc-east" } });

    api.calls.length = 0;
    tree = renderPartial();
    hooks.runEffects();
    await settle();
    expect(api.calls).toHaveLength(2);
    expect(api.calls[0]?.body).toEqual({
      refundLineItems: [{ lineItemId: "line-1", quantity: 1, restockType: "RETURN", locationId: "loc-east" }],
    });
    expect(api.calls[1]?.body).toEqual({
      refundLineItems: [{ lineItemId: "line-1", quantity: 2, restockType: "CANCEL" }],
    });

    tree = renderPartial();
    expect(elements(tree).some((el) => el.props["data-testid"] === "refund-coordinated-plan")).toBe(true);
    const refundBtn = one(tree, (el) => el.props["data-archway-action"] === "cm.payment.refund", "refund button");
    expect(refundBtn.disabled).toBe(false);
    (refundBtn.onClick as () => void)();

    tree = renderPartial();
    const dialog = one(tree, (el) => el.type === ConfirmDialog, "confirm dialog");
    expect(dialog.open).toBe(true);
    expect(dialog.title).toBe("Confirm 2-step refund");
    expect(String(dialog.description)).toContain("Step 1 returns 1 fulfilled unit ($25.00)");
    expect(String(dialog.description)).toContain("Step 2 cancels 2 unfulfilled units ($50.00)");
    expect(String(dialog.description)).toContain("Combined refund: $75.00");

    api.calls.length = 0;
    let cancelAttempts = 0;
    api.handler = (path, init) => {
      if (path === "/orders/ord-1/refunds") {
        if (init?.idempotencyKey?.endsWith(":return")) {
          return { ok: true, status: 201, pending: null, error: null, requestId: "req-ret", data: { refund: { id: "ref-ret-1", status: "succeeded" } } };
        }
        cancelAttempts += 1;
        if (cancelAttempts === 1) {
          return { ok: false, status: 409, pending: null, error: "Inventory reservation mismatch", requestId: "req-can-fail", data: { error: "Inventory reservation mismatch" } };
        }
        return { ok: true, status: 201, pending: null, error: null, requestId: "req-can-ok", data: { refund: { id: "ref-can-2", status: "succeeded" } } };
      }
      return defaultHandler(path, init);
    };

    try {
      await (dialog.onConfirm as () => Promise<void>)();
      await settle();

      expect(api.calls).toHaveLength(2);
      const returnKey = api.calls[0]!.idempotencyKey!;
      const cancelKey = api.calls[1]!.idempotencyKey!;
      expect(returnKey.endsWith(":return")).toBe(true);
      expect(cancelKey.endsWith(":cancel")).toBe(true);
      expect(returnKey.slice(0, -":return".length)).toBe(cancelKey.slice(0, -":cancel".length));
      expect(api.calls[0]!.body).toMatchObject({
        refundLineItems: [{ lineItemId: "line-1", quantity: 1, restockType: "RETURN", locationId: "loc-east" }],
        transactions: [{ kind: "REFUND", gateway: "stripe", amountMinor: 2500 }],
        notify: false,
      });
      expect(api.calls[1]!.body).toMatchObject({
        refundLineItems: [{ lineItemId: "line-1", quantity: 2, restockType: "CANCEL" }],
        transactions: [{ kind: "REFUND", gateway: "stripe", amountMinor: 5000 }],
        notify: true,
      });

      tree = renderPartial();
      expect(elements(tree).some((el) => el.props["data-testid"] === "refund-leg-receipts")).toBe(true);
      expect(elements(tree).some((el) => el.props["data-testid"] === "refund-leg-receipt-return")).toBe(true);
      expect(elements(tree).some((el) => el.props["data-testid"] === "refund-leg-receipt-cancel")).toBe(true);

      const retryBtn = one(tree, (el) => el.props["data-testid"] === "retry-second-leg", "retry second leg button");
      api.calls.length = 0;
      await (retryBtn.onClick as () => Promise<void>)();
      await settle();
      expect(api.calls).toHaveLength(1);
      expect(api.calls[0]!.idempotencyKey).toBe(cancelKey);
    } finally {
      api.handler = defaultHandler;
    }
  });

  it("ignores stale out-of-order 2-leg quote responses via monotonic nonce and blocks confirmation if either leg quote fails", async () => {
    const defaultHandler = api.handler;
    const deferred: Array<(value: unknown) => void> = [];
    let holdRequests = false;
    api.handler = (path, init) => {
      if (holdRequests && path.endsWith("/refunds/suggest")) {
        return new Promise((resolve) => {
          deferred.push(resolve);
        });
      }
      return defaultHandler(path, init);
    };

    try {
      let tree = renderPartial();
      hooks.runEffects();
      await settle();
      tree = renderPartial();

      holdRequests = true;
      (one(tree, (el) => el.props["aria-label"] === "Quantity of Canvas Tote to refund (unfulfilled)", "u").onChange as (e: unknown) => void)({ target: { value: "2" } });
      tree = renderPartial();
      (one(tree, (el) => el.props["aria-label"] === "Quantity of Canvas Tote to refund (fulfilled)", "f").onChange as (e: unknown) => void)({ target: { value: "1" } });
      tree = renderPartial();
      hooks.runEffects();
      expect(deferred).toHaveLength(2);

      holdRequests = false;
      (one(tree, (el) => el.props["aria-label"] === "Quantity of Canvas Tote to refund (unfulfilled)", "u reset").onChange as (e: unknown) => void)({ target: { value: "0" } });
      tree = renderPartial();
      hooks.runEffects();
      await settle();
      tree = renderPartial();
      const btnAfterNew = one(tree, (el) => el.props["data-archway-action"] === "cm.payment.refund", "refund btn after newer quote");
      expect(btnAfterNew.disabled).toBe(false);
      expect(btnAfterNew.children).toBe("Refund $25.00");

      deferred[0]!({
        ok: true, status: 200, pending: null, error: null, requestId: null,
        data: { suggestedRefund: { amountMinor: "2500", subtotalMinor: "2500", totalTaxMinor: "0", maximumRefundableMinor: "7500", shipping: { amountMinor: "0", maximumRefundableMinor: "0" }, suggestedTransactions: [{ gateway: "stripe", amountMinor: "2500", maximumRefundableMinor: "7500" }] } },
      });
      deferred[1]!({
        ok: true, status: 200, pending: null, error: null, requestId: null,
        data: { suggestedRefund: { amountMinor: "5000", subtotalMinor: "5000", totalTaxMinor: "0", maximumRefundableMinor: "7500", shipping: { amountMinor: "0", maximumRefundableMinor: "0" }, suggestedTransactions: [{ gateway: "stripe", amountMinor: "5000", maximumRefundableMinor: "7500" }] } },
      });
      await settle();
      tree = renderPartial();
      const btnAfterStale = one(tree, (el) => el.props["data-archway-action"] === "cm.payment.refund", "refund btn after stale response");
      expect(btnAfterStale.children).toBe("Refund $25.00");

      api.handler = (path, init) => {
        const items = (init?.body as { refundLineItems?: { restockType: string }[] } | undefined)?.refundLineItems ?? [];
        if (items.some((item) => item.restockType === "CANCEL")) {
          return { ok: false, status: 503, pending: null, error: "Quote unavailable for CANCEL leg", requestId: null, data: null };
        }
        return defaultHandler(path, init);
      };
      (one(tree, (el) => el.props["aria-label"] === "Quantity of Canvas Tote to refund (unfulfilled)", "u fail").onChange as (e: unknown) => void)({ target: { value: "2" } });
      tree = renderPartial();
      hooks.runEffects();
      await settle();
      tree = renderPartial();
      expect(elements(tree).some((el) => el.props["data-testid"] === "refund-quote-error")).toBe(true);
      expect(one(tree, (el) => el.props["data-archway-action"] === "cm.payment.refund", "refund btn blocked on leg quote error").disabled).toBe(true);
    } finally {
      api.handler = defaultHandler;
    }
  });

  it("caps Fulfilled quantity at restockableMax while Restock is checked, allows non-restockable units when unchecked, and auto-clamps on re-check", async () => {
    const renderPartiallyReturnable = () => {
      hooks.begin();
      return RefundOrder({
        orderId: "ord-2",
        orderNumber: 1043,
        currency: "USD",
        email: "buyer@example.com",
        refundableMinor: 10000,
        locations: [{ id: "loc-east", name: "East Warehouse" }],
        lines: [
          {
            id: "line-1",
            productTitle: "Canvas Tote",
            variantTitle: "Natural",
            sku: "TOTE-1",
            quantity: 4,
            fulfilledQuantity: 2,
            refundedQuantity: 0,
            refundableQuantity: 4,
            cancellableQuantity: 2,
            returnableQuantity: 1,
            unitPriceMinor: "2500",
            discountMinor: "0",
          },
        ],
      });
    };

    let tree = renderPartiallyReturnable();
    hooks.runEffects();
    await settle();
    tree = renderPartiallyReturnable();

    const fulfilledInput = one(
      tree,
      (el) => el.props["aria-label"] === "Quantity of Canvas Tote to refund (fulfilled)",
      "fulfilled quantity input with restock checked",
    );
    expect(fulfilledInput.max).toBe(1);

    // Entering 2 while Restock is checked clamps to restockableMax (1) and sends RETURN qty 1
    (fulfilledInput.onChange as (e: unknown) => void)({ target: { value: "2" } });
    api.calls.length = 0;
    tree = renderPartiallyReturnable();
    hooks.runEffects();
    await settle();
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]?.body).toEqual({
      refundLineItems: [{ lineItemId: "line-1", quantity: 1, restockType: "RETURN" }],
    });

    // Unchecking Restock items on the Fulfilled card unlocks max=2 as NO_RESTOCK
    const restockCheckboxes = elements(tree).filter((el) => el.type === "input" && el.props.type === "checkbox");
    const fulfilledRestockBox = restockCheckboxes[1]!.props;
    expect(fulfilledRestockBox.checked).toBe(true);
    (fulfilledRestockBox.onChange as (e: unknown) => void)({ target: { checked: false } });

    tree = renderPartiallyReturnable();
    const fulfilledUncheckedInput = one(
      tree,
      (el) => el.props["aria-label"] === "Quantity of Canvas Tote to refund (fulfilled)",
      "fulfilled quantity input with restock unchecked",
    );
    expect(fulfilledUncheckedInput.max).toBe(2);
    (fulfilledUncheckedInput.onChange as (e: unknown) => void)({ target: { value: "2" } });

    api.calls.length = 0;
    tree = renderPartiallyReturnable();
    hooks.runEffects();
    await settle();
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]?.body).toEqual({
      refundLineItems: [{ lineItemId: "line-1", quantity: 2, restockType: "NO_RESTOCK" }],
    });

    // Re-checking Restock items auto-clamps existing quantity 2 down to 1 and sends RETURN qty 1
    const recheckBox = elements(tree).filter((el) => el.type === "input" && el.props.type === "checkbox")[1]!.props;
    expect(recheckBox.checked).toBe(false);
    (recheckBox.onChange as (e: unknown) => void)({ target: { checked: true } });

    api.calls.length = 0;
    tree = renderPartiallyReturnable();
    const clampedInput = one(
      tree,
      (el) => el.props["aria-label"] === "Quantity of Canvas Tote to refund (fulfilled)",
      "fulfilled quantity input after re-checking restock",
    );
    expect(clampedInput.max).toBe(1);
    expect(clampedInput.value).toBe(1);
    hooks.runEffects();
    await settle();
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]?.body).toEqual({
      refundLineItems: [{ lineItemId: "line-1", quantity: 1, restockType: "RETURN" }],
    });
  });

  it("renders open server-backed approvals and pending refunds without sessionStorage and with zero h1 tags", () => {
    const html = renderToStaticMarkup(
      createElement(RefundOrder, {
        orderId: "ord-srv-1",
        orderNumber: 2042,
        currency: "USD",
        email: "buyer@example.com",
        refundableMinor: 5000,
        locations: [],
        existingRefunds: [
          { id: "rf_srv_1", providerRefundId: "PP-REF-55", status: "pending", amountMinor: "2500" },
        ],
        existingApprovals: [
          {
            id: "apr-srv-9",
            action: "cm.payment.refund",
            status: "pending",
            reason: "Owner approval required",
            params: { idOrNumber: "ord-srv-1", amountMinor: 2500 },
            createdAt: "2026-12-20T12:00:00.000Z",
          },
        ],
        lines: [
          {
            id: "line-1",
            productTitle: "Canvas Tote",
            variantTitle: "Natural",
            sku: "TOTE-1",
            quantity: 2,
            fulfilledQuantity: 1,
            refundedQuantity: 0,
            refundableQuantity: 2,
            cancellableQuantity: 1,
            returnableQuantity: 1,
            unitPriceMinor: "2500",
            discountMinor: "0",
          },
        ],
      }),
    );

    expect(html).not.toContain("<h1");
    expect(html).toContain('data-testid="server-refund-recovery"');
    expect(html).toContain("apr-srv-9");
    expect(html).toContain("/approvals/apr-srv-9");
    expect(html).toContain("PP-REF-55");
  });
});
