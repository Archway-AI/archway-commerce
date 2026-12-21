import { describe, expect, it } from "vitest";
import { statusOf } from "../../src/app/(admin)/discounts/discount-info.ts";

describe("discount eligibility at schedule boundaries", () => {
  it("starts at the chosen time and expires at the end time", () => {
    const offer = { active: true, startsAt: "2030-01-01T00:00:00Z", endsAt: "2030-01-10T00:00:00Z" };
    expect(statusOf(offer, new Date("2029-12-31T23:59:59Z"))).toBe("scheduled");
    expect(statusOf(offer, new Date(offer.startsAt))).toBe("active");
    expect(statusOf(offer, new Date("2030-01-09T23:59:59Z"))).toBe("active");
    expect(statusOf(offer, new Date(offer.endsAt))).toBe("expired");
  });
});
