import { expect, it, vi } from "vitest";
import { calendarLabel } from "../../src/lib/calendar-label.ts";

it("keeps other years using the shop year for instants and UTC for calendar dates", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-01-01T01:00:00Z"));
    expect(calendarLabel("2025-01-01")).toBe("1 Jan 2025");
    expect(calendarLabel("2027-01-01")).toBe("1 Jan 2027");
    expect(calendarLabel("2026-01-01", "America/Chicago")).toBe("1 Jan");
    expect(calendarLabel("2026-01-01T00:00:00Z", "America/Chicago")).toBe("31 Dec");
    expect(calendarLabel("2026-01-02T00:00:00Z", "America/Chicago")).toBe("1 Jan 2026");
    expect(calendarLabel("2026-12-24T01:00:00Z", "America/Toronto")).toBe("23 Dec 2026");
    expect(calendarLabel("2026-12-24", "America/Toronto")).toBe("24 Dec");
    expect(calendarLabel(null)).toBe("—");
  } finally {
    vi.useRealTimers();
  }
});
