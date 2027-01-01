import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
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
          suggestedTransactions: [{ gateway: "braintree", amountMinor, maximumRefundableMinor: "7500" }],
        },
      },
    };
  }) as (path: string, init?: { method?: string; body?: unknown; idempotencyKey?: string }) => unknown,
}));

const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
const governed = vi.hoisted(() => ({
  feedback: null as unknown,
  singleHandler: null as ((key: string) => Promise<unknown>) | null,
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
  useRouter: () => nav,
  usePathname: () => "/orders/ord-1/refund",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("../../src/components/governed-notice.tsx", async (original) => ({
  ...await original<typeof import("../../src/components/governed-notice.tsx")>(),
  callAdminApi: async (path: string, init?: { method?: string; body?: unknown; idempotencyKey?: string }) => {
    api.calls.push({ path, method: init?.method, body: init?.body, idempotencyKey: init?.idempotencyKey });
    return api.handler(path, init);
  },
}));
vi.mock("../../src/components/use-governed-action.ts", async () => {
  const { classify } = await import("../../src/lib/action-outcome.ts");
  return {
    useGovernedAction: () => ({
      feedback: governed.feedback,
      setFeedback: (next: unknown) => { governed.feedback = next; },
      startOver: null,
      busy: false,
      run: async (spec: { call: (key: string) => Promise<unknown> }) => {
        const answer = (governed.singleHandler
          ? await governed.singleHandler("ui-refund-ord-1-single")
          : await spec.call("ui-refund-ord-1-single")) as Parameters<typeof classify>[0];
        return { outcome: classify(answer), answer };
      },
      refuse: vi.fn(),
      unsettled: false,
    }),
  };
});

import { ConfirmDialog } from "../../src/components/ui/dialog.tsx";
import { StatusBadge } from "../../src/components/ui.tsx";
import { RefundOrder } from "../../src/app/(admin)/orders/[id]/refund/refund-order.tsx";
import {
  clearCoordinatedRefundIntent,
  coordinatedRefundIntentStorageKey,
  loadCoordinatedRefundIntent,
} from "../../src/lib/refund-exec.ts";

type Props = Record<string, unknown> & { children?: ReactNode };

function elements(node: unknown): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...Object.values(node.props).flatMap((v) => (Array.isArray(v) || isValidElement(v) ? elements(v) : []))];
}

const text = (node: unknown): string =>
  typeof node === "string" || typeof node === "number"
    ? String(node)
    : Array.isArray(node)
      ? node.map(text).join("")
      : isValidElement<Props>(node)
        ? Children.toArray(node.props.children).map(text).join("")
        : "";

const one = (tree: ReactNode, match: (el: ReactElement<Props>) => boolean, what: string) => {
  const found = elements(tree).filter(match);
  expect(found, what).toHaveLength(1);
  return found[0]!.props;
};

const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

function fakeStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
    removeItem: (k: string) => void items.delete(k),
    clear: () => items.clear(),
    get length() { return items.size; },
    key: (i: number) => [...items.keys()][i] ?? null,
    items,
  };
}

