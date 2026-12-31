import { describe, expect, it } from "vitest";
import { interpretResponse } from "../../src/lib/inv/client.ts";
import { calendarDaysAgo, relativeDate } from "../../src/lib/inv/dates.ts";
import { formatAmount, hasRealVariant, plural, signed } from "../../src/lib/inv/format.ts";
import { activityLabel, adjustmentChanges, reasonLabel, stateQuantity } from "../../src/lib/inv/labels.ts";

// 2026-12-06 19:30 UTC is 2:30 pm in New York (EST).
const NOW = new Date("2026-12-06T19:30:00Z");
const NY = "America/New_York";

describe("relativeDate", () => {
  it("says Today with the shop's clock time, not UTC", () => {
    expect(relativeDate("2026-12-06T19:24:00Z", NOW, NY)).toBe("Today at 2:24 pm");
  });
  it("says Yesterday, with the time only when asked", () => {
    expect(relativeDate("2026-12-05T23:10:00Z", NOW, NY)).toBe("Yesterday");
    expect(relativeDate("2026-12-05T23:10:00Z", NOW, NY, { withTime: true })).toBe("Yesterday at 6:10 pm");
  });
  it("uses the shop's calendar day: 11 pm in New York on Dec 5 is still Dec 5 although UTC is already Dec 6", () => {
    expect(calendarDaysAgo(new Date("2026-12-06T04:30:00Z"), NOW, NY)).toBe(1);
    expect(calendarDaysAgo(new Date("2026-12-06T04:30:00Z"), NOW, "UTC")).toBe(0);
  });
  it("shows 3 Dec for this year and adds the year for another one", () => {
    expect(relativeDate("2026-12-03T15:00:00Z", NOW, NY)).toBe("3 Dec");
    expect(relativeDate("2026-12-03T15:00:00Z", NOW, NY, { withTime: true })).toBe("3 Dec at 10:00 am");
    expect(relativeDate("2025-12-03T15:00:00Z", NOW, NY)).toBe("3 Dec 2025");
  });
  it("falls back to UTC for a missing or unknown zone and to a dash for bad input", () => {
    expect(relativeDate("2026-12-06T19:24:00Z", NOW, null)).toBe("Today at 7:24 pm");
    expect(relativeDate("2026-12-06T19:24:00Z", NOW, "Mars/Olympus")).toBe("Today at 7:24 pm");
    expect(relativeDate(null, NOW, NY)).toBe("—");
    expect(relativeDate("not a date", NOW, NY)).toBe("—");
  });
});

describe("formatters", () => {
  it("pluralises and signs quantities", () => {
    expect(plural(1, "item")).toBe("1 item");
    expect(plural(1200, "unit")).toBe("1,200 units");
    expect(signed(5)).toBe("+5");
    expect(signed(-3)).toBe("−3");
    expect(signed(0)).toBe("0");
  });
  it("formats engine decimal amounts", () => {
    expect(formatAmount("12.5", "USD")).toBe("$12.50");
    expect(formatAmount(null, "USD")).toBe("—");
  });
  it("hides the default variant chip", () => {
    expect(hasRealVariant("Default Title")).toBe(false);
    expect(hasRealVariant("Small / Black")).toBe(true);
  });
});

describe("labels", () => {
  it("never shows an engine code", () => {
    expect(reasonLabel("movement_received")).toBe("Stock received");
    expect(reasonLabel("cycle_count_available")).toBe("Cycle count");
    expect(reasonLabel("some_new_reason")).toBe("Some new reason");
  });
  it("names the transfer or purchase order behind a movement", () => {
    expect(activityLabel({ reason: "movement_created", refType: "transfer_line", note: "transfer #T1" })).toBe("Transfer shipped");
    expect(activityLabel({ reason: "movement_received", refType: "transfer_receipt", note: "transfer #T1 (rejected)" })).toBe("Transfer rejected");
    expect(activityLabel({ reason: "movement_created", refType: "purchase_order_line", note: "purchase order #PO1" })).toBe("Purchase order placed");
    expect(activityLabel({ reason: "received", refType: "purchase_order_receipt", note: null })).toBe("Purchase order received");
    expect(activityLabel({ reason: "correction", refType: null, note: null })).toBe("Correction");
  });
  it("describes what a ledger row changed", () => {
    const base = { onHandDelta: 0, committedDelta: 0, incomingDelta: 0, unavailableName: null, unavailableDelta: null };
    expect(adjustmentChanges({ ...base, onHandDelta: 5 })).toEqual([{ label: "In stock", delta: 5 }]);
    expect(adjustmentChanges({ ...base, unavailableName: "quality_control", unavailableDelta: -2 })).toEqual([{ label: "In stock", delta: -2 }, { label: "Quality control", delta: -2 }]);
    expect(adjustmentChanges({ ...base, onHandDelta: -8, incomingDelta: 8 })).toEqual([
      { label: "In stock", delta: -8 },
      { label: "On the way", delta: 8 },
    ]);
  });
  it("reads the quantity of a state from a level", () => {
    const level = { available: 10, unavailable: { damaged: 3, qualityControl: 1, safetyStock: 0, other: 2, total: 6 } };
    expect(stateQuantity(level, "available")).toBe(10);
    expect(stateQuantity(level, "damaged")).toBe(3);
    expect(stateQuantity(level, "other_unavailable")).toBe(2);
  });
});

describe("interpretResponse", () => {
  it("turns a 202 into a pending approval", () => {
    expect(interpretResponse(202, { status: "pending_approval", requestId: "r1", reason: "Needs an owner" })).toEqual({ kind: "pending", requestId: "r1", reason: "Needs an owner" });
  });
  it("returns the body on success", () => {
    expect(interpretResponse(200, { inventoryTransfer: { id: "t" }, userErrors: [] })).toEqual({ kind: "ok", data: { inventoryTransfer: { id: "t" }, userErrors: [] } });
  });
  it("shows the first userError message and keeps all of them", () => {
    const userErrors = [{ field: ["input", "lineItems", "0", "quantity"], message: "Only 3 units are still on their way", code: "INVALID_QUANTITY_TOO_HIGH" }];
    expect(interpretResponse(409, { error: "x", userErrors })).toEqual({ kind: "error", message: "Only 3 units are still on their way", userErrors });
  });
  it("treats a version mismatch as the changed-since-you-opened-it case", () => {
    expect(interpretResponse(409, { error: "Version conflict. The current version is 4", userErrors: [{ field: null, message: "Version conflict. The current version is 4", code: "INVALID" }] })).toEqual({
      kind: "conflict",
      message: "This item changed since you opened it.",
    });
  });
  it("never leaks a bare status for an empty body", () => {
    expect(interpretResponse(500, null)).toEqual({ kind: "error", message: "That change was not saved (500).", userErrors: [] });
  });
});
