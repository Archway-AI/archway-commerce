// Dates for merchants: relative to now and in the shop's time zone ("Today at 2:24 pm", "Yesterday", "Dec 3"), never a UTC timestamp.

const FALLBACK_ZONE = "UTC";

function safeZone(timeZone: string | null | undefined): string {
  if (!timeZone) return FALLBACK_ZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return timeZone;
  } catch {
    return FALLBACK_ZONE;
  }
}

function dayParts(date: Date, timeZone: string): { y: number; m: number; d: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(date);
  const pick = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { y: pick("year"), m: pick("month"), d: pick("day") };
}

/** Whole calendar days from `date` to `now` in the zone: 0 is the same day, 1 is yesterday. */
export function calendarDaysAgo(date: Date, now: Date, timeZone: string | null | undefined): number {
  const zone = safeZone(timeZone);
  const a = dayParts(date, zone);
  const b = dayParts(now, zone);
  return Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86_400_000);
}

function clock(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit", hour12: true })
    .format(date)
    .replace(/\s?(AM|PM)$/i, (_, ap: string) => ` ${ap.toLowerCase()}`)
    .replace(/ /g, " ");
}

/**
 * "Today at 2:24 pm", "Yesterday" (with the time when `withTime`), "Dec 3", and "Dec 3, 2025" for another year.
 * `now` and `timeZone` are arguments so the result is the same on the server and in tests.
 */
export function relativeDate(
  iso: string | null | undefined,
  now: Date,
  timeZone: string | null | undefined,
  options: { withTime?: boolean } = {},
): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const zone = safeZone(timeZone);
  const time = clock(date, zone);
  const ago = calendarDaysAgo(date, now, zone);
  if (ago === 0) return `Today at ${time}`;
  if (ago === 1) return options.withTime ? `Yesterday at ${time}` : "Yesterday";
  const sameYear = dayParts(date, zone).y === dayParts(now, zone).y;
  const day = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  }).format(date);
  return options.withTime ? `${day} at ${time}` : day;
}
