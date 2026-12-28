import { blankGroup } from "../../src/lib/selling-plan-form.ts";
// Two client components driven without a DOM, as component-wiring.test.ts does: each is called as a function under stand-in hooks and the handlers it
// renders are called the way a click or a keystroke would. Covers the selling plan form sending a pre-order body, and the order's payment schedule
// card showing what is left and charging it through the governed write.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => {
  const slots: unknown[] = [];
  let cursor = 0;
  return {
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
      return slots[i];
    },
    useEffect() {},
  };
});
const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
type Answer = { ok: boolean; status: number; data: unknown; pending: unknown; error: string | null; requestId: string | null };
const api = vi.hoisted(() => ({
  handler: (() => ({ ok: true, status: 200, data: {}, pending: null, error: null, requestId: null })) as (path: string, init?: { method?: string; body?: unknown }) => Answer,
  calls: [] as { path: string; method: string; body?: unknown; idempotencyKey?: string }[],
}));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: hooks.useState,
  useRef: hooks.useRef,
  useEffect: hooks.useEffect,
  useMemo: (make: () => unknown) => make(),
  useCallback: (fn: unknown) => fn,
}));
vi.mock("next/navigation", () => ({ useRouter: () => nav, usePathname: () => "/", useSearchParams: () => new URLSearchParams() }));
vi.mock("../../src/components/governed-notice.tsx", async (original) => ({
  ...await original<typeof import("../../src/components/governed-notice.tsx")>(),
  callAdminApi: async (path: string, init?: { method?: string; body?: unknown; idempotencyKey?: string }) => {
    api.calls.push({ path, method: init?.method ?? "GET", body: init?.body, ...(init?.idempotencyKey ? { idempotencyKey: init.idempotencyKey } : {}) });
    return api.handler(path, init);
  },
}));
// The real hook is covered by its own tests; here it stands in as the thing that mints the key and hands it to the call.
vi.mock("../../src/components/use-governed-action.ts", () => ({
  useGovernedAction: () => ({
    feedback: null,
    setFeedback: () => undefined,
    startOver: null,
    busy: false,
    refuse: vi.fn(),
    unsettled: false,
    run: async (spec: { call: (key: string) => Promise<Answer> }) => {
      const answer = await spec.call("ui-collect-balance-key");
      return { outcome: { kind: "done" as const }, answer };
    },
  }),
}));

import { SellingPlanGroupForm } from "../../src/app/(admin)/subscriptions/subscription-actions.tsx";
import { PaymentSchedules, collectMessage, nextToCollect } from "../../src/app/(admin)/orders/[id]/payment-schedules.tsx";
import type { PaymentScheduleView } from "../../src/lib/engine-types.ts";

type Props = Record<string, unknown> & { children?: ReactNode };

/** Every element in a tree, through children and every other prop that holds elements. */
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
const field = (label: string) => (el: ReactElement<Props>) => el.props["aria-label"] === label;
const select = (label: string) => (el: ReactElement<Props>) => el.props.ariaLabel === label;
const withText = (label: string) => (el: ReactElement<Props>) => typeof el.props.onClick === "function" && text(el) === label;
const type = (props: Props, value: string) => (props.onChange as (e: unknown) => void)({ target: { value } });
const choose = (props: Props, value: string) => (props.onValueChange as (v: string) => void)(value);
const submit = (tree: ReactNode) => (one(tree, (el) => typeof el.props.onSubmit === "function", "the form").onSubmit as (e: unknown) => unknown)({ preventDefault() {} });
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

beforeEach(() => {
  hooks.reset();
  nav.refresh.mockClear();
  api.calls.length = 0;
  api.handler = () => ({ ok: true, status: 200, data: {}, pending: null, error: null, requestId: null });
});
afterEach(() => vi.restoreAllMocks());

