import { expect, it } from "vitest";
import { trafficProblem, variantOptions, type Content } from "../../src/app/(admin)/settings/checkout/theme/checkout-blocks.ts";

it("accepts only positive whole shares totalling 100", () => {
  const check = (...shares: number[]) => trafficProblem(shares.map(weight => ({ weight })));
  expect(check(40, 40, 20)).toBeNull();
  expect(check(0, 100)).toBeTruthy();
  expect(check(49.5, 50.5)).toBeTruthy();
  expect(check(70, 40)).toContain("110%");
});

it("names experiment versions by their content and distinguishes duplicate titles", () => {
  const trust: Content = { type: "trust_grid", columns: 1, items: [{ icon: "truck", title: "Return information", subtitle: "" }] };
  expect(variantOptions([trust, { type: "control_holdout" }])).toEqual([
    { value: "0", label: "Return information" },
    { value: "1", label: "Show nothing" },
  ]);
  expect(variantOptions([trust, trust]).map(item => item.label)).toEqual(["Return information (1)", "Return information (2)"]);
});
