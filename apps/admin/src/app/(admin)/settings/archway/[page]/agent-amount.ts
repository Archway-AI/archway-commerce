import { fractionDigitsForCurrency } from "../../../../../lib/format.ts";

// Agent limits allow 18 digits. Keep the decimal point conversion exact.
export function agentAmount(minor: string, currency: string) {
  const digits = fractionDigitsForCurrency(currency);
  if (!digits || !minor) return minor;
  const amount = minor.padStart(digits + 1, "0");
  return amount.slice(0, -digits) + "." + amount.slice(-digits);
}

export function agentLimit(input: string, currency: string) {
  const text = input.trim();
  if (!text) return "";
  const digits = fractionDigitsForCurrency(currency);
  const [units, fraction = ""] = text.split(".");
  if (!/^\d+(?:\.\d+)?$/.test(text) || fraction.length > digits) return null;
  const minor = (units + fraction.padEnd(digits, "0")).replace(/^0+/, "");
  return minor && minor.length <= 18 ? minor : null;
}