describe("the selling plan group form", () => {
  const render = (props: Parameters<typeof SellingPlanGroupForm>[0]) => {
    hooks.begin();
    return SellingPlanGroupForm(props);
  };

  it("keeps More open while clearing a saved app name", () => {
    const props = { currency: "USD", edit: { id: "g", version: 1, planId: "p", initial: { ...blankGroup(), appName: "Subscriptions" } } };
    const more = () => one(render(props), el => el.props.summary === "More", "plan options");
    expect(more().open).toBe(true);
    type(one(render(props), field("App name"), "app name"), "");
    expect(more().open).toBe(true);
    expect(one(render(props), field("App name"), "app name").value).toBe("");
  });

  it("hides the interval and the trial once a pre-order is chosen, and asks for the deposit and the two triggers instead", () => {
    const props = { currency: "USD" };
    expect(elements(render(props)).filter(select("Billing interval"))).toHaveLength(1);
    choose(one(render(props), select("Type"), "the plan type"), "PRE_ORDER");
    const tree = render(props);
    for (const gone of ["Billing interval"]) expect(elements(tree).filter(select(gone)), gone).toHaveLength(0);
    expect(elements(tree).filter(field("Trial days"))).toHaveLength(0);
    for (const shown of ["Deposit", "Balance due", "Fulfillment"]) expect(elements(tree).filter(select(shown)), shown).toHaveLength(1);
    expect(elements(tree).filter(field("Deposit (%)"))).toHaveLength(1);
  });

  it("sends the pre-order body to POST /selling-plan-groups", async () => {
    const props = { currency: "USD" };
    type(one(render(props), field("Group name"), "group name"), "Spring drop");
    choose(one(render(props), select("Type"), "plan type"), "PRE_ORDER");
    type(one(render(props), field("Plan name"), "plan name"), "Pre-order");
    type(one(render(props), field("Option shown to customer"), "option"), "Ships in March");
    type(one(render(props), field("Deposit (%)"), "deposit"), "25");
    choose(one(render(props), select("Balance due"), "remaining balance"), "EXACT_TIME");
    type(one(render(props), field("Balance charged on"), "balance date"), "2027-03-01");
    choose(one(render(props), select("Fulfillment"), "fulfillment"), "EXACT_TIME");
    type(one(render(props), field("Ships on"), "ship date"), "2027-03-01");
    submit(render(props));
    await settle();

    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]).toMatchObject({ path: "/selling-plan-groups", method: "POST" });
    expect(api.calls[0]!.body).toEqual({
      name: "Spring drop",
      options: ["Delivery date"],
      plans: [{
        name: "Pre-order",
        category: "PRE_ORDER",
        options: ["Ships in March"],
        adjustment: { type: "none", value: 0 },
        billing: { checkoutCharge: { type: "PERCENTAGE", value: 2500 }, remainingBalanceChargeTrigger: "EXACT_TIME", remainingBalanceChargeExactTime: "2027-03-01T00:00:00.000Z" },
        delivery: { fulfillmentTrigger: "EXACT_TIME", fulfillmentExactTime: "2027-03-01T00:00:00.000Z" },
      }],
    });
    expect(nav.refresh).toHaveBeenCalled();
  });

  it("sends an edit as a PATCH on the group with the version the page read, and asks for a day count after checkout", async () => {
    const props = {
      currency: "USD",
      edit: {
        id: "01950000-0000-7000-8000-000000000001",
        version: 4,
        planId: "01950000-0000-7000-8000-00000000000a",
        initial: {
          name: "Trials", appName: "",
          plan: {
            category: "TRY_BEFORE_YOU_BUY" as const, name: "Try it", option: "14 day trial", description: null,
            interval: "MONTH" as const, discountPercent: "0", trialDays: "",
            depositKind: "PRICE" as const, depositPercent: "25", depositAmount: "0",
            remainder: "TIME_AFTER_CHECKOUT" as const, remainderDate: "", remainderDays: "14",
            fulfillment: "ASAP" as const, fulfillmentDate: "",
          },
        },
      },
    };
    type(one(render(props), field("Days after checkout"), "day count"), "21");
    submit(render(props));
    await settle();

    expect(api.calls[0]).toMatchObject({ path: "/selling-plan-groups/01950000-0000-7000-8000-000000000001", method: "PATCH" });
    expect(api.calls[0]!.body).toMatchObject({
      name: "Trials",
      expectedVersion: 4,
      plans: [{
        id: "01950000-0000-7000-8000-00000000000a",
        category: "TRY_BEFORE_YOU_BUY",
        billing: { checkoutCharge: { type: "PRICE", value: 0 }, remainingBalanceChargeTrigger: "TIME_AFTER_CHECKOUT", remainingBalanceChargeAfterDays: 21 },
        delivery: { fulfillmentTrigger: "ASAP" },
      }],
    });
  });

  it("says what to fix and sends nothing when a deferred plan has no date", async () => {
    const props = { currency: "USD" };
    type(one(render(props), field("Group name"), "group name"), "Spring drop");
    choose(one(render(props), select("Type"), "plan type"), "PRE_ORDER");
    submit(render(props));
    await settle();
    expect(api.calls).toHaveLength(0);
    const notice = elements(render(props)).map((el) => el.props.feedback).find(Boolean) as { kind: string; message: string } | undefined;
    expect(notice).toMatchObject({ kind: "error" });
    expect(notice?.message).toMatch(/remaining balance/i);
  });
});

