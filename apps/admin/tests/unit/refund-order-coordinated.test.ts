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
  const { classify, keyAfter } = await import("../../src/lib/action-outcome.ts");
  const { sharedStore } = await import("../../src/lib/held-request.ts");
  return {
    useGovernedAction: (watch: readonly { keyPrefix: string; outcomeShown?: (held: unknown) => boolean }[] = []) => {
      const heldEntry = watch.map((w) => ({ w, held: sharedStore.get(w.keyPrefix) })).find((e) => e.held?.locked) ?? null;
      const stuck = heldEntry && (heldEntry.held!.deadEnd || heldEntry.w.outcomeShown?.(heldEntry.held)) ? heldEntry : null;
      return {
        feedback: governed.feedback,
        setFeedback: (next: unknown) => { governed.feedback = next; },
        startOver: stuck ? () => { sharedStore.set(stuck.w.keyPrefix, null); governed.feedback = null; } : null,
        busy: false,
        run: async (spec: { keyPrefix: string; fingerprint?: string; call: (key: string) => Promise<unknown> }) => {
          const key = `${spec.keyPrefix}-single`;
          const answer = (governed.singleHandler
            ? await governed.singleHandler(key)
            : await spec.call(key)) as Parameters<typeof classify>[0];
          const outcome = classify(answer);
          sharedStore.set(
            spec.keyPrefix,
            keyAfter(outcome) === "keep"
              ? {
                  key,
                  fingerprint: spec.fingerprint ?? "",
                  locked: outcome.kind === "unknown",
                  startedAt: Date.now(),
                  ...(answer?.requestId ? { requestId: answer.requestId } : {}),
                }
              : null,
          );
          return { outcome, answer };
        },
        refuse: vi.fn(),
        unsettled: heldEntry !== null,
      };
    },
  };
});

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

