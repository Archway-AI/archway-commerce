import { isValidElement, type ReactElement, type ReactNode } from "react";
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

type ApiCall = { path: string; method?: string | undefined; body?: unknown };
const api = vi.hoisted(() => ({
  calls: [] as ApiCall[],
  handler: (() => ({
    ok: true,
    status: 200,
    pending: null,
    error: null,
    data: {
      suggestedRefund: {
        amountMinor: "5000",
        subtotalMinor: "5000",
        totalTaxMinor: "0",
        maximumRefundableMinor: "7500",
        shipping: { amountMinor: "0", maximumRefundableMinor: "0" },
        suggestedTransactions: [{ gateway: "stripe", amountMinor: "5000", maximumRefundableMinor: "7500" }],
      },
    },
  })) as (path: string, init?: { method?: string; body?: unknown }) => unknown,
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
  callAdminApi: async (path: string, init?: { method?: string; body?: unknown }) => {
    api.calls.push({ path, method: init?.method, body: init?.body });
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

  it("sends exact CANCEL and RETURN + locationId dispositions to /refunds/suggest and blocks split-restock conflicts", async () => {
    let tree = renderPartial();
    hooks.runEffects();
    await settle();
    tree = renderPartial();

    // Select 2 unshipped units -> quote sends CANCEL qty 2 (not NO_RESTOCK!)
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

    // Also select 1 fulfilled unit while restock is checked on both -> surfaces splitDispositionError & skips server call
    tree = renderPartial();
    const fulfilledInput = one(
      tree,
      (el) => el.props["aria-label"] === "Quantity of Canvas Tote to refund (fulfilled)",
      "fulfilled quantity input",
    );
    expect(fulfilledInput.max).toBe(1);
    (fulfilledInput.onChange as (e: unknown) => void)({ target: { value: "1" } });

    api.calls.length = 0;
    tree = renderPartial();
    hooks.runEffects();
    await settle();
    expect(api.calls).toHaveLength(0);
    expect(elements(tree).some((el) => el.props["data-testid"] === "refund-split-disposition-error")).toBe(true);
    const refundBtn = one(tree, (el) => el.props["data-archway-action"] === "cm.payment.refund", "refund button");
    expect(refundBtn.disabled).toBe(true);

    // Zero unfulfilled, choose East Warehouse -> quote sends RETURN qty 1 with locationId
    const unfulfilledReset = one(
      tree,
      (el) => el.props["aria-label"] === "Quantity of Canvas Tote to refund (unfulfilled)",
      "unfulfilled reset input",
    );
    (unfulfilledReset.onChange as (e: unknown) => void)({ target: { value: "0" } });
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
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]?.body).toEqual({
      refundLineItems: [{ lineItemId: "line-1", quantity: 1, restockType: "RETURN", locationId: "loc-east" }],
    });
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
});
