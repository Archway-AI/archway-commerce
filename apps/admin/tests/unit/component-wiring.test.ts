// Wiring of three client components, driven without a DOM: each component is called as a function under stand-in hooks (as in
// platform-form-secrets.test.ts), its effects are run by hand, and the handlers it renders are called the way a click or a keystroke would.
// Covers: a bulk variant edit reaches only the rows the filters show; Order Edit's Discard asks first, names who started a resumed draft and
// stays on the page when the discard fails; the Refund button is off while the quote is for another selection.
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
const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
type Answer = { ok: boolean; status: number; data: unknown; pending: null; error: string | null };
const api = vi.hoisted(() => ({ handler: (() => ({ ok: true, status: 200, data: {}, pending: null, error: null })) as (path: string, init?: { method?: string }) => Answer, calls: [] as string[] }));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: hooks.useState,
  useRef: hooks.useRef,
  useEffect: hooks.useEffect,
  useMemo: (make: () => unknown) => make(),
  useCallback: (fn: unknown) => fn,
}));
vi.mock("../../src/components/record-version.tsx", async (original) => ({
  ...await original<typeof import("../../src/components/record-version.tsx")>(),
  useRecordVersion: hooks.useState,
}));
vi.mock("next/navigation", () => ({ useRouter: () => nav, usePathname: () => "/", useSearchParams: () => new URLSearchParams() }));
vi.mock("../../src/components/governed-notice.tsx", async (original) => ({
  ...await original<typeof import("../../src/components/governed-notice.tsx")>(),
  callAdminApi: async (path: string, init?: { method?: string }) => {
    api.calls.push(`${init?.method ?? "GET"} ${path}`);
    return api.handler(path, init);
  },
}));
vi.mock("../../src/components/use-governed-action.ts", () => ({
  useGovernedAction: () => ({ feedback: null, setFeedback: () => undefined, startOver: null, busy: false, run: vi.fn(), refuse: vi.fn(), unsettled: false }),
}));

import { ProductEditor } from "../../src/app/(admin)/products/product-editor.tsx";
import { EditOrder } from "../../src/app/(admin)/orders/[id]/edit/edit-order.tsx";
import { RefundOrder } from "../../src/app/(admin)/orders/[id]/refund/refund-order.tsx";
import { ConfirmDialog } from "../../src/components/ui/dialog.tsx";
import { RecordVersionProvider } from "../../src/components/record-version.tsx";
import type { CalculatedOrder, VariantDetail } from "../../src/lib/engine-types.ts";

type Props = Record<string, unknown> & { children?: ReactNode };

/** Every element in a tree, through children and every other prop that holds elements (a layout's `main`, a dialog's `description`). */
function elements(node: unknown): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Props>(node)) return [];
  return [node, ...Object.values(node.props).flatMap((value) => (Array.isArray(value) || isValidElement(value) ? elements(value) : []))];
}
const text = (node: unknown): string =>
  typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(text).join("") : isValidElement<Props>(node) ? Children.toArray(node.props.children).map(text).join("") : "";
const one = (tree: ReactNode, match: (el: ReactElement<Props>) => boolean, what: string) => {
  const found = elements(tree).filter(match);
  expect(found, what).toHaveLength(1);
  return found[0]!.props;
};
const labelled = (label: string) => (el: ReactElement<Props>) => el.props["aria-label"] === label;
const withText = (label: string) => (el: ReactElement<Props>) => typeof el.props.onClick === "function" && text(el) === label;
const change = (props: Props, value: string) => typeof props.onCheckedChange === "function" ? props.onCheckedChange(true) : (props.onChange as (e: unknown) => void)({ target: { value, checked: true } });
const click = (props: Props) => (props.onClick as () => unknown)();
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

beforeEach(() => {
  hooks.reset();
  nav.push.mockClear();
  nav.refresh.mockClear();
  api.calls.length = 0;
});
afterEach(() => vi.restoreAllMocks());

describe("shared record versions", () => {
  function render(initialVersion: number, options: { syncOnRefresh?: boolean } = {}) {
    const props = { initialVersion, children: null, ...options };
    hooks.begin();
    RecordVersionProvider(props);
    hooks.begin();
    return RecordVersionProvider(props).props.value;
  }

  it("keeps the product draft version across refreshes and shares versions returned by saves", () => {
    const product = { syncOnRefresh: false };
    expect(render(1, product).version).toBe(1);
    const refreshed = render(2, product);
    expect(refreshed.version).toBe(1);
    refreshed.setVersion(3);
    expect(render(4, product).version).toBe(3);
  });

  it("still takes newer versions from refreshes by default", () => {
    render(1);
    expect(render(2).version).toBe(2);
  });
});

