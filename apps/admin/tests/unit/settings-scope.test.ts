import { expect, it } from "vitest";
import { menuScope } from "../../src/lib/settings-scope.ts";

// Organization contains Organization, Users and Billing. The store menu starts with Plan.
it("puts Billing under the Organization group, with the other organization pages", () => {
  for (const id of ["organization", "users", "payouts", "partner-billing", "billing", "approvals"]) expect(menuScope(id, "parity"), id).toBe("organization");
});

it("keeps Plan and the store pages under the store, and the Archway Commerce pages on the platform", () => {
  for (const id of ["plan", "general", "payments", "locations", "languages"]) expect(menuScope(id, "parity"), id).toBe("store");
  expect(menuScope("hosting", "platform")).toBe("platform");
});
