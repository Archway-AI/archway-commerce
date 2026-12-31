import { describe, expect, it } from "vitest";
import { formatDateShort, formatDateTime } from "../../src/lib/format.ts";
import { clockTime, dayHeading, longDateTime, shortDateTime, relativeDate } from "../../src/lib/relative.ts";

describe("shop timezone date formatting", () => {
  it("formats relative dates and day boundaries in the shop time zone rather than UTC", () => {
    // 2026-12-07T02:30:00Z is Dec 7 in UTC, but Dec 6 at 9:30 pm in America/New_York (EST, UTC-5).
    const now = new Date("2026-12-07T02:30:00Z");
    const event = "2026-12-06T23:15:00Z"; // Dec 6 at 6:15 pm EST

    expect(dayHeading(now.toISOString(), now, "UTC")).toBe("7 Dec");
    expect(dayHeading(now.toISOString(), now, "America/New_York")).toBe("6 Dec");
    expect(relativeDate(event, now, "UTC")).toBe("6 Dec");
    expect(relativeDate(event, now, "America/New_York")).toBe("6 Dec");
    expect(dayHeading(event, now, "UTC")).toBe("6 Dec");
    expect(dayHeading(event, now, "America/New_York")).toBe("6 Dec");
    expect(clockTime(event, "America/New_York")).toBe("18:15");
    expect(longDateTime(event, "America/New_York")).toBe("6 Dec 2026, 18:15");
  });

  it("handles forward timezones like Asia/Tokyo cleanly", () => {
    // 2026-12-06T16:00:00Z is Dec 7 at 1:00 am JST (UTC+9).
    const iso = "2026-12-06T16:00:00Z";
    expect(longDateTime(iso, "Asia/Tokyo")).toBe("7 Dec 2026, 1:00");
  });

  it("falls back to UTC on an invalid timezone string", () => {
    expect(longDateTime("2026-12-06T14:24:00Z", "Mars/Olympus")).toBe("6 Dec 2026, 14:24");
  });

  it("formats formatDateShort and formatDateTime in the shop time zone", () => {
    // 2026-12-07T02:30:00Z is Dec 6 in America/New_York and Dec 7 in Asia/Tokyo.
    const iso = "2026-12-07T02:30:00Z";
    expect(formatDateShort(iso, "America/New_York")).toBe("6 Dec 2026");
    expect(formatDateShort(iso, "Asia/Tokyo")).toBe("7 Dec 2026");
    expect(formatDateTime(iso, "America/New_York")).toContain("6 Dec 2026");
    expect(formatDateTime(iso, "America/New_York")).toContain("21:30");
    expect(formatDateTime(iso, "UTC")).toBe("7 Dec 2026, 2:30");
  });
});

it("keeps the year on older timestamps across the shop's new year", () => {
  const now = new Date("2026-12-31T17:00:00Z");
  const event = "2026-12-31T14:00:00Z";
  expect(shortDateTime(event, "Asia/Tokyo", now)).toBe("31 Dec 2026, 23:00");
  expect(shortDateTime(event, "UTC", now)).toBe("31 Dec, 14:00");
});
