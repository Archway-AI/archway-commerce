import { relativeDate } from "./relative.ts";

export function calendarLabel(value: string | null | undefined, timeZone = "UTC"): string {
  if (!value || Number.isNaN(Date.parse(value))) return "—";
  const zone = value.length === 10 ? "UTC" : timeZone;
  return relativeDate(value, new Date(), zone);
}