describe("RefundOrder P0-2 pending settlement, reload durability, and multi-receipt preservation", () => {
  let storage: ReturnType<typeof fakeStorage>;
  let defaultHandler: typeof api.handler;

  beforeEach(() => {
    hooks.reset();
    api.calls.length = 0;
    nav.push.mockClear();
    nav.refresh.mockClear();
    governed.feedback = null;
    governed.singleHandler = null;
    defaultHandler = api.handler;
    storage = fakeStorage();
    vi.stubGlobal("sessionStorage", storage);
    clearCoordinatedRefundIntent("ord-1");
  });

  afterEach(() => {
    api.handler = defaultHandler;
    clearCoordinatedRefundIntent("ord-1");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const renderPartial = (existingRefunds: { id: string; stripeRefundId?: string | null; status: string }[] = []) => {
    hooks.begin();
    return RefundOrder({
      orderId: "ord-1",
      orderNumber: 1042,
      currency: "USD",
      email: "buyer@example.com",
      refundableMinor: 7500,
      locations: [{ id: "loc-east", name: "East Warehouse" }],
      existingRefunds,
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

  async function selectBothLegsAndOpenConfirm() {
    let tree = renderPartial();
    hooks.runEffects();
    await settle();
    tree = renderPartial();

    (one(tree, (el) => el.props["aria-label"] === "Quantity of Canvas Tote to refund (unfulfilled)", "unfulfilled").onChange as (e: unknown) => void)({ target: { value: "2" } });
    tree = renderPartial();
    (one(tree, (el) => el.props["aria-label"] === "Quantity of Canvas Tote to refund (fulfilled)", "fulfilled").onChange as (e: unknown) => void)({ target: { value: "1" } });
    tree = renderPartial();
    hooks.runEffects();
    await settle();

    tree = renderPartial();
    (one(tree, (el) => el.props["data-archway-action"] === "cm.payment.refund", "refund button").onClick as () => void)();
    tree = renderPartial();
    return one(tree, (el) => el.type === ConfirmDialog, "confirm dialog");
  }

  it("stops before Leg 2 on HTTP 201 + refund.status='pending', surfaces 'Pending at provider', persists intent, and resumes cleanly after reload", async () => {
    const dialog = await selectBothLegsAndOpenConfirm();

    api.calls.length = 0;
    api.handler = (path, init) => {
      if (path === "/orders/ord-1/refunds") {
        return {
          ok: true,
          status: 201,
          pending: null,
          error: null,
          requestId: "req-ret-pending",
          data: { refund: { id: "bt_pending_1", status: "pending", amountMinor: 2500, currency: "USD" } },
        };
      }
      return defaultHandler(path, init);
    };

    await (dialog.onConfirm as () => Promise<void>)();
    await settle();

    // Only 1 refund call made — Leg 2 MUST NOT execute while Leg 1 is pending at provider!
    expect(api.calls).toHaveLength(1);
    const returnKey = api.calls[0]!.idempotencyKey!;
    expect(returnKey.endsWith(":return")).toBe(true);
    const baseKey = returnKey.slice(0, -":return".length);
    expect(nav.push).not.toHaveBeenCalled();

    let tree = renderPartial();
    const returnRow = elements(tree).find((el) => el.props["data-testid"] === "refund-leg-receipt-return");
    const cancelRow = elements(tree).find((el) => el.props["data-testid"] === "refund-leg-receipt-cancel");
    expect(returnRow).toBeDefined();
    expect(cancelRow).toBeDefined();
    const returnBadges = elements(returnRow).filter((el) => el.type === StatusBadge).map((el) => el.props.label);
    const cancelBadges = elements(cancelRow).filter((el) => el.type === StatusBadge).map((el) => el.props.label);
    expect(returnBadges).toEqual(["Pending at provider"]);
    expect(cancelBadges).toEqual(["Not started"]);
    expect(text(returnRow)).toContain("bt_pending_1");

    // Intent is durably persisted in sessionStorage under archway:refund-intent:ord-1
    expect(storage.items.has(coordinatedRefundIntentStorageKey("ord-1"))).toBe(true);
    expect(loadCoordinatedRefundIntent("ord-1")?.baseKey).toBe(baseKey);

    // Simulate a FULL browser reload (reset all React hook state, keep sessionStorage!)
    hooks.reset();
    api.calls.length = 0;

    // Reload while provider has settled bt_pending_1 on the server:
    tree = renderPartial([{ id: "rf_db_1", stripeRefundId: "bt_pending_1", status: "succeeded" }]);
    hooks.runEffects();
    await settle();
    tree = renderPartial([{ id: "rf_db_1", stripeRefundId: "bt_pending_1", status: "succeeded" }]);

    const reloadedReturnRow = elements(tree).find((el) => el.props["data-testid"] === "refund-leg-receipt-return");
    expect(elements(reloadedReturnRow).filter((el) => el.type === StatusBadge).map((el) => el.props.label)).toEqual(["Settled"]);

    // Continue Step 2 after reload: sends ONLY Step 2 with the exact preserved <baseKey>:cancel key!
    api.calls.length = 0;
    api.handler = (path, init) => {
      if (path === "/orders/ord-1/refunds") {
        return {
          ok: true,
          status: 201,
          pending: null,
          error: null,
          requestId: "req-can-ok",
          data: { refund: { id: "bt_can_2", status: "succeeded", amountMinor: 5000, currency: "USD" } },
        };
      }
      return defaultHandler(path, init);
    };

    const continueBtn = one(tree, (el) => el.props["data-testid"] === "retry-second-leg", "continue step 2 button");
    await (continueBtn.onClick as () => Promise<void>)();
    await settle();

    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]?.idempotencyKey).toBe(`${baseKey}:cancel`);
    expect(storage.items.has(coordinatedRefundIntentStorageKey("ord-1"))).toBe(false);
    expect(nav.push).toHaveBeenCalledWith("/orders/ord-1");
  });

  it("stops before Leg 2 when Leg 1 returns HTTP 201 with refund.status='failed'", async () => {
    const dialog = await selectBothLegsAndOpenConfirm();

    api.calls.length = 0;
    api.handler = (path, init) => {
      if (path === "/orders/ord-1/refunds") {
        return {
          ok: true,
          status: 201,
          pending: null,
          error: null,
          requestId: "req-ret-fail",
          data: { refund: { id: "rf_bad_1", status: "failed" } },
        };
      }
      return defaultHandler(path, init);
    };

    await (dialog.onConfirm as () => Promise<void>)();
    await settle();

    expect(api.calls).toHaveLength(1);
    expect(nav.push).not.toHaveBeenCalled();

    const tree = renderPartial();
    const returnRow = elements(tree).find((el) => el.props["data-testid"] === "refund-leg-receipt-return");
    expect(elements(returnRow).filter((el) => el.type === StatusBadge).map((el) => el.props.label)).toEqual(["Failed"]);
    expect(elements(tree).some((el) => el.props["data-testid"] === "retry-first-leg")).toBe(true);
  });

  it("preserves and renders BOTH replacement gift-card receipts across Leg 1 and Leg 2", async () => {
    const dialog = await selectBothLegsAndOpenConfirm();

    api.calls.length = 0;
    api.handler = (path, init) => {
      if (path === "/orders/ord-1/refunds") {
        if (init?.idempotencyKey?.endsWith(":return")) {
          return {
            ok: true,
            status: 201,
            pending: null,
            error: null,
            requestId: "req-ret-card",
            data: {
              refund: { id: "rf_ret_1", status: "succeeded", amountMinor: 2500, currency: "USD" },
              allocation: [{ tender: "replacement_gift_card", giftCardId: "gc-1", amountMinor: "2500" }],
              giftCardCode: "RET1-AAAA-BBBB-1111",
            },
          };
        }
        return {
          ok: true,
          status: 201,
          pending: null,
          error: null,
          requestId: "req-can-card",
          data: {
            refund: { id: "rf_can_2", status: "succeeded", amountMinor: 5000, currency: "USD" },
            allocation: [{ tender: "replacement_gift_card", giftCardId: "gc-2", amountMinor: "5000" }],
            giftCardCode: "CAN2-CCCC-DDDD-2222",
          },
        };
      }
      return defaultHandler(path, init);
    };

    await (dialog.onConfirm as () => Promise<void>)();
    await settle();

    expect(api.calls).toHaveLength(2);
    // Does not leave before the merchant copies both replacement gift card codes!
    expect(nav.push).not.toHaveBeenCalled();

    const tree = renderPartial();
    const multiDialog = elements(tree).find((el) => Array.isArray(el.props.cards));
    expect(multiDialog).toBeDefined();
    const cardsProp = multiDialog!.props.cards as Array<{ legId: string; card: { code?: { value: string } } }>;
    expect(cardsProp).toHaveLength(2);
    expect(cardsProp.map((c) => [c.legId, c.card.code?.value])).toEqual([
      ["return", "RET1-AAAA-BBBB-1111"],
      ["cancel", "CAN2-CCCC-DDDD-2222"],
    ]);

    // Invoke MultiReplacementCardDialog directly to assert both codes render in its dialog tree
    const MultiDialogFn = multiDialog!.type as (props: Record<string, unknown>) => ReactNode;
    const dialogTree = MultiDialogFn(multiDialog!.props);
    expect(elements(dialogTree).some((el) => el.props["data-testid"] === "refund-replacement-card-return")).toBe(true);
    expect(elements(dialogTree).some((el) => el.props["data-testid"] === "refund-replacement-card-cancel")).toBe(true);
    expect(elements(dialogTree).some((el) => el.props.codeTestId === "replacement-gift-card-code-return" && el.props.value === "RET1-AAAA-BBBB-1111")).toBe(true);
    expect(elements(dialogTree).some((el) => el.props.codeTestId === "replacement-gift-card-code-cancel" && el.props.value === "CAN2-CCCC-DDDD-2222")).toBe(true);
  });

  it("reloads mid-flight after an ambiguous 503 response and reuses the exact same <baseKey>:return and <baseKey>:cancel keys", async () => {
    const dialog = await selectBothLegsAndOpenConfirm();

    api.calls.length = 0;
    api.handler = (path, init) => {
      if (path === "/orders/ord-1/refunds") {
        return {
          ok: false,
          status: 503,
          pending: null,
          error: "Commerce engine is unreachable.",
          requestId: null,
          data: { error: "Commerce engine is unreachable." },
        };
      }
      return defaultHandler(path, init);
    };

    await (dialog.onConfirm as () => Promise<void>)();
    await settle();

    expect(api.calls).toHaveLength(1);
    const originalReturnKey = api.calls[0]!.idempotencyKey!;
    expect(originalReturnKey.endsWith(":return")).toBe(true);
    const baseKey = originalReturnKey.slice(0, -":return".length);

    // Simulate full browser reload: reset all React hooks, preserve sessionStorage
    hooks.reset();
    api.calls.length = 0;

    let tree = renderPartial();
    hooks.runEffects();
    await settle();
    tree = renderPartial();

    const retryFirstBtn = one(tree, (el) => el.props["data-testid"] === "retry-first-leg", "retry first leg after reload");
    api.calls.length = 0;
    api.handler = (path, init) => {
      if (path === "/orders/ord-1/refunds") {
        const id = init?.idempotencyKey?.endsWith(":return") ? "rf_ret_recovered" : "rf_can_recovered";
        return {
          ok: true,
          status: 201,
          pending: null,
          error: null,
          requestId: `req-${id}`,
          data: { refund: { id, status: "succeeded", amountMinor: 2500, currency: "USD" } },
        };
      }
      return defaultHandler(path, init);
    };

    await (retryFirstBtn.onClick as () => Promise<void>)();
    await settle();

    expect(api.calls.map((c) => c.idempotencyKey)).toEqual([`${baseKey}:return`, `${baseKey}:cancel`]);
    expect(storage.items.has(coordinatedRefundIntentStorageKey("ord-1"))).toBe(false);
    expect(nav.push).toHaveBeenCalledWith("/orders/ord-1");
  });

  it("does not navigate away on single-leg HTTP 201 + refund.status='pending' and displays 'Pending at provider' with refund ID", async () => {
    let tree = renderPartial();
    hooks.runEffects();
    await settle();
    tree = renderPartial();

    (one(tree, (el) => el.props["aria-label"] === "Quantity of Canvas Tote to refund (unfulfilled)", "unfulfilled").onChange as (e: unknown) => void)({ target: { value: "1" } });
    tree = renderPartial();
    hooks.runEffects();
    await settle();
    tree = renderPartial();

    (one(tree, (el) => el.props["data-archway-action"] === "cm.payment.refund", "refund button").onClick as () => void)();
    tree = renderPartial();
    const dialog = one(tree, (el) => el.type === ConfirmDialog, "confirm dialog");

    governed.singleHandler = async () => ({
      ok: true,
      status: 201,
      pending: null,
      error: null,
      requestId: "req-single-pend",
      data: { refund: { id: "bt_single_pending_9", status: "pending", amountMinor: 2500, currency: "USD" } },
    });

    await (dialog.onConfirm as () => Promise<void>)();
    await settle();

    expect(nav.push).not.toHaveBeenCalled();
    tree = renderPartial();
    const pendingBox = elements(tree).find((el) => el.props["data-testid"] === "refund-pending-provider");
    expect(pendingBox).toBeDefined();
    expect(text(pendingBox)).toContain("bt_single_pending_9");
    expect(elements(pendingBox).filter((el) => el.type === StatusBadge).map((el) => el.props.label)).toEqual(["Pending at provider"]);
  });
});
