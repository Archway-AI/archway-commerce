import { formatAmount } from "../../lib/inv/format.ts";

/** A decimal amount from the engine ("12.50") in its currency. */
export function Money({ amount, currency }: { amount: string | number | null | undefined; currency: string }) {
  return <span className="tabular-nums">{formatAmount(amount, currency)}</span>;
}
