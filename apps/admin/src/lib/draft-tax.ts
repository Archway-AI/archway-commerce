import type { DraftOrderRow } from "./engine-types.ts";

/** Show the estimated tax amount or explain why the estimate is unavailable. */
export function taxLine(draft: Pick<DraftOrderRow, "tax" | "totals">, money: (minor: string) => string): { value: string; note: string | null } {
  switch (draft.tax?.status) {
    case "pending": {
      const note = draft.tax.pendingReason === "no_address"
        ? "Add a shipping address and save the draft to calculate tax."
        : draft.tax.pendingReason === "calculation_unavailable"
          ? "Tax could not be calculated. Try again before completing this draft."
          : "Check the shipping address and try the tax calculation again.";
      return { value: "Not calculated", note };
    }
    case "exempt": return { value: money("0"), note: "This order is tax exempt." };
    case "manual": return { value: money(draft.totals.taxMinor), note: "Tax entered by hand." };
    default: return { value: money(draft.totals.taxMinor), note: null };
  }
}
