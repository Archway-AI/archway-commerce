import { describe, expect, it } from "vitest";
import { formatDateShort, formatDateTime } from "../../src/lib/format.ts";
import { clockTime, dayHeading, longDateTime, relativeDate } from "../../src/lib/relative.ts";

describe("shop timezone date formatting", () => {
  it("formats relative dates and day boundaries in the shop time zone rather than UTC", () => {
    // 2026-12-07T02:30:00Z is Dec 7 in UTC, but Dec 6 at 9:30 pm in America/New_York (EST, UTC-5).
    const now = new Date("2026-12-07T02:30:00Z");
    const event = "2026-12-06T23:15:00Z"; // Dec 6 at 6:15 pm EST

    expect(relativeDate(event, now, "UTC")).toBe("Yesterday at 11:15 pm");
    expect(relativeDate(event, now, "America/New_York")).toBe("Today at 6:15 pm");
    expect(dayHeading(event, now, "UTC")).toBe("Yesterday");
    expect(dayHeading(event, now, "America/New_York")).toBe("Today");
    expect(clockTime(event, "America/New_York")).toBe("6:15 PM");
    expect(longDateTime(event, "America/New_York")).toBe("December 6, 2026 at 6:15 pm");
  });

  it("handles forward timezones like Asia/Tokyo cleanly", () => {
    // 2026-12-06T16:00:00Z is Dec 7 at 1:00 am JST (UTC+9).
    const iso = "2026-12-06T16:00:00Z";
    expect(longDateTime(iso, "Asia/Tokyo")).toBe("December 7, 2026 at 1:00 am");
  });

  it("falls back to UTC on an invalid timezone string", () => {
    expect(longDateTime("2026-12-06T14:24:00Z", "Mars/Olympus")).toBe("December 6, 2026 at 2:24 pm");
  });

  it("formats formatDateShort and formatDateTime in the shop time zone", () => {
    // 2026-12-07T02:30:00Z is Dec 6 in America/New_York and Dec 7 in Asia/Tokyo.
    const iso = "2026-12-07T02:30:00Z";
    expect(formatDateShort(iso, "America/New_York")).toBe("Dec 6, 2026");
    expect(formatDateShort(iso, "Asia/Tokyo")).toBe("Dec 7, 2026");
    expect(formatDateTime(iso, "America/New_York")).toContain("Dec 6, 2026");
    expect(formatDateTime(iso, "America/New_York")).toContain("09:30 PM");
    expect(formatDateTime(iso, "UTC")).toContain("UTC");
  });
});