import { ConfirmDialog } from "../../src/components/ui/dialog.tsx";
import { StatusBadge } from "../../src/components/ui.tsx";
import { RefundOrder } from "../../src/app/(admin)/orders/[id]/refund/refund-order.tsx";
import RefundPage from "../../src/app/(admin)/orders/[id]/refund/page.tsx";
import { setHeldScope, sharedStore } from "../../src/lib/held-request.ts";
import {
  clearCoordinatedRefundIntent,
  coordinatedRefundIntentStorageKey,
  derivedRefundLegId,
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
    setHeldScope("");
    storage = fakeStorage();
    vi.stubGlobal("sessionStorage", storage);
    clearCoordinatedRefundIntent("ord-1");
    sharedStore.set("ui-refund-ord-1", null);
  });

  afterEach(() => {
    api.handler = defaultHandler;
    clearCoordinatedRefundIntent("ord-1");
    sharedStore.set("ui-refund-ord-1", null);
    setHeldScope("");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const renderPartial = (
    existingRefunds: { id: string; stripeRefundId?: string | null; providerRefundId?: string | null; status: string; amountMinor?: string }[] = [],
    existingApprovals: import("../../src/lib/refund-exec.ts").OrderApprovalRef[] = [],
    existingRefundPlans: import("../../src/lib/refund-exec.ts").OrderRefundPlanRef[] = [],
  ) => {
    hooks.begin();
    return RefundOrder({
      orderId: "ord-1",
      orderNumber: 1042,
      currency: "USD",
      email: "buyer@example.com",
      refundableMinor: 7500,
      locations: [{ id: "loc-east", name: "East Warehouse" }],
      existingRefunds,
      existingApprovals,
      existingRefundPlans,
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

    // Only 1 refund call made; Leg 2 must not execute while Leg 1 is pending at provider.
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

    // Reload while provider has settled bt_pending_1 on the server (matched via providerRefundId with null stripeRefundId):
    tree = renderPartial([{ id: "rf_db_1", stripeRefundId: null, providerRefundId: "bt_pending_1", status: "succeeded" }]);
    hooks.runEffects();
    await settle();
    tree = renderPartial([{ id: "rf_db_1", stripeRefundId: null, providerRefundId: "bt_pending_1", status: "succeeded" }]);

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
    // Spendable replacement gift card codes must never be written to sessionStorage.
    const serializedStorage = [...storage.items.values()].join("\n");
    expect(serializedStorage).not.toContain("RET1-AAAA-BBBB-1111");
    expect(serializedStorage).not.toContain("CAN2-CCCC-DDDD-2222");
  });

  it("matches providerRefundId on live Check provider status & continue, and never re-POSTs Step 1 when status lookup returns null", async () => {
    const dialog = await selectBothLegsAndOpenConfirm();

    api.calls.length = 0;
    api.handler = (path, init) => {
      if (path === "/orders/ord-1/refunds") {
        return {
          ok: true,
          status: 201,
          pending: null,
          error: null,
          requestId: "req-pp-pending",
          data: {
            refund: { id: "PP-CAP-REF-88", status: "pending", amountMinor: 2500, currency: "USD" },
            allocation: [{ tender: "replacement_gift_card", giftCardId: "gc-pp-1", lastCharacters: "8888", amountMinor: "2500" }],
            giftCardCode: "PPGC-SECRET-8888",
          },
        };
      }
      return defaultHandler(path, init);
    };

    await (dialog.onConfirm as () => Promise<void>)();
    await settle();
    expect(api.calls).toHaveLength(1);
    const returnKey = api.calls[0]!.idempotencyKey!;
    const baseKey = returnKey.slice(0, -":return".length);
    // Spendable gift card code is stripped from sessionStorage even while paused at pending_provider.
    expect([...storage.items.values()].join("\n")).not.toContain("PPGC-SECRET-8888");
    expect([...storage.items.values()].join("\n")).toContain("gc-pp-1");

    // When GET /orders/ord-1 fails (checkLiveRefundStatus returns null), clicking Check status MUST NOT re-POST Step 1.
    api.calls.length = 0;
    api.handler = (path, init) => {
      if (path === "/orders/ord-1" && init?.method === "GET") {
        return { ok: false, status: 503, pending: null, error: "Temporary outage", requestId: null, data: null };
      }
      return defaultHandler(path, init);
    };

    let tree = renderPartial();
    const checkBtn = one(tree, (el) => el.props["data-testid"] === "check-pending-refund", "check pending refund");
    await (checkBtn.onClick as () => Promise<void>)();
    await settle();
    expect(api.calls.map((c) => [c.method, c.path])).toEqual([["GET", "/orders/ord-1"]]);

    // Once GET /orders/ord-1 returns the PayPal refund matched via providerRefundId as succeeded, Step 2 runs with preserved key.
    api.calls.length = 0;
    api.handler = (path, init) => {
      if (path === "/orders/ord-1" && init?.method === "GET") {
        return {
          ok: true,
          status: 200,
          pending: null,
          error: null,
          requestId: null,
          data: {
            refunds: [{ id: "rf_local_pp", stripeRefundId: null, providerRefundId: "PP-CAP-REF-88", status: "succeeded" }],
          },
        };
      }
      if (path === "/orders/ord-1/refunds") {
        return {
          ok: true,
          status: 201,
          pending: null,
          error: null,
          requestId: "req-can-ok",
          data: { refund: { id: "PP-CAN-99", status: "succeeded", amountMinor: 5000, currency: "USD" } },
        };
      }
      return defaultHandler(path, init);
    };

    tree = renderPartial();
    const checkBtn2 = one(tree, (el) => el.props["data-testid"] === "check-pending-refund", "check pending refund 2");
    await (checkBtn2.onClick as () => Promise<void>)();
    await settle();
    expect(api.calls.map((c) => [c.method, c.path, c.idempotencyKey])).toEqual([
      ["GET", "/orders/ord-1", undefined],
      ["POST", "/orders/ord-1/refunds", `${baseKey}:cancel`],
    ]);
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

  it("does not navigate away on single-leg HTTP 201 + refund.status='pending', offers Start over unlock, and auto-clears after settlement on reload", async () => {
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
    expect(sharedStore.get("ui-refund-ord-1")).toMatchObject({
      locked: true,
      deadEnd: "provider_pending",
      refundId: "bt_single_pending_9",
    });

    tree = renderPartial();
    const pendingBox = elements(tree).find((el) => el.props["data-testid"] === "refund-pending-provider");
    expect(pendingBox).toBeDefined();
    expect(text(pendingBox)).toContain("bt_single_pending_9");
    expect(elements(pendingBox).filter((el) => el.type === StatusBadge).map((el) => el.props.label)).toEqual(["Pending at provider"]);
    // Refund CTA is locked while pending, and merchant has explicit Start over controls (no permanent tab lockout).
    expect(one(tree, (el) => el.props["data-archway-action"] === "cm.payment.refund", "refund btn while pending").disabled).toBe(true);
    const startOverBtn = one(tree, (el) => el.props["data-testid"] === "start-over-pending-refund", "start over pending refund button");

    // Clicking Start over / new refund clears the hold and immediately re-enables the Refund CTA.
    (startOverBtn.onClick as () => void)();
    tree = renderPartial();
    expect(sharedStore.get("ui-refund-ord-1")).toBeNull();
    expect(elements(tree).some((el) => el.props["data-testid"] === "refund-pending-provider")).toBe(false);
    expect(one(tree, (el) => el.props["data-archway-action"] === "cm.payment.refund", "refund btn after start over").disabled).toBe(false);

    // Reload while still pending restores the pending card and Start over unlock; reload after settlement via providerRefundId auto-clears.
    sharedStore.set("ui-refund-ord-1", {
      key: "ui-refund-ord-1-single",
      fingerprint: '{"transactions":[{"amountMinor":2500}]}',
      locked: true,
      startedAt: Date.now(),
      deadEnd: "provider_pending",
      refundId: "bt_single_pending_9",
    });
    hooks.reset();
    tree = renderPartial([{ id: "rf_local_9", stripeRefundId: null, providerRefundId: "bt_single_pending_9", status: "pending" }]);
    hooks.runEffects();
    await settle();
    tree = renderPartial([{ id: "rf_local_9", stripeRefundId: null, providerRefundId: "bt_single_pending_9", status: "pending" }]);
    expect(elements(tree).some((el) => el.props["data-testid"] === "start-over-pending-refund")).toBe(true);

    hooks.reset();
    tree = renderPartial([{ id: "rf_local_9", stripeRefundId: null, providerRefundId: "bt_single_pending_9", status: "succeeded" }]);
    hooks.runEffects();
    await settle();
    expect(sharedStore.get("ui-refund-ord-1")).toBeNull();
    expect(governed.feedback).toEqual({ kind: "ok", message: "The previous pending refund has settled." });
  });

  it("fails closed on single-leg HTTP 201 empty body '{}' without navigating away", async () => {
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
      requestId: "req-empty",
      data: {},
    });

    await (dialog.onConfirm as () => Promise<void>)();
    await settle();

    expect(nav.push).not.toHaveBeenCalled();
    expect(governed.feedback).toMatchObject({ kind: "unknown" });
  });

  it("recovers pending approvals and pending refunds from server state with completely empty sessionStorage (new browser/tab)", async () => {
    // sessionStorage is empty: simulate opening /orders/ord-1/refund on a brand-new browser.
    expect(storage.items.size).toBe(0);

    const serverApprovals: import("../../src/lib/refund-exec.ts").OrderApprovalRef[] = [
      {
        id: "apr-server-1",
        action: "cm.payment.refund",
        status: "pending",
        reason: "Requires owner sign-off",
        params: {
          idOrNumber: "ord-1",
          amountMinor: 2500,
          refundLineItems: [{ lineItemId: "line-1", quantity: 1, restockType: "RETURN" }],
        },
        createdAt: "2026-12-20T10:00:00.000Z",
      },
    ];
    const serverRefunds = [
      { id: "rf_srv_pend", providerRefundId: "PP-SRV-77", status: "pending", amountMinor: "5000" },
    ];

    let tree = renderPartial(serverRefunds, serverApprovals);
    hooks.runEffects();
    await settle();
    tree = renderPartial(serverRefunds, serverApprovals);

    const recoveryPanel = elements(tree).find((el) => el.props["data-testid"] === "server-refund-recovery");
    expect(recoveryPanel).toBeDefined();
    expect(text(recoveryPanel)).toContain("apr-server-1");
    expect(text(recoveryPanel)).toContain("PP-SRV-77");
    expect(elements(recoveryPanel).some((el) => el.props.href === "/approvals/apr-server-1")).toBe(true);

    // Clicking Refresh status fetches GET /orders/ord-1 and GET /approvals?status=all and reflects approval execution + settlement.
    api.calls.length = 0;
    api.handler = (path, init) => {
      if (path === "/orders/ord-1" && init?.method === "GET") {
        return {
          ok: true,
          status: 200,
          pending: null,
          error: null,
          requestId: null,
          data: {
            refunds: [
              { id: "apr-server-1", stripeRefundId: "re_apr_done", status: "succeeded", amountMinor: "2500" },
              { id: "rf_srv_pend", providerRefundId: "PP-SRV-77", status: "succeeded", amountMinor: "5000" },
            ],
            paymentTransactions: [],
          },
        };
      }
      if (path === "/approvals?status=all&action=cm.payment.refund&orderId=ord-1" && init?.method === "GET") {
        return {
          ok: true,
          status: 200,
          pending: null,
          error: null,
          requestId: null,
          data: {
            approvals: [{ ...serverApprovals[0]!, status: "executed", outcome: { ok: true } }],
          },
        };
      }
      return defaultHandler(path, init);
    };

    const refreshBtn = one(tree, (el) => el.props["data-testid"] === "refresh-server-recovery", "refresh server recovery");
    await (refreshBtn.onClick as () => Promise<void>)();
    await settle();

    tree = renderPartial(serverRefunds, serverApprovals);
    expect(api.calls.some((c) => c.method === "GET" && c.path === "/orders/ord-1")).toBe(true);
    expect(
      api.calls.some((c) => c.method === "GET" && c.path === "/approvals?status=all&action=cm.payment.refund&orderId=ord-1"),
    ).toBe(true);
    const settledItems = elements(tree).filter((el) => el.props["data-testid"] === "server-recovery-item-settled");
    expect(settledItems.length).toBeGreaterThanOrEqual(2);
  });

  it("resumes coordinated pending_approval leg cleanly: checks governance request, transitions to pending_provider if unsettled, then advances Step 2 once settled", async () => {
    const dialog = await selectBothLegsAndOpenConfirm();

    api.calls.length = 0;
    api.handler = (path, init) => {
      if (path === "/orders/ord-1/refunds") {
        return {
          ok: true,
          status: 202,
          pending: { requestId: "apr-step-1", reason: "Refund exceeds threshold", level: 1 },
          error: null,
          requestId: "apr-step-1",
          data: { status: "pending_approval", requestId: "apr-step-1", reason: "Refund exceeds threshold", level: 1 },
        };
      }
      return defaultHandler(path, init);
    };

    await (dialog.onConfirm as () => Promise<void>)();
    await settle();

    expect(api.calls).toHaveLength(1);
    const returnKey = api.calls[0]!.idempotencyKey!;
    const baseKey = returnKey.slice(0, -":return".length);
    expect(nav.push).not.toHaveBeenCalled();

    let tree = renderPartial();
    const returnRow = elements(tree).find((el) => el.props["data-testid"] === "refund-leg-receipt-return");
    expect(elements(returnRow).filter((el) => el.type === StatusBadge).map((el) => el.props.label)).toEqual(["Needs approval"]);
    expect(elements(returnRow).some((el) => el.props.href === "/approvals/apr-step-1")).toBe(true);
    expect(elements(tree).some((el) => el.props["data-testid"] === "check-pending-approval")).toBe(true);

    // 1. Check approval status while executed refund is still pending at provider -> transitions cleanly to pending_provider, NO POST!
    api.calls.length = 0;
    api.handler = (path, init) => {
      if (path === "/approvals/apr-step-1" && init?.method === "GET") {
        return {
          ok: true,
          status: 200,
          pending: null,
          error: null,
          requestId: null,
          data: {
            approval: {
              id: "apr-step-1",
              action: "cm.payment.refund",
              status: "executed",
              reason: "Refund exceeds threshold",
              params: { idOrNumber: "ord-1", amountMinor: 2500 },
              outcome: { ok: true },
            },
          },
        };
      }
      if (path === "/orders/ord-1" && init?.method === "GET") {
        return {
          ok: true,
          status: 200,
          pending: null,
          error: null,
          requestId: null,
          data: {
            refunds: [{ id: "apr-step-1", providerRefundId: "bt_after_apr_1", status: "pending", amountMinor: "2500" }],
            paymentTransactions: [],
          },
        };
      }
      return defaultHandler(path, init);
    };

    const checkAprBtn = one(tree, (el) => el.props["data-testid"] === "check-pending-approval", "check pending approval");
    await (checkAprBtn.onClick as () => Promise<void>)();
    await settle();

    expect(api.calls.some((c) => c.method === "POST")).toBe(false);
    tree = renderPartial();
    const afterExecPending = elements(tree).find((el) => el.props["data-testid"] === "refund-leg-receipt-return");
    expect(elements(afterExecPending).filter((el) => el.type === StatusBadge).map((el) => el.props.label)).toEqual(["Pending at provider"]);
    expect(elements(tree).some((el) => el.props["data-testid"] === "check-pending-refund")).toBe(true);

    // 2. Once provider settles bt_after_apr_1, clicking Check provider status & continue refreshes approval + order and advances Step 2 with exact preserved <baseKey>:cancel key!
    api.calls.length = 0;
    api.handler = (path, init) => {
      if (path === "/approvals/apr-step-1" && init?.method === "GET") {
        return {
          ok: true,
          status: 200,
          pending: null,
          error: null,
          requestId: null,
          data: {
            approval: {
              id: "apr-step-1",
              action: "cm.payment.refund",
              status: "executed",
              reason: "Refund exceeds threshold",
              params: { idOrNumber: "ord-1", amountMinor: 2500 },
              outcome: { ok: true },
            },
          },
        };
      }
      if (path === "/orders/ord-1" && init?.method === "GET") {
        return {
          ok: true,
          status: 200,
          pending: null,
          error: null,
          requestId: null,
          data: {
            refunds: [{ id: "apr-step-1", providerRefundId: "bt_after_apr_1", status: "succeeded", amountMinor: "2500" }],
            paymentTransactions: [],
          },
        };
      }
      if (path === "/orders/ord-1/refunds") {
        return {
          ok: true,
          status: 201,
          pending: null,
          error: null,
          requestId: "req-step-2-done",
          data: { refund: { id: "bt_step_2_done", status: "succeeded", amountMinor: 5000, currency: "USD" } },
        };
      }
      return defaultHandler(path, init);
    };

    const checkProvBtn = one(tree, (el) => el.props["data-testid"] === "check-pending-refund", "check pending provider");
    await (checkProvBtn.onClick as () => Promise<void>)();
    await settle();

    expect(api.calls.filter((c) => c.method === "POST").map((c) => c.idempotencyKey)).toEqual([`${baseKey}:cancel`]);
    expect(nav.push).toHaveBeenCalledWith("/orders/ord-1");
  });

  it("keeps single-leg multi-leg refund pending while leg 1 succeeded and leg 2 is still pending, clearing only once both legs settle", async () => {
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
      requestId: "req-multi-single",
      data: {
        refund: {
          id: "re_split_1",
          status: "pending",
          refundIds: ["re_split_1", "re_split_2"],
          legs: [
            { refundId: "re_split_1", provider: "stripe", status: "succeeded", amountMinor: "1500" },
            { refundId: "re_split_2", provider: "stripe", status: "pending", amountMinor: "1000" },
          ],
        },
        refundIds: ["re_split_1", "re_split_2"],
        legs: [
          { refundId: "re_split_1", provider: "stripe", status: "succeeded", amountMinor: "1500" },
          { refundId: "re_split_2", provider: "stripe", status: "pending", amountMinor: "1000" },
        ],
      },
    });

    await (dialog.onConfirm as () => Promise<void>)();
    await settle();

    expect(nav.push).not.toHaveBeenCalled();
    tree = renderPartial([
      { id: "r1", stripeRefundId: "re_split_1", status: "succeeded" },
      { id: "r2", stripeRefundId: "re_split_2", status: "pending" },
    ]);
    hooks.runEffects();
    await settle();
    tree = renderPartial([
      { id: "r1", stripeRefundId: "re_split_1", status: "succeeded" },
      { id: "r2", stripeRefundId: "re_split_2", status: "pending" },
    ]);

    // Still pending because re_split_2 has NOT settled yet!
    const pendingBox = elements(tree).find((el) => el.props["data-testid"] === "refund-pending-provider");
    expect(pendingBox).toBeDefined();
    expect(text(pendingBox)).toContain("re_split_1");
    expect(text(pendingBox)).toContain("re_split_2");

    // Once BOTH legs settle, pending card clears automatically.
    tree = renderPartial([
      { id: "r1", stripeRefundId: "re_split_1", status: "succeeded" },
      { id: "r2", stripeRefundId: "re_split_2", status: "succeeded" },
    ]);
    hooks.runEffects();
    await settle();
    expect(governed.feedback).toEqual({ kind: "ok", message: "The previous pending refund has settled." });
  });

  it("persists all refundIds in sharedStore and keeps the pending hold across reload when Leg 1 succeeded and Leg 2 is still pending", async () => {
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
      requestId: "req-2pi-reload",
      data: {
        refund: {
          id: "re_leg1",
          status: "pending",
          refundIds: ["re_leg1", "re_leg2"],
          legs: [
            { refundId: "re_leg1", provider: "stripe", status: "succeeded", amountMinor: "1500" },
            { refundId: "re_leg2", provider: "stripe", status: "pending", amountMinor: "1000" },
          ],
        },
        refundIds: ["re_leg1", "re_leg2"],
        legs: [
          { refundId: "re_leg1", provider: "stripe", status: "succeeded", amountMinor: "1500" },
          { refundId: "re_leg2", provider: "stripe", status: "pending", amountMinor: "1000" },
        ],
      },
    });

    await (dialog.onConfirm as () => Promise<void>)();
    await settle();

    expect(sharedStore.get("ui-refund-ord-1")).toMatchObject({
      locked: true,
      deadEnd: "provider_pending",
      refundId: "re_leg1",
      refundIds: ["re_leg1", "re_leg2"],
    });

    // Simulate a FULL browser reload where Leg 1 (re_leg1) succeeded and Leg 2 (re_leg2) is still pending.
    hooks.reset();
    governed.feedback = null;
    const halfSettled = [
      { id: "rf_1", stripeRefundId: "re_leg1", status: "succeeded" },
      { id: "rf_2", stripeRefundId: "re_leg2", status: "pending" },
    ];
    tree = renderPartial(halfSettled);
    hooks.runEffects();
    await settle();
    tree = renderPartial(halfSettled);
    hooks.runEffects();
    await settle();

    expect(sharedStore.get("ui-refund-ord-1")).toMatchObject({
      locked: true,
      deadEnd: "provider_pending",
      refundId: "re_leg1",
      refundIds: ["re_leg1", "re_leg2"],
    });
    expect(governed.feedback).not.toEqual({ kind: "ok", message: "The previous pending refund has settled." });
    const pendingBox = elements(tree).find((el) => el.props["data-testid"] === "refund-pending-provider");
    expect(pendingBox).toBeDefined();
    expect(text(pendingBox)).toContain("re_leg1");
    expect(text(pendingBox)).toContain("re_leg2");
    expect(one(tree, (el) => el.props["data-archway-action"] === "cm.payment.refund", "refund btn still locked").disabled).toBe(true);

    // Reload when Leg 2 has not appeared on the order yet (only Leg 1 succeeded) must ALSO keep the hold.
    hooks.reset();
    governed.feedback = null;
    const missingLeg2 = [{ id: "rf_1", stripeRefundId: "re_leg1", status: "succeeded" }];
    tree = renderPartial(missingLeg2);
    hooks.runEffects();
    await settle();
    tree = renderPartial(missingLeg2);
    hooks.runEffects();
    await settle();

    expect(sharedStore.get("ui-refund-ord-1")).toMatchObject({
      locked: true,
      deadEnd: "provider_pending",
      refundIds: ["re_leg1", "re_leg2"],
    });
    expect(governed.feedback).not.toEqual({ kind: "ok", message: "The previous pending refund has settled." });

    // Once BOTH legs settle, reload clears the hold and shows the settled message.
    hooks.reset();
    governed.feedback = null;
    const bothSettled = [
      { id: "rf_1", stripeRefundId: "re_leg1", status: "succeeded" },
      { id: "rf_2", stripeRefundId: "re_leg2", status: "succeeded" },
    ];
    tree = renderPartial(bothSettled);
    hooks.runEffects();
    await settle();

    expect(sharedStore.get("ui-refund-ord-1")).toBeNull();
    expect(governed.feedback).toEqual({ kind: "ok", message: "The previous pending refund has settled." });
  });

  it("RefundPage loader requests order-scoped refund approvals and forwards server refundPlans to RefundOrder", async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal("fetch", async (url: URL | string) => {
      const parsed = new URL(String(url));
      requestedUrls.push(`${parsed.pathname}${parsed.search}`);
      if (parsed.pathname.endsWith("/orders/ord-250")) {
        return Response.json({
          order: {
            id: "ord-250",
            number: 1250,
            legacyId: "10000001250",
            created: "2026-12-20T10:00:00.000Z",
            email: "buyer@example.com",
            currency: "USD",
            totals: {
              subtotalMinor: "5000",
              discountMinor: "0",
              shippingMinor: "0",
              taxMinor: "0",
              totalMinor: "5000",
              capturedMinor: "5000",
              refundedMinor: "0",
            },
            financialStatus: "paid",
            fulfillmentStatus: "unfulfilled",
            status: "open",
            attentionReason: null,
            hold: null,
            lineCount: 1,
          },
          lines: [],
          discounts: [],
          paymentTransactions: [],
          refunds: [
            { id: "apr-old-250", stripeRefundId: "re_250_leg1", status: "succeeded", amountMinor: "2500", shippingMinor: "0", taxMinor: "0", reason: null, created: "2026-12-20T10:05:00.000Z" },
          ],
          refundPlans: [
            {
              requestId: "apr-old-250",
              refundIds: ["re_250_leg1", "re_250_leg2"],
              legs: [
                { refundId: "re_250_leg1", provider: "stripe", status: "succeeded", amountMinor: "2500" },
                { refundId: "re_250_leg2", provider: "stripe", status: "pending", amountMinor: "2500" },
              ],
              replacementGiftCardId: null,
              createdAt: "2026-12-20T10:05:00.000Z",
            },
          ],
          customer: null,
        });
      }
      if (parsed.pathname.endsWith("/locations")) {
        return Response.json({ locations: [] });
      }
      if (parsed.pathname.endsWith("/approvals")) {
        return Response.json({
          approvals: [
            {
              id: "apr-old-250",
              action: "cm.payment.refund",
              status: "executed",
              level: 1,
              reason: "Older approval beyond 200 store records",
              movesMoney: true,
              executor: "commerce",
              approval: "person",
              requester: { id: "staff-1", kind: "person", display: "Staff" },
              approverId: "owner-1",
              decisionNote: null,
              decidedAt: "2026-12-20T10:04:00.000Z",
              params: { idOrNumber: "ord-250", amountMinor: 5000 },
              outcome: { ok: true },
              createdAt: "2026-12-20T10:00:00.000Z",
              expiresAt: "2026-12-27T10:00:00.000Z",
            },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${parsed.pathname}${parsed.search}`);
    });

    const pageElement = await RefundPage({ params: Promise.resolve({ id: "ord-250" }) });
    expect(
      requestedUrls.some((u) => u.endsWith("/approvals?status=all&action=cm.payment.refund&orderId=ord-250")),
      JSON.stringify(requestedUrls),
    ).toBe(true);
    expect(isValidElement<Props>(pageElement)).toBe(true);
    if (isValidElement<Props>(pageElement)) {
      expect(pageElement.props.existingRefundPlans).toEqual([
        {
          requestId: "apr-old-250",
          refundIds: ["re_250_leg1", "re_250_leg2"],
          legs: [
            { refundId: "re_250_leg1", provider: "stripe", status: "succeeded", amountMinor: "2500" },
            { refundId: "re_250_leg2", provider: "stripe", status: "pending", amountMinor: "2500" },
          ],
          replacementGiftCardId: null,
          createdAt: "2026-12-20T10:05:00.000Z",
        },
      ]);
    }
  });

  it("keeps server recovery pending in a fresh session when refundPlans declares a missing 2nd leg while leg 1 succeeded", async () => {
    expect(storage.items.size).toBe(0);
    const serverRefunds = [
      { id: "apr-2leg-fresh", stripeRefundId: "re_fresh_1", status: "succeeded", amountMinor: "1500" },
    ];
    const serverApprovals: import("../../src/lib/refund-exec.ts").OrderApprovalRef[] = [
      {
        id: "apr-2leg-fresh",
        action: "cm.payment.refund",
        status: "executed",
        reason: "Split payment refund",
        params: { idOrNumber: "ord-1", amountMinor: 2500 },
        outcome: { ok: true },
        createdAt: "2026-12-20T10:00:00.000Z",
      },
    ];
    const serverRefundPlans: import("../../src/lib/refund-exec.ts").OrderRefundPlanRef[] = [
      {
        requestId: "apr-2leg-fresh",
        refundIds: ["re_fresh_1", "re_fresh_2"],
        legs: [
          { refundId: "re_fresh_1", provider: "stripe", status: "succeeded", amountMinor: "1500" },
          { refundId: "re_fresh_2", provider: "stripe", status: "pending", amountMinor: "1000" },
        ],
      },
    ];

    let tree = renderPartial(serverRefunds, serverApprovals, serverRefundPlans);
    hooks.runEffects();
    await settle();
    tree = renderPartial(serverRefunds, serverApprovals, serverRefundPlans);

    const pendingItem = elements(tree).find((el) => el.props["data-testid"] === "server-recovery-item-pending_provider");
    expect(pendingItem).toBeDefined();
    expect(text(pendingItem)).toContain("re_fresh_1");
    expect(text(pendingItem)).toContain("re_fresh_2");
    expect(elements(tree).some((el) => el.props["data-testid"] === "server-recovery-item-settled")).toBe(false);
  });

  it("expands partial single-ID pendingSingleRefund via liveRefundPlans so it never auto-clears while a second planned leg is pending (R2 Medium #4)", async () => {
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

    // Simulate a response carrying ONLY the first leg ID ("re_partial_1") while the server refundPlan has BOTH legs.
    governed.singleHandler = async () => ({
      ok: true,
      status: 201,
      pending: null,
      error: null,
      requestId: "req-partial-single",
      data: {
        refund: { id: "re_partial_1", status: "pending", amountMinor: 2500, currency: "USD" },
      },
    });

    await (dialog.onConfirm as () => Promise<void>)();
    await settle();

    const plan = [
      {
        requestId: "req-partial-single",
        refundIds: ["re_partial_1", "re_partial_2"],
        legs: [
          { refundId: "re_partial_1", provider: "stripe", status: "succeeded", amountMinor: "1500" },
          { refundId: "re_partial_2", provider: "stripe", status: "pending", amountMinor: "1000" },
        ],
      },
    ];

    // Leg 1 succeeded, Leg 2 still pending -> pendingSingleRefund MUST remain locked and visible!
    const halfSettled = [
      { id: "r1", stripeRefundId: "re_partial_1", status: "succeeded" },
      { id: "r2", stripeRefundId: "re_partial_2", status: "pending" },
    ];
    tree = renderPartial(halfSettled, [], plan);
    hooks.runEffects();
    await settle();
    tree = renderPartial(halfSettled, [], plan);

    const pendingBox = elements(tree).find((el) => el.props["data-testid"] === "refund-pending-provider");
    expect(pendingBox).toBeDefined();
    expect(text(pendingBox)).toContain("re_partial_1");
    expect(text(pendingBox)).toContain("re_partial_2");
    expect(governed.feedback).not.toEqual({ kind: "ok", message: "The previous pending refund has settled." });

    // Once BOTH planned legs settle -> pendingSingleRefund clears cleanly!
    const bothSettled = [
      { id: "r1", stripeRefundId: "re_partial_1", status: "succeeded" },
      { id: "r2", stripeRefundId: "re_partial_2", status: "succeeded" },
    ];
    tree = renderPartial(bothSettled, [], plan);
    hooks.runEffects();
    await settle();
    expect(sharedStore.get("ui-refund-ord-1")).toBeNull();
    expect(governed.feedback).toEqual({ kind: "ok", message: "The previous pending refund has settled." });
  });

  it("keeps server recovery pending when approval.outcome.summary has refundLegCount=2 and only 1 row is visible without refundPlans, and settles gift-card+replacement refunds without requestId rows (R2 Medium #3 & #4)", async () => {
    // Part A: real approval.outcome.summary with refundLegCount=2 and NO refundPlans -> stays pending when only 1 succeeded row exists!
    const serverApprovals: import("../../src/lib/refund-exec.ts").OrderApprovalRef[] = [
      {
        id: "apr-summary-only-2",
        action: "cm.payment.refund",
        status: "executed",
        reason: "Split refund",
        params: { idOrNumber: "ord-1", amountMinor: 2500 },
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
      },
    ];
    let tree = renderPartial(
      [{ id: "apr-summary-only-2", stripeRefundId: "re_s1", status: "succeeded", amountMinor: "1500" }],
      serverApprovals,
      [],
    );
    hooks.runEffects();
    await settle();
    tree = renderPartial(
      [{ id: "apr-summary-only-2", stripeRefundId: "re_s1", status: "succeeded", amountMinor: "1500" }],
      serverApprovals,
      [],
    );
    expect(elements(tree).some((el) => el.props["data-testid"] === "server-recovery-item-pending_provider")).toBe(true);
    expect(elements(tree).some((el) => el.props["data-testid"] === "server-recovery-item-settled")).toBe(false);

    // Part B: held gift-card + replacement-card-only refund where refund.id === requestId and NO cm__refunds row has id === requestId settles cleanly!
    hooks.reset();
    governed.feedback = null;
    sharedStore.set("ui-refund-ord-1", {
      key: "ui-refund-ord-1-single",
      fingerprint: '{"transactions":[{"amountMinor":1500}]}',
      locked: true,
      startedAt: Date.now(),
      deadEnd: "provider_pending",
      requestId: "req-gc-repl-held",
      refundId: "req-gc-repl-held",
      refundIds: ["gc_entry_1", "repl_rf_1"],
    });
    const gcRows = [
      { id: "gc_entry_1", stripeRefundId: null, providerRefundId: null, status: "succeeded", amountMinor: "1000" },
      { id: "repl_rf_1", stripeRefundId: null, providerRefundId: null, status: "succeeded", amountMinor: "500" },
    ];
    tree = renderPartial(gcRows, [], []);
    hooks.runEffects();
    await settle();
    expect(sharedStore.get("ui-refund-ord-1")).toBeNull();
    expect(governed.feedback).toEqual({ kind: "ok", message: "The previous pending refund has settled." });
  });

  it.each([
    { label: "2 expected legs, 1 visible succeeded, WITHOUT refundPlans", totalLegs: 2, visibleCount: 1, withPlans: false },
    { label: "2 expected legs, 1 visible succeeded, WITH refundPlans", totalLegs: 2, visibleCount: 1, withPlans: true },
    { label: "18 expected legs, 17 visible succeeded, WITHOUT refundPlans", totalLegs: 18, visibleCount: 17, withPlans: false },
    { label: "18 expected legs, 17 visible succeeded, WITH refundPlans", totalLegs: 18, visibleCount: 17, withPlans: true },
  ])(
    "P1-7: $label keeps coordinated Step 1 pending across consecutive checks (0 Step 2 POSTs) and settles when missing leg succeeds",
    async ({ totalLegs, visibleCount, withPlans }) => {
      const dialog = await selectBothLegsAndOpenConfirm();
      const requestId = `apr-ui-p17-${totalLegs}-${withPlans ? "plan" : "noplan"}`;

      api.calls.length = 0;
      api.handler = (path, init) => {
        if (path === "/orders/ord-1/refunds") {
          return {
            ok: true,
            status: 202,
            pending: { requestId, reason: "Requires approval", level: 1 },
            error: null,
            requestId,
            data: { status: "pending_approval", requestId, reason: "Requires approval", level: 1 },
          };
        }
        return defaultHandler(path, init);
      };
      await (dialog.onConfirm as () => Promise<void>)();
      await settle();

      const returnKey = api.calls[0]!.idempotencyKey!;
      const baseKey = returnKey.slice(0, -":return".length);
      const allRows = Array.from({ length: totalLegs }, (_, idx) => ({
        id: idx === 0 ? requestId : derivedRefundLegId(requestId, idx),
        stripeRefundId: `re_ui_${totalLegs}_${idx + 1}`,
        status: "succeeded",
        amountMinor: "100",
      }));
      const partialRows = allRows.slice(0, visibleCount);
      const makePlans = (settledAll: boolean) =>
        withPlans
          ? [
              {
                requestId,
                refundIds: allRows.map((r) => r.stripeRefundId),
                legs: allRows.map((r, idx) => ({
                  refundId: r.stripeRefundId,
                  provider: "stripe",
                  status: settledAll || idx < visibleCount ? "succeeded" : "pending",
                  amountMinor: r.amountMinor,
                })),
              },
            ]
          : [];
      const executedApproval = {
        id: requestId,
        action: "cm.payment.refund",
        status: "executed" as const,
        reason: "Requires approval",
        params: { idOrNumber: "ord-1", amountMinor: 2500 },
        outcome: {
          ok: true as const,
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

      // Check #1 (pending_approval -> pending_provider with missing leg): 0 Step 2 POSTs!
      api.calls.length = 0;
      api.handler = (path, init) => {
        if (path === `/approvals/${requestId}` && init?.method === "GET") {
          return { ok: true, status: 200, pending: null, error: null, requestId: null, data: { approval: executedApproval } };
        }
        if (path === "/orders/ord-1" && init?.method === "GET") {
          return {
            ok: true,
            status: 200,
            pending: null,
            error: null,
            requestId: null,
            data: { refunds: partialRows, paymentTransactions: [], ...(withPlans ? { refundPlans: makePlans(false) } : {}) },
          };
        }
        return defaultHandler(path, init);
      };

      let tree = renderPartial();
      await (one(tree, (el) => el.props["data-testid"] === "check-pending-approval", "check #1").onClick as () => Promise<void>)();
      await settle();

      expect(api.calls.filter((c) => c.method === "POST")).toEqual([]);
      expect(nav.push).not.toHaveBeenCalled();
      expect(loadCoordinatedRefundIntent("ord-1")?.outcome.receipts[0]?.expectedLegCount).toBe(totalLegs);

      // Check #2 (pending_provider with same partial visible legs): MUST STAY PENDING, 0 Step 2 POSTs!
      api.calls.length = 0;
      tree = renderPartial();
      await (one(tree, (el) => el.props["data-testid"] === "check-pending-refund", "check #2").onClick as () => Promise<void>)();
      await settle();

      expect(api.calls.filter((c) => c.method === "POST")).toEqual([]);
      expect(nav.push).not.toHaveBeenCalled();
      tree = renderPartial();
      const returnRowAfterCheck2 = elements(tree).find((el) => el.props["data-testid"] === "refund-leg-receipt-return");
      const returnBadgesAfterCheck2 = elements(returnRowAfterCheck2).filter((el) => el.type === StatusBadge).map((el) => el.props.label);
      expect(returnBadgesAfterCheck2[0]).toBe("Pending at provider");
      expect(elements(tree).some((el) => el.props["data-testid"] === "check-pending-refund")).toBe(true);

      // Transient 503 on approval refresh during Check #2b: fails closed, 0 Step 2 POSTs!
      api.calls.length = 0;
      api.handler = (path, init) => {
        if (path === `/approvals/${requestId}` && init?.method === "GET") {
          return { ok: false, status: 503, pending: null, error: "Temporary outage", requestId: null, data: null };
        }
        if (path === "/orders/ord-1" && init?.method === "GET") {
          return {
            ok: true,
            status: 200,
            pending: null,
            error: null,
            requestId: null,
            data: { refunds: allRows, paymentTransactions: [], ...(withPlans ? { refundPlans: makePlans(true) } : {}) },
          };
        }
        return defaultHandler(path, init);
      };
      tree = renderPartial();
      await (one(tree, (el) => el.props["data-testid"] === "check-pending-refund", "check transient").onClick as () => Promise<void>)();
      await settle();
      expect(api.calls.filter((c) => c.method === "POST")).toEqual([]);
      expect(nav.push).not.toHaveBeenCalled();

      // Check #3: missing leg now appears as succeeded -> transitions cleanly to settled and dispatches Step 2!
      api.calls.length = 0;
      api.handler = (path, init) => {
        if (path === `/approvals/${requestId}` && init?.method === "GET") {
          return { ok: true, status: 200, pending: null, error: null, requestId: null, data: { approval: executedApproval } };
        }
        if (path === "/orders/ord-1" && init?.method === "GET") {
          return {
            ok: true,
            status: 200,
            pending: null,
            error: null,
            requestId: null,
            data: { refunds: allRows, paymentTransactions: [], ...(withPlans ? { refundPlans: makePlans(true) } : {}) },
          };
        }
        if (path === "/orders/ord-1/refunds") {
          return {
            ok: true,
            status: 201,
            pending: null,
            error: null,
            requestId: "req-step2-final",
            data: { refund: { id: "rf_step2_final", status: "succeeded", amountMinor: 5000, currency: "USD" } },
          };
        }
        return defaultHandler(path, init);
      };

      tree = renderPartial();
      await (one(tree, (el) => el.props["data-testid"] === "check-pending-refund", "check #3").onClick as () => Promise<void>)();
      await settle();

      expect(api.calls.filter((c) => c.method === "POST").map((c) => c.idempotencyKey)).toEqual([`${baseKey}:cancel`]);
      expect(nav.push).toHaveBeenCalledWith("/orders/ord-1");
    },
  );

  it("High #4 & Medium #5: keeps direct split-tender coordinated refund pending across reload without refundPlans and holds server recovery on unknown/uncounted summaries", async () => {
    const dialog = await selectBothLegsAndOpenConfirm();
    const requestId = "req-direct-split-ui";
    const derivedLeg2Id = derivedRefundLegId(requestId, 1);

    api.calls.length = 0;
    api.handler = (path, init) => {
      if (path === "/orders/ord-1/refunds") {
        return {
          ok: true,
          status: 201,
          pending: null,
          error: null,
          requestId,
          data: { refund: { id: "re_direct_ui_1", status: "pending", amountMinor: 2500, currency: "USD" } },
        };
      }
      return defaultHandler(path, init);
    };

    await (dialog.onConfirm as () => Promise<void>)();
    await settle();

    // Simulate reload where Leg 1 settled, derived split Leg 2 is still pending, and refundPlans is empty.
    hooks.reset();
    const halfSettledDirect = [
      { id: requestId, stripeRefundId: "re_direct_ui_1", status: "succeeded", amountMinor: "1500" },
      { id: derivedLeg2Id, stripeRefundId: "re_direct_ui_2", status: "pending", amountMinor: "1000" },
    ];
    let tree = renderPartial(halfSettledDirect, [], []);
    hooks.runEffects();
    await settle();
    tree = renderPartial(halfSettledDirect, [], []);

    const returnRowPending = elements(tree).find((el) => el.props["data-testid"] === "refund-leg-receipt-return");
    expect(elements(returnRowPending).filter((el) => el.type === StatusBadge).map((el) => el.props.label)[0]).toBe("Pending at provider");
    expect(elements(tree).some((el) => el.props["data-testid"] === "retry-second-leg")).toBe(false);

    // Medium #5: server recovery with summary status="unknown" and NO refundPlans holds as pending_provider.
    hooks.reset();
    clearCoordinatedRefundIntent("ord-1");
    const unknownSummaryApprovals: import("../../src/lib/refund-exec.ts").OrderApprovalRef[] = [
      {
        id: "apr-ui-unknown-sum",
        action: "cm.payment.refund",
        status: "executed",
        reason: "Split refund with unknown summary",
        params: { idOrNumber: "ord-1", amountMinor: 2500 },
        outcome: {
          ok: true,
          summary: {
            httpStatus: 201,
            resourceKind: "refund",
            hasResourceId: true,
            status: "unknown",
          },
        },
      },
    ];
    const singleVisibleRow = [
      { id: "apr-ui-unknown-sum", stripeRefundId: "re_unk_1", status: "succeeded", amountMinor: "1500" },
    ];
    tree = renderPartial(singleVisibleRow, unknownSummaryApprovals, []);
    hooks.runEffects();
    await settle();
    tree = renderPartial(singleVisibleRow, unknownSummaryApprovals, []);

    expect(elements(tree).some((el) => el.props["data-testid"] === "server-recovery-item-pending_provider")).toBe(true);
    expect(elements(tree).some((el) => el.props["data-testid"] === "server-recovery-item-settled")).toBe(false);
  });

  it.each([
    { label: "2-leg WITH refundPlans", totalLegs: 2, withPlans: true },
    { label: "2-leg WITHOUT refundPlans", totalLegs: 2, withPlans: false },
    { label: "18-leg WITH refundPlans", totalLegs: 18, withPlans: true },
    { label: "18-leg WITHOUT refundPlans", totalLegs: 18, withPlans: false },
  ])(
    "P1-13: $label canonicalizes local->provider ID transitions across check, full reload, and dispatches Step 2 exactly once",
    async ({ totalLegs, withPlans }) => {
      const dialog = await selectBothLegsAndOpenConfirm();
      const requestId = `apr-ui-p113-${totalLegs}-${withPlans ? "plan" : "noplan"}`;

      api.calls.length = 0;
      api.handler = (path, init) => {
        if (path === "/orders/ord-1/refunds") {
          return {
            ok: true,
            status: 202,
            pending: { requestId, reason: "Requires approval", level: 1 },
            error: null,
            requestId,
            data: { status: "pending_approval", requestId, reason: "Requires approval", level: 1 },
          };
        }
        return defaultHandler(path, init);
      };
      await (dialog.onConfirm as () => Promise<void>)();
      await settle();

      const returnKey = api.calls[0]!.idempotencyKey!;
      const baseKey = returnKey.slice(0, -":return".length);
      const localIds = Array.from({ length: totalLegs }, (_, idx) =>
        idx === 0 ? requestId : derivedRefundLegId(requestId, idx),
      );
      const providerIds = Array.from({ length: totalLegs }, (_, idx) => `re_ui_p113_${totalLegs}_${idx + 1}`);
      const halfCount = Math.max(1, Math.floor(totalLegs / 2));

      const localPlans = withPlans
        ? [
            {
              requestId,
              refundIds: localIds,
              legs: localIds.map((id) => ({
                refundId: id,
                provider: "stripe",
                status: "pending",
                amountMinor: "100",
              })),
            },
          ]
        : [];
      const executedApproval = (withProviderDetail: boolean) => ({
        id: requestId,
        action: "cm.payment.refund",
        status: "executed" as const,
        reason: "Requires approval",
        params: { idOrNumber: "ord-1", amountMinor: 2500 },
        outcome: {
          ok: true as const,
          ...(withProviderDetail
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
            : {}),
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

      // Check #1: all legs exist with local IDs only, status="pending".
      const localPendingRows = localIds.map((id) => ({
        id,
        stripeRefundId: null,
        providerRefundId: null,
        status: "pending",
        amountMinor: "100",
      }));
      api.calls.length = 0;
      api.handler = (path, init) => {
        if (path === `/approvals/${requestId}` && init?.method === "GET") {
          return { ok: true, status: 200, pending: null, error: null, requestId: null, data: { approval: executedApproval(false) } };
        }
        if (path === "/orders/ord-1" && init?.method === "GET") {
          return {
            ok: true,
            status: 200,
            pending: null,
            error: null,
            requestId: null,
            data: { refunds: localPendingRows, paymentTransactions: [], ...(withPlans ? { refundPlans: localPlans } : {}) },
          };
        }
        return defaultHandler(path, init);
      };

      let tree = renderPartial();
      await (one(tree, (el) => el.props["data-testid"] === "check-pending-approval", "check #1").onClick as () => Promise<void>)();
      await settle();

      expect(api.calls.filter((c) => c.method === "POST")).toEqual([]);
      expect(loadCoordinatedRefundIntent("ord-1")?.outcome.receipts[0]?.expectedLegCount).toBe(totalLegs);
      expect(loadCoordinatedRefundIntent("ord-1")?.outcome.receipts[0]?.summaryExpectedLegCount).toBe(totalLegs);

      // Check #2: first half of legs acquire provider IDs and succeed; second half still local + pending.
      const partiallyTransitionedRows = localIds.map((id, idx) => ({
        id,
        stripeRefundId: idx < halfCount ? providerIds[idx]! : null,
        providerRefundId: null,
        status: idx < halfCount ? "succeeded" : "pending",
        amountMinor: "100",
      }));
      api.calls.length = 0;
      api.handler = (path, init) => {
        if (path === `/approvals/${requestId}` && init?.method === "GET") {
          return { ok: true, status: 200, pending: null, error: null, requestId: null, data: { approval: executedApproval(!withPlans) } };
        }
        if (path === "/orders/ord-1" && init?.method === "GET") {
          return {
            ok: true,
            status: 200,
            pending: null,
            error: null,
            requestId: null,
            data: { refunds: partiallyTransitionedRows, paymentTransactions: [], ...(withPlans ? { refundPlans: localPlans } : {}) },
          };
        }
        return defaultHandler(path, init);
      };
      tree = renderPartial();
      await (one(tree, (el) => el.props["data-testid"] === "check-pending-refund", "check #2").onClick as () => Promise<void>)();
      await settle();

      expect(api.calls.filter((c) => c.method === "POST")).toEqual([]);
      expect(loadCoordinatedRefundIntent("ord-1")?.outcome.receipts[0]?.summaryExpectedLegCount).toBe(totalLegs);
      if (withPlans) {
        expect(loadCoordinatedRefundIntent("ord-1")?.outcome.receipts[0]?.expectedLegCount).toBe(totalLegs);
      }

      // Full browser reload once ALL totalLegs rows have transitioned to provider IDs and succeeded!
      const allSettledRows = localIds.map((id, idx) => ({
        id,
        stripeRefundId: idx % 2 === 0 ? providerIds[idx]! : null,
        providerRefundId: idx % 2 === 1 ? providerIds[idx]! : null,
        status: "succeeded",
        amountMinor: "100",
      }));
      hooks.reset();
      api.calls.length = 0;
      tree = renderPartial(allSettledRows, [], localPlans);
      hooks.runEffects();
      await settle();
      tree = renderPartial(allSettledRows, [], localPlans);

      const reloadedReturnRow = elements(tree).find((el) => el.props["data-testid"] === "refund-leg-receipt-return");
      expect(elements(reloadedReturnRow).filter((el) => el.type === StatusBadge).map((el) => el.props.label)[0]).toBe("Settled");
      expect(loadCoordinatedRefundIntent("ord-1")?.outcome.receipts[0]?.expectedLegCount).toBe(totalLegs);

      // Continue Step 2 after reload -> executes EXACTLY ONE Step 2 POST with preserved <baseKey>:cancel key!
      api.calls.length = 0;
      api.handler = (path, init) => {
        if (path === "/orders/ord-1/refunds") {
          return {
            ok: true,
            status: 201,
            pending: null,
            error: null,
            requestId: "req-step2-p113-ui",
            data: { refund: { id: "rf_step2_p113_ui", status: "succeeded", amountMinor: 5000, currency: "USD" } },
          };
        }
        return defaultHandler(path, init);
      };
      await (one(tree, (el) => el.props["data-testid"] === "retry-second-leg", "continue step 2").onClick as () => Promise<void>)();
      await settle();

      expect(api.calls.filter((c) => c.method === "POST").map((c) => c.idempotencyKey)).toEqual([`${baseKey}:cancel`]);
      expect(storage.items.has(coordinatedRefundIntentStorageKey("ord-1"))).toBe(false);
      expect(nav.push).toHaveBeenCalledWith("/orders/ord-1");
    },
  );

  it("P1-13: reloading an already-serialized sessionStorage receipt containing both a local ID and its provider alias converges cleanly and dispatches Step 2 once", async () => {
    const requestId = "apr-ui-inflated-alias";
    const leg2Local = derivedRefundLegId(requestId, 1);
    const baseKey = "ui-refund-ord-1-alias-inflated";
    storage.setItem(
      coordinatedRefundIntentStorageKey("ord-1"),
      JSON.stringify({
        version: 1,
        orderId: "ord-1",
        baseKey,
        fingerprint: "fp-alias-inflated",
        requests: [
          {
            legId: "return",
            label: "Step 1: Return fulfilled items",
            idempotencyKey: `${baseKey}:return`,
            amountMinor: 2500,
            body: { transactions: [{ gateway: "stripe", amountMinor: 2500 }], notify: true },
          },
          {
            legId: "cancel",
            label: "Step 2: Cancel unfulfilled items",
            idempotencyKey: `${baseKey}:cancel`,
            amountMinor: 5000,
            body: { transactions: [{ gateway: "stripe", amountMinor: 5000 }], notify: true },
          },
        ],
        outcome: {
          status: "pending_provider",
          baseKey,
          receipts: [
            {
              legId: "return",
              label: "Step 1: Return fulfilled items",
              idempotencyKey: `${baseKey}:return`,
              status: "pending_provider",
              providerStatus: "awaiting_order_record",
              refundId: requestId,
              refundIds: [requestId, "re_inflated_1", leg2Local],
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
    );

    const settledRows = [
      { id: requestId, stripeRefundId: "re_inflated_1", status: "succeeded", amountMinor: "1500" },
      { id: leg2Local, providerRefundId: "bt_inflated_2", status: "succeeded", amountMinor: "1000" },
    ];
    let tree = renderPartial(settledRows);
    hooks.runEffects();
    await settle();
    tree = renderPartial(settledRows);

    const returnRow = elements(tree).find((el) => el.props["data-testid"] === "refund-leg-receipt-return");
    expect(elements(returnRow).filter((el) => el.type === StatusBadge).map((el) => el.props.label)[0]).toBe("Settled");
    expect(loadCoordinatedRefundIntent("ord-1")?.outcome.receipts[0]?.expectedLegCount).toBe(2);

    api.calls.length = 0;
    api.handler = (path, init) => {
      if (path === "/orders/ord-1/refunds") {
        return {
          ok: true,
          status: 201,
          pending: null,
          error: null,
          requestId: "req-step2-healed",
          data: { refund: { id: "rf_step2_healed", status: "succeeded", amountMinor: 5000, currency: "USD" } },
        };
      }
      return defaultHandler(path, init);
    };
    await (one(tree, (el) => el.props["data-testid"] === "retry-second-leg", "continue step 2 after alias heal").onClick as () => Promise<void>)();
    await settle();

    expect(api.calls.filter((c) => c.method === "POST").map((c) => c.idempotencyKey)).toEqual([`${baseKey}:cancel`]);
    expect(nav.push).toHaveBeenCalledWith("/orders/ord-1");
  });
});
