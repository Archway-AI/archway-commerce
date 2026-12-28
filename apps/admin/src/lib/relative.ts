// Dates and times use the shop time zone.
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

export function relativeDate(iso: string | null | undefined, now: Date = new Date(), timeZone = "UTC"): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const tz = safeTimeZone(timeZone);
  const sameYear = ymdParts(d, tz).year === ymdParts(now, tz).year;
  return new Intl.DateTimeFormat("en-GB", {
    month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }), timeZone: tz,
  }).format(d);
}

export const dayHeading = relativeDate;

export function clockTime(iso: string, timeZone = "UTC"): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-GB", {
    hour: "numeric", minute: "2-digit", timeZone: safeTimeZone(timeZone),
  }).format(d).replace(/^0(?=\d)/, "");
}

export function longDateTime(iso: string | null | undefined, timeZone = "UTC"): string {
  if (!iso || Number.isNaN(Date.parse(iso))) return "";
  const date = new Intl.DateTimeFormat("en-GB", {
    day: "numeric", month: "short", year: "numeric", timeZone: safeTimeZone(timeZone),
  }).format(new Date(iso));
  return `${date}, ${clockTime(iso, timeZone)}`;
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

export function shortDateTime(iso: string | null | undefined, timeZone = "UTC", now = new Date()): string {
  const date = relativeDate(iso, now, timeZone);
  return date && iso ? `${date}, ${clockTime(iso, timeZone)}` : "";
}