describe("product editor bulk edit after filtering", () => {
  const variant = (id: string, color: string, size: string, sku: string): VariantDetail => ({
    id, title: `${color} / ${size}`, selectedOptions: [{ name: "Color", value: color }, { name: "Size", value: size }], sku, priceMinor: "5000",
    onHand: 5, committed: 0, reserved: 0, available: 5, inventoryPolicy: "deny", inventoryTracked: true, mediaId: null, version: 1,
  });
  const variants = [variant("v1", "Black", "S", "B-S"), variant("v2", "Black", "M", "B-M"), variant("v3", "Cream", "S", "C-S"), variant("v4", "Cream", "M", "C-M")];
  const render = () => {
    hooks.begin();
    return ProductEditor({
      mode: "edit", currency: "USD", categories: [], initialVariants: variants,
      initial: {
        id: "p1", title: "Jacket", handle: "jacket", status: "active", version: 1, media: [],
        options: [
          { id: "o1", name: "Color", position: 0, values: [{ id: "ov1", name: "Black", position: 0 }, { id: "ov2", name: "Cream", position: 1 }] },
          { id: "o2", name: "Size", position: 1, values: [{ id: "ov3", name: "S", position: 0 }, { id: "ov4", name: "M", position: 1 }] },
        ],
      },
    } as Parameters<typeof ProductEditor>[0]);
  };
  const price = (tree: ReactNode, title: string) => one(tree, labelled(`Grid price for ${title}`), `price of ${title}`).children;

  it("selecting all four, filtering to Black and applying a price changes only the two rows shown, and the toolbar counts those two", () => {
    change(one(render(), labelled("Select all variants"), "select all"), "on");
    (one(render(), labelled("Filter by Color"), "color filter").onValueChange as (value: string) => void)("v:Black");
    let tree = render();
    expect(text(one(tree, (el) => el.props.role === "toolbar", "bulk toolbar").children)).toContain("2 selected");
    click(one(tree, withText("Edit prices"), "Edit prices"));
    change(one(render(), labelled("Bulk price"), "bulk price"), "77.00");
    click(one(render(), withText("Apply"), "Apply"));
    (one(render(), labelled("Filter by Color"), "color filter").onValueChange as (value: string) => void)("v:");
    tree = render();
    expect([price(tree, "Black / S"), price(tree, "Black / M"), price(tree, "Cream / S"), price(tree, "Cream / M")]).toEqual(["$77.00", "$77.00", "$50.00", "$50.00"]);
  });
});

