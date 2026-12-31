import { expect, it } from "vitest";
import { agentAmount, agentLimit } from "../../src/app/(admin)/settings/archway/[page]/agent-amount.ts";

it("round trips agent limits in shop currency without losing digits", () => {
  for (const [currency, amount, minor] of [["GBP", "500.00", "50000"], ["JPY", "79", "79"], ["USD", "9007199254740991.09", "900719925474099109"]] as const) {
    expect(agentAmount(minor, currency)).toBe(amount);
    expect(agentLimit(amount, currency)).toBe(minor);
  }
  expect(agentLimit("0.00", "USD")).toBeNull();
  expect(agentLimit("1.01", "JPY")).toBeNull();
  expect(agentLimit("1.001", "EUR")).toBeNull();
  expect(agentLimit("", "GBP")).toBe("");
});