describe("the order's payment schedule card", () => {
  const schedule = (over: Partial<PaymentScheduleView> = {}): PaymentScheduleView => ({
    id: "01950000-0000-7000-8000-0000000000s1", paymentTermsType: "FIXED", amountMinor: "7500", currency: "USD",
    dueAt: "2027-03-01T00:00:00.000Z", status: "pending", attemptCount: 0, lastError: null, paymentUrl: null, paidAt: null,
    createdAt: "2026-12-01T00:00:00.000Z", ...over,
  });
  const props = (over: Partial<Parameters<typeof PaymentSchedules>[0]> = {}) => ({
    orderId: "01950000-0000-7000-8000-00000000or01", currency: "USD", remainingBalanceMinor: "7500",
    schedules: [schedule()], timeZone: "UTC", readOnly: false, ...over,
  });
  const render = (p: Parameters<typeof PaymentSchedules>[0]) => {
    hooks.begin();
    return PaymentSchedules(p);
  };

  it("shows the remaining balance and a row for each instalment with its amount, due date, attempts, error and link", () => {
    const tree = render(props({
      remainingBalanceMinor: "15000",
      schedules: [
        schedule({ id: "s1", amountMinor: "7500", status: "paid", paidAt: "2027-01-05T00:00:00.000Z", paymentUrl: "https://pay.example/s1" }),
        schedule({ id: "s2", amountMinor: "7500", status: "overdue", attemptCount: 2, lastError: "Your card was declined.", paymentUrl: "https://pay.example/s2" }),
      ],
    }));
    const rows = elements(tree).filter((el) => el.props["data-testid"] === "payment-schedule-row");
    expect(rows).toHaveLength(2);
    expect(text(one(tree, (el) => el.props["data-testid"] === "remaining-balance", "remaining balance").children)).toBe("$150.00");
    const badge = (row: ReactElement<Props>) => elements(row).map((el) => el.props.label).find((l) => typeof l === "string");
    const second = text(rows[1]);
    expect(second).toContain("$75.00");
    expect(second).toContain("1 Mar 2027, 0:00");
    expect(second).toContain("2 attempts");
    expect(second).toContain("Your card was declined.");
    expect(second).toContain("https://pay.example/s2");
    expect(second).not.toContain("Copy payment link");
    expect(text(tree)).toContain("Copy payment link");
    expect(text(tree)).not.toContain("https://pay.example/s1");
    expect(text(rows[0])).not.toContain("Copy payment link");
    expect(badge(rows[1]!)).toBe("Overdue");
    expect(badge(rows[0]!)).toBe("Paid");
    // A paid (or cancelled) instalment's link is closed: it is not offered to the customer.
    expect(text(rows[0])).not.toContain("https://pay.example/s1");
  });

  it("posts collect-balance for the first instalment still to take, with the key the governed hook minted", async () => {
    api.handler = () => ({ ok: true, status: 200, data: { outcome: "paid", paymentUrl: null }, pending: null, error: null, requestId: null });
    const p = props({ schedules: [schedule({ id: "s1", status: "paid" }), schedule({ id: "s2", status: "pending" })] });
    (one(render(p), withText("Collect remaining balance"), "the collect button").onClick as () => void)();
    await settle();
    expect(api.calls).toEqual([{
      path: "/orders/01950000-0000-7000-8000-00000000or01/collect-balance",
      method: "POST",
      body: { scheduleId: "s2" },
      idempotencyKey: "ui-collect-balance-key",
    }]);
    expect(nav.refresh).toHaveBeenCalled();
  });

  it("offers nothing to press when the order is read-only, when nothing is left to take, or when every instalment is settled", () => {
    const button = (p: Parameters<typeof PaymentSchedules>[0]) => elements(render(p)).filter(withText("Collect remaining balance"));
    expect(button(props({ readOnly: true }))).toHaveLength(0);
    expect(button(props({ remainingBalanceMinor: "0" }))).toHaveLength(0);
    expect(button(props({ schedules: [schedule({ status: "paid" })] }))).toHaveLength(0);
    expect(button(props())).toHaveLength(1);
  });

  it("tells the merchant which answer the charge got and shows a processing notice in neutral tone", () => {
    expect(nextToCollect([schedule({ id: "a", status: "cancelled" }), schedule({ id: "b", status: "overdue" })])?.id).toBe("b");
    expect(nextToCollect([schedule({ status: "paid" })])).toBeNull();
    expect(collectMessage("paid", "$75.00")).toEqual({ kind: "ok", message: "$75.00 collected." });
    expect(collectMessage("processing", "$75.00")).toEqual({ kind: "ok", message: "$75.00 is processing with Stripe. It will be recorded once settled." });
    expect(collectMessage("declined", "$75.00").kind).toBe("error");
    expect(collectMessage("requires_action", "$75.00").kind).toBe("action");

    const tree = render(props({
      schedules: [schedule({ id: "s-proc", status: "pending", lastError: "The payment is processing" })],
    }));
    const note = one(tree, (el) => el.type === "p" && text(el) === "The payment is processing", "processing note");
    expect(String(note.className ?? "")).not.toContain("text-danger");
    expect(note.role).toBe("status");
  });
});
