// The selling plan group form's bodies, one category at a time: the subscription body the engine has always taken, and the deferred bodies
// POST/PATCH /selling-plan-groups take for a pre-order or a try-before-you-buy plan (deposit at checkout, the rest charged later).
import { describe, expect, it } from "vitest";
import type { DeferredPlanView, SellingPlanGroupView, SellingPlanView } from "../../src/lib/engine-types.ts";
import {
  blankGroup,
  blankPlan,
  createBody,
  editablePlan,
  groupFormFrom,
  isoFromDay,
  planBody,
  planFormFrom,
  planSummary,
  updateBody,
  type GroupForm,
  type PlanCategory,
  type PlanForm,
} from "../../src/lib/selling-plan-form.ts";

const plan = (category: PlanCategory, over: Partial<PlanForm> = {}): PlanForm => ({ ...blankPlan(category), ...over });
const group = (over: Partial<GroupForm>): GroupForm => ({ ...blankGroup(), name: "Subscribe & Save", ...over });
const built = <T>(result: { body: T } | { problem: string }): T => {
  if ("problem" in result) throw new Error(`expected a body, got: ${result.problem}`);
  return result.body;
};
const problem = (result: { body: unknown } | { problem: string }): string => ("problem" in result ? result.problem : "");

describe("the plan body each category serializes to", () => {
  it("a pre-order charges a share of the price at checkout and names the day the balance is taken and the day it ships", () => {
    const body = planBody(plan("PRE_ORDER", {
      name: "Pre-order", option: "Ships in March", depositKind: "PERCENTAGE", depositPercent: "25",
      remainder: "EXACT_TIME", remainderDate: "2027-03-01", fulfillment: "EXACT_TIME", fulfillmentDate: "2027-03-01",
    }), "USD");
    expect(built(body)).toEqual({
      name: "Pre-order",
      category: "PRE_ORDER",
      options: ["Ships in March"],
      adjustment: { type: "none", value: 0 },
      billing: {
        checkoutCharge: { type: "PERCENTAGE", value: 2500 },
        remainingBalanceChargeTrigger: "EXACT_TIME",
        remainingBalanceChargeExactTime: "2027-03-01T00:00:00.000Z",
      },
      delivery: { fulfillmentTrigger: "EXACT_TIME", fulfillmentExactTime: "2027-03-01T00:00:00.000Z" },
    });
  });

  it("try before you buy takes nothing at checkout, charges the balance a number of days later and ships at once", () => {
    const body = planBody(plan("TRY_BEFORE_YOU_BUY", {
      name: "Try before you buy", option: "14 day trial", depositKind: "PRICE", depositAmount: "0",
      remainder: "TIME_AFTER_CHECKOUT", remainderDays: "14", fulfillment: "ASAP",
    }), "USD");
    expect(built(body)).toEqual({
      name: "Try before you buy",
      category: "TRY_BEFORE_YOU_BUY",
      options: ["14 day trial"],
      adjustment: { type: "none", value: 0 },
      billing: {
        checkoutCharge: { type: "PRICE", value: 0 },
        remainingBalanceChargeTrigger: "TIME_AFTER_CHECKOUT",
        remainingBalanceChargeAfterDays: 14,
      },
      delivery: { fulfillmentTrigger: "ASAP" },
    });
  });

  it("a fixed deposit is minor units of the shop's currency, and a fulfillment date the plan does not use is left out", () => {
    const body = built(planBody(plan("PRE_ORDER", {
      name: "Deposit now", depositKind: "PRICE", depositAmount: "20.50",
      remainder: "TIME_AFTER_CHECKOUT", remainderDays: "30", fulfillment: "UNKNOWN",
    }), "USD")) as { billing: { checkoutCharge: unknown }; delivery: unknown };
    expect(body.billing.checkoutCharge).toEqual({ type: "PRICE", value: 2050 });
    expect(body.delivery).toEqual({ fulfillmentTrigger: "UNKNOWN" });
  });

  it("no remaining balance charges the whole price at checkout, whatever the deposit fields hold", () => {
    const body = built(planBody(plan("PRE_ORDER", {
      depositKind: "PERCENTAGE", depositPercent: "25", remainder: "NO_REMAINING_BALANCE", fulfillment: "ASAP",
    }), "USD")) as { billing: { checkoutCharge: unknown; remainingBalanceChargeTrigger: string } };
    expect(body.billing.checkoutCharge).toEqual({ type: "PERCENTAGE", value: 10_000 });
    expect(body.billing.remainingBalanceChargeTrigger).toBe("NO_REMAINING_BALANCE");
  });

  it("a subscription plan keeps the interval body, with no category, checkout charge or trigger", () => {
    const body = built(planBody(plan("SUBSCRIPTION", { name: "Monthly delivery", interval: "MONTH", discountPercent: "10", trialDays: "7" }), "USD"));
    expect(body).toEqual({
      name: "Monthly delivery",
      options: ["Monthly delivery"],
      billing: { interval: "MONTH", intervalCount: 1 },
      adjustment: { type: "percentage", value: 10 },
      trialDays: 7,
    });
  });

  it("a blank option value falls back to the plan name, as the subscription form has always sent it", () => {
    expect(built(planBody(plan("SUBSCRIPTION", { name: "Weekly box", option: "" }), "USD"))).toMatchObject({ options: ["Weekly box"] });
  });
});

