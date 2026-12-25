// Pure helpers for the Waitlist Demand screen.
import type { WaitlistRow } from "./types.ts";

/** Rows ranked by waiting shoppers (most first); ties by product, then variant, so the order is stable. A search matches the product, variant or SKU. */
export function rankWaitlist(rows: readonly WaitlistRow[], q = ""): WaitlistRow[] {
  const needle = q.trim().toLowerCase();
  return rows
    .filter((r) => !needle || [r.productTitle, r.variantTitle, r.sku ?? ""].some((f) => f.toLowerCase().includes(needle)))
    .toSorted((a, b) => b.waitingCount - a.waitingCount || a.productTitle.localeCompare(b.productTitle) || a.variantTitle.localeCompare(b.variantTitle));
}

/** The variant's title, left out for a product with one default variant. */
export const waitlistVariantLabel = (title: string) => (title && title !== "Default Title" ? title : "");

/** Totals for the screen's summary line. */
export function waitlistTotals(rows: readonly WaitlistRow[]) {
  return {
    variants: rows.filter((r) => r.waitingCount > 0).length,
    waiting: rows.reduce((n, r) => n + r.waitingCount, 0),
    inStockStillWaiting: rows.filter((r) => r.waitingCount > 0 && r.available > 0).length,
  };
}
