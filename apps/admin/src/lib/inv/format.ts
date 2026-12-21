// Small formatters shared by the INV screens.

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/** "+5" or "−3" (a real minus sign), "0" for none. */
export function signed(n: number): string {
  if (n > 0) return `+${n.toLocaleString("en-US")}`;
  if (n < 0) return `−${Math.abs(n).toLocaleString("en-US")}`;
  return "0";
}

/** A decimal amount string from the engine ("12.50") in the given currency. */
export function formatAmount(amount: string | number | null | undefined, currency: string): string {
  if (amount === null || amount === undefined || amount === "") return "—";
  const n = Number(amount);
  if (!Number.isFinite(n)) return "—";
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() }).format(n);
  } catch {
    return `${n.toFixed(2)} ${currency}`;
  }
}

/** The product line shown for an inventory item: the variant is a chip next to the product title, hidden for the default variant. */
export function hasRealVariant(variantTitle: string): boolean {
  const t = variantTitle.trim().toLowerCase();
  return t !== "" && t !== "default title" && t !== "default";
}