describe("what the form refuses to send", () => {
  it("names the field to fix instead of sending an incomplete deferred plan", () => {
    expect(problem(planBody(plan("PRE_ORDER", { remainder: "EXACT_TIME", remainderDate: "" }), "USD"))).toMatch(/remaining balance/i);
    expect(problem(planBody(plan("PRE_ORDER", { remainder: "EXACT_TIME", remainderDate: "2027-02-31" }), "USD"))).toMatch(/remaining balance/i);
    expect(problem(planBody(plan("PRE_ORDER", { remainder: "TIME_AFTER_CHECKOUT", remainderDays: "0" }), "USD"))).toMatch(/between 1 and 365/);
    expect(problem(planBody(plan("PRE_ORDER", { remainder: "TIME_AFTER_CHECKOUT", remainderDays: "400" }), "USD"))).toMatch(/between 1 and 365/);
    expect(problem(planBody(plan("PRE_ORDER", { depositPercent: "120", remainder: "EXACT_TIME", remainderDate: "2027-03-01", fulfillment: "ASAP" }), "USD"))).toMatch(/0% and 100%/);
    expect(problem(planBody(plan("PRE_ORDER", { remainder: "NO_REMAINING_BALANCE", fulfillment: "EXACT_TIME", fulfillmentDate: "" }), "USD"))).toMatch(/fulfilled/i);
    expect(problem(planBody(plan("PRE_ORDER", { name: " " }), "USD"))).toMatch(/plan name/i);
    expect(problem(createBody(group({ name: " " }), "USD"))).toMatch(/group name/i);
  });

  it("reads a date as the start of that day in UTC, so the body does not change with the reader's time zone", () => {
    expect(isoFromDay("2027-03-01")).toBe("2027-03-01T00:00:00.000Z");
    expect(isoFromDay("2027-02-31")).toBeNull();
    expect(isoFromDay("not a day")).toBeNull();
  });
});

describe("the group bodies", () => {
  it("creates a group whose option name matches the category and holds the one plan", () => {
    const body = built(createBody(group({ name: "Spring drop", appName: "archway-preorders", plan: plan("PRE_ORDER", { name: "Pre-order", remainder: "NO_REMAINING_BALANCE", fulfillment: "ASAP" }) }), "USD"));
    expect(body).toMatchObject({ name: "Spring drop", appName: "archway-preorders", options: ["Delivery date"] });
    expect((body as { plans: unknown[] }).plans).toHaveLength(1);
  });

  it("an edit sends the version the page read and the plan's own id, so the engine keeps the plan instead of replacing it", () => {
    const body = built(updateBody(
      group({ name: "Spring drop", plan: plan("PRE_ORDER", { remainder: "TIME_AFTER_CHECKOUT", remainderDays: "7", fulfillment: "ASAP" }) }),
      "USD",
      { id: "01950000-0000-7000-8000-000000000001", version: 3, planId: "01950000-0000-7000-8000-00000000000a" },
    )) as { expectedVersion: number; plans: { id: string }[] };
    expect(body.expectedVersion).toBe(3);
    expect(body.plans[0]!.id).toBe("01950000-0000-7000-8000-00000000000a");
  });

  it("leaves productIds and variantIds out, which is what keeps the products already attached to the group", () => {
    const body = built(updateBody(group({ plan: plan("SUBSCRIPTION") }), "USD", { id: "g", version: 1, planId: "p" }));
    expect(body).not.toHaveProperty("productIds");
    expect(body).not.toHaveProperty("variantIds");
  });
});