describe("order edit Discard", () => {
  const draft: CalculatedOrder = {
    id: "s1", orderId: "o1", orderNumber: 1001, status: "open", currency: "USD", by: "Ann Lee", lines: [],
    totals: { subtotalMinor: "0", discountMinor: "0", shippingMinor: "0", taxMinor: "0", totalMinor: "0", previousTotalMinor: "0", differenceMinor: "0", paidMinor: "0", balanceMinor: "0" },
    balance: { kind: "settled", amountMinor: "0" },
  };
  let discardAnswer: { ok: boolean; error: string | null };
  beforeEach(() => {
    discardAnswer = { ok: true, error: null };
    api.handler = (path) => {
      if (path === "/orders/o1/edit-sessions") return { ok: true, status: 200, data: { calculatedOrders: [draft] }, pending: null, error: null };
      if (path === "/edit-sessions/s1/discard") return { ...discardAnswer, status: discardAnswer.ok ? 200 : 409, data: discardAnswer.ok ? {} : null, pending: null };
      return { ok: true, status: 200, data: { products: [] }, pending: null, error: null };
    };
  });
  const render = () => {
    hooks.begin();
    return EditOrder({ orderId: "o1", orderNumber: 1001, currency: "USD", email: "a@example.com", cancelled: false });
  };
  const dialog = (tree: ReactNode) => one(tree, (el) => el.type === ConfirmDialog && el.props.confirmLabel === "Discard draft", "discard confirmation");
  const discardCalls = () => api.calls.filter((c) => c.endsWith("/discard"));

  async function resumeAndAskToDiscard() {
    render();
    hooks.runEffects();
    await settle();
    click(one(render(), withText("Discard"), "Discard button"));
    return render();
  }

  it("names the selected way to collect an outstanding balance", async () => {
    const read = api.handler;
    api.handler = path => path.endsWith("/edit-sessions")
      ? { ...read(path), data: { calculatedOrders: [{ ...draft, balance: { kind: "owed", amountMinor: "400" } }] } }
      : read(path);
    render();
    hooks.runEffects();
    await settle();
    expect(one(render(), el => el.type === "span" && text(el) === "Creates a payment link. Send it separately.", "link")).toBeDefined();
    change(one(render(), el => typeof el.props.onCheckedChange === "function", "notify"), "");
    click(one(render(), withText("Update order"), "email order update"));
    const confirmation = one(render(), el => el.type === ConfirmDialog && el.props.open === true, "email confirmation");
    expect(confirmation.confirmLabel).toBe("Update order");
    expect(confirmation.description).toContain("Send the payment link separately");
    (confirmation.onOpenChange as (open: boolean) => void)(false);
    const select = one(render(), labelled("Collect the balance"), "collect choice");
    (select.onValueChange as (value: string) => void)("later");
    expect(one(render(), el => el.type === "span" && text(el) === "Collect the balance later.", "deferred balance")).toBeDefined();
  });

  it("names the email recipient before updating an order", async () => {
    render();
    hooks.runEffects();
    await settle();
    expect(one(render(), withText("Update order"), "settled order")).toBeDefined();
    change(one(render(), el => typeof el.props.onCheckedChange === "function", "notify"), "");
    click(one(render(), withText("Update order"), "email order update"));
    const confirm = one(render(), el => el.type === ConfirmDialog && el.props.open === true, "email confirmation");
    expect(confirm.description).toContain("a@example.com");
    expect(api.calls.some(call => call.endsWith("/commit"))).toBe(false);
  });

  it("asks before deleting the resumed draft and names who started it", async () => {
    const tree = await resumeAndAskToDiscard();
    expect(discardCalls()).toEqual([]);
    expect(dialog(tree).open).toBe(true);
    expect(dialog(tree).description).toContain("Ann Lee");
    (dialog(tree).onOpenChange as (open: boolean) => void)(false);
    expect(dialog(render()).open).toBe(false);
    expect(discardCalls()).toEqual([]);
  });

  it("deletes the draft and goes back to the order once confirmed", async () => {
    const tree = await resumeAndAskToDiscard();
    (dialog(tree).onConfirm as () => void)();
    await settle();
    expect(discardCalls()).toEqual(["POST /edit-sessions/s1/discard"]);
    expect(nav.push).toHaveBeenCalledWith("/orders/o1");
  });

  it("stays on the page when the discard is refused", async () => {
    discardAnswer = { ok: false, error: "Discard refused" };
    const tree = await resumeAndAskToDiscard();
    (dialog(tree).onConfirm as () => void)();
    await settle();
    expect(discardCalls()).toEqual(["POST /edit-sessions/s1/discard"]);
    expect(nav.push).not.toHaveBeenCalled();
    expect(dialog(render()).open).toBe(false);
  });
});

describe("refund button and the quote", () => {
  beforeEach(() => {
    api.handler = () => ({
      ok: true, status: 200, pending: null, error: null,
      data: { suggestedRefund: {
        amountMinor: "0", subtotalMinor: "0", totalTaxMinor: "0", maximumRefundableMinor: "5000", shipping: { amountMinor: "0", maximumRefundableMinor: "0" },
        suggestedTransactions: [{ gateway: "stripe", amountMinor: "2500", maximumRefundableMinor: "5000" }],
      } },
    });
  });
  const render = () => {
    hooks.begin();
    return RefundOrder({
      orderId: "o1", orderNumber: 1001, currency: "USD", email: "a@example.com", refundableMinor: 5000, locations: [],
      lines: [{ id: "l1", productTitle: "Tee", variantTitle: "Default Title", sku: null, quantity: 2, fulfilledQuantity: 0, refundedQuantity: 0, unitPriceMinor: "2500", discountMinor: "0" }],
    });
  };
  const refundButton = (tree: ReactNode) => one(tree, (el) => el.props["data-archway-action"] === "cm.payment.refund", "Refund button");

  it("is on for a quote of the current selection and off once the selection changes before the new quote arrives", async () => {
    render();
    hooks.runEffects();
    await settle();
    const quoted = render();
    expect(refundButton(quoted).disabled).toBe(false);
    change(one(quoted, labelled("Quantity of Tee to refund"), "quantity"), "1");
    expect(refundButton(render()).disabled).toBe(true);
  });
});
