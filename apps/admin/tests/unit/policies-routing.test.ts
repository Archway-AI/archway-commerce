import { describe, expect, it } from "vitest";
import {
  WRITTEN_POLICIES,
  policyFromHash,
  policyFromSlug,
  policyHref,
} from "../../src/app/(admin)/settings/policies/policy-labels.ts";

describe("settings policies routed editor helpers (Item 13)", () => {
  it("maps every written policy type to a clean routed editor slug and back", () => {
    for (const p of WRITTEN_POLICIES) {
      const href = policyHref(p.type);
      expect(href).toBe(`/settings/policies/${p.type.toLowerCase()}`);
      expect(policyFromSlug(p.type.toLowerCase())).toBe(p.type);
      expect(policyFromSlug(p.type)).toBe(p.type);
    }
    expect(policyFromSlug("not-a-policy")).toBeNull();
    expect(policyFromSlug("")).toBeNull();
  });

  it("keeps hash-based policy lookup working for deep links from Customer privacy", () => {
    expect(policyFromHash("#policy-privacy_policy")).toBe("PRIVACY_POLICY");
    expect(policyFromHash("#policy-refund_policy")).toBe("REFUND_POLICY");
    expect(policyFromHash("#other")).toBeNull();
  });
});
