// The words of the Payments check page (src/app/(admin)/payments-check). Kept out of the page file, which may export only what Next allows.
import type { PaymentsCheckResponse } from "./engine-types.ts";
import { relativeDate } from "./relative.ts";

/** What the empty list says: nothing differs, and when the last check finished. */
export function emptyText(lastCheck: PaymentsCheckResponse["lastCheck"] | null, timeZone: string, now = new Date()): string {
  if (!lastCheck || !lastCheck.finishedAt) return "No check has finished yet. The first one runs within the hour, or an owner can run it now.";
  return `Nothing differs between Stripe and your orders. The last check finished ${relativeDate(lastCheck.finishedAt, now, timeZone)}.`;
}

type RunAnswer = { run?: { status?: string; open?: number } };

/** What the answer to "Run check now" says. */
export function runMessage(answer: RunAnswer | null): string {
  const run = answer?.run;
  if (run?.status === "running") return "The check is part way through. Run it again to carry on.";
  if (run?.status === "failed") return "The check could not read everything from Stripe. Run it again in a few minutes.";
  const open = run?.open ?? 0;
  return open === 0 ? "The check finished. Stripe and your orders agree." : `The check finished. ${open} ${open === 1 ? "difference needs" : "differences need"} a look.`;
}

/** Preserve processor details, including pending or refused outcomes. */
export function findingSentence(message: string, shopCurrency?: string): string {
  const text = shopCurrency === "USD" ? message.trim().replace(/\bUSD (\d+\.\d{2})\b/g, "$$$1") : message.trim();
  return /[.!?]$/.test(text) ? text : `${text}.`;
}