describe("a stored group read back into the form", () => {
  const deferred: DeferredPlanView = {
    id: "01950000-0000-7000-8000-00000000000a", name: "Pre-order", description: null, options: ["Ships in March"], position: 0,
    category: "PRE_ORDER", adjustment: { type: "none", value: 0 }, version: 2,
    billing: {
      checkoutCharge: { type: "PERCENTAGE", value: 2500 },
      remainingBalanceChargeTrigger: "EXACT_TIME",
      remainingBalanceChargeExactTime: "2027-03-01T00:00:00.000Z",
      remainingBalanceChargeAfterDays: null,
    },
    delivery: { fulfillmentTrigger: "EXACT_TIME", fulfillmentExactTime: "2027-03-01T00:00:00.000Z" },
  };

  it("round-trips a deferred plan: what the engine gave back serializes to the same body again", () => {
    const form = planFormFrom(deferred, "USD");
    expect(form).toMatchObject({ category: "PRE_ORDER", depositKind: "PERCENTAGE", depositPercent: "25", remainder: "EXACT_TIME", remainderDate: "2027-03-01", fulfillment: "EXACT_TIME", fulfillmentDate: "2027-03-01" });
    expect(built(planBody(form, "USD", deferred.id))).toEqual({
      id: deferred.id,
      name: "Pre-order",
      category: "PRE_ORDER",
      options: ["Ships in March"],
      adjustment: { type: "none", value: 0 },
      billing: {
        checkoutCharge: { type: "PERCENTAGE", value: 2500 },
        remainingBalanceChargeTrigger: "EXACT_TIME",
        remainingBalanceChargeExactTime: "2027-03-01T00:00:00.000Z",
      },
      delivery: { fulfillmentTrigger: "EXACT_TIME", fulfillmentExactTime: "2027-03-01T00:00:00.000Z" },
    });
  });

  it("keeps a description this form never shows, so saving a plan does not wipe it", () => {
    const form = planFormFrom({ ...deferred, description: "Ships from the March run" }, "USD");
    expect(built(planBody(form, "USD", deferred.id))).toMatchObject({ description: "Ships from the March run" });
  });

  it("offers an edit for a group with one plan and not for a group with several, which a save would delete", () => {
    const groupOf = (plans: SellingPlanView[]) => ({ plans }) as SellingPlanGroupView;
    expect(editablePlan(groupOf([deferred]))?.id).toBe(deferred.id);
    expect(editablePlan(groupOf([deferred, { ...deferred, id: "second", name: "Second" }]))).toBeNull();
    expect(editablePlan(groupOf([]))).toBeNull();
  });

  it("fills the group form from the group and the plan it edits", () => {
    expect(groupFormFrom({ name: "Spring drop", appName: null }, deferred, "USD")).toMatchObject({ name: "Spring drop", appName: "", plan: { category: "PRE_ORDER" } });
  });
});

describe("what the group list says about a plan", () => {
  const day = (iso: string) => iso.slice(0, 10);
  const subscription: SellingPlanView = {
    id: "p1", name: "Monthly", description: null, options: ["Monthly"], adjustment: { type: "percentage", value: 10 }, version: 1,
    billing: { interval: "MONTH", intervalCount: 1 }, delivery: { interval: "MONTH", intervalCount: 1 },
  };
  const preorder: DeferredPlanView = {
    id: "p2", name: "Pre-order", description: null, options: ["March"], category: "PRE_ORDER", adjustment: { type: "none", value: 0 }, version: 1,
    billing: { checkoutCharge: { type: "PERCENTAGE", value: 2500 }, remainingBalanceChargeTrigger: "EXACT_TIME", remainingBalanceChargeExactTime: "2027-03-01T00:00:00.000Z", remainingBalanceChargeAfterDays: null },
    delivery: { fulfillmentTrigger: "EXACT_TIME", fulfillmentExactTime: "2027-03-01T00:00:00.000Z" },
  };

  it("names the category, then the cadence of a subscription or the deposit terms of a deferred plan", () => {
    expect(planSummary(subscription, "USD", day)).toBe("Subscription · every 1 month · 10% off");
    expect(planSummary(preorder, "USD", day)).toBe("Pre-order · 25% deposit · balance 2027-03-01 · ships 2027-03-01");
    const tryFirst: DeferredPlanView = {
      ...preorder, category: "TRY_BEFORE_YOU_BUY",
      billing: { checkoutCharge: { type: "PRICE", value: 0 }, remainingBalanceChargeTrigger: "TIME_AFTER_CHECKOUT", remainingBalanceChargeExactTime: null, remainingBalanceChargeAfterDays: 14 },
      delivery: { fulfillmentTrigger: "ASAP", fulfillmentExactTime: null },
    };
    expect(planSummary(tryFirst, "USD", day))
      .toBe("Try before you buy · No deposit · balance 14 days after checkout · ships as soon as possible");
    const paidInFull: DeferredPlanView = {
      ...preorder,
      billing: { ...preorder.billing, checkoutCharge: { type: "PERCENTAGE", value: 10_000 }, remainingBalanceChargeTrigger: "NO_REMAINING_BALANCE" },
    };
    expect(planSummary(paidInFull, "USD", day)).toBe("Pre-order · Paid in full at checkout · ships 2027-03-01");
  });
});
