// Relative dates for lists and timelines ("Today at 2:24 pm", "Yesterday at 9:05 am", "Dec 3", "Dec 3, 2025"),
// formatted in the shop's configured IANA time zone (never hardcoded to UTC).

export function safeTimeZone(tz: string | null | undefined): string {
  if (!tz) return "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return "UTC";
  }
}

function ymdParts(d: Date, timeZone: string): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(d);
  const num = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return { year: num("year"), month: num("month"), day: num("day") };
}

function calendarDayNumber(d: Date, timeZone: string): number {
  const { year, month, day } = ymdParts(d, timeZone);
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

function formatTime12(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone,
  }).format(d);
}

const clockLower = (d: Date, timeZone: string) =>
  formatTime12(d, timeZone).replace(/\s?([AP])M$/, (_, p: string) => ` ${p.toLowerCase()}m`);

/** "Today at 2:24 pm", "Yesterday at 9:05 am", "Dec 3", "Dec 3, 2025" in the shop's time zone. */
export function relativeDate(iso: string | null | undefined, now: Date = new Date(), timeZone = "UTC"): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const tz = safeTimeZone(timeZone);
  const days = calendarDayNumber(now, tz) - calendarDayNumber(d, tz);
  if (days === 0) return `Today at ${clockLower(d, tz)}`;
  if (days === 1) return `Yesterday at ${clockLower(d, tz)}`;
  const sameYear = ymdParts(d, tz).year === ymdParts(now, tz).year;
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
    timeZone: tz,
  }).format(d);
}

/** "December 6, 2026 at 2:24 pm", the order page's subtitle, in the shop's time zone. */
export function longDateTime(iso: string | null | undefined, timeZone = "UTC"): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const tz = safeTimeZone(timeZone);
  const datePart = new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: tz,
  }).format(d);
  return `${datePart} at ${clockLower(d, tz)}`;
}

/** "Today", "Yesterday", "Dec 3": the day heading in an event timeline, in the shop's time zone. */
export function dayHeading(iso: string, now: Date = new Date(), timeZone = "UTC"): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const tz = safeTimeZone(timeZone);
  const days = calendarDayNumber(now, tz) - calendarDayNumber(d, tz);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  const sameYear = ymdParts(d, tz).year === ymdParts(now, tz).year;
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
    timeZone: tz,
  }).format(d);
}

/** "2:24 PM", the right-hand time in a timeline row, in the shop's time zone. */
export function clockTime(iso: string, timeZone = "UTC"): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return formatTime12(d, safeTimeZone(timeZone));
}

/** "Customer for 3 months" style span. */
export function customerFor(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const days = Math.max(0, Math.floor((now.getTime() - d.getTime()) / 86_400_000));
  if (days < 1) return "Customer for less than a day";
  if (days < 30) return `Customer for ${days} ${days === 1 ? "day" : "days"}`;
  if (days < 365) { const m = Math.floor(days / 30); return `Customer for ${m} ${m === 1 ? "month" : "months"}`; }
  const y = Math.floor(days / 365);
  return `Customer for ${y} ${y === 1 ? "year" : "years"}`;
}
