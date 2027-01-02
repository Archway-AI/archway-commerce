import { shareMinor, shareMinorRounded } from "../money/money.ts";
import type { ShopSettings } from "../shop/settings.ts";
import { CheckoutRefused } from "./refusal.ts";

export type TipSettings = Pick<ShopSettings["checkout"], "tippingEnabled" | "tippingPresets" | "tippingCustomEnabled" | "tippingMaxBps" | "tippingLabel">;
export type TipSelection = { bps: number } | { minor: string };

function invalid(): never {
  throw new CheckoutRefused("invalid_tip", "Choose an available tip or select No tip.");
}

export function parseStoredTipSelection(selection: unknown): TipSelection | undefined | null {
  if (selection === undefined) return undefined;
  if (!selection || typeof selection !== "object" || Object.keys(selection).length !== 1) return null;
  if ("bps" in selection) {
    const bps = (selection as { bps: unknown }).bps;
    if (typeof bps !== "number" || !Number.isInteger(bps) || bps < 1 || bps > 5000) return null;
    return { bps };
  }
  if ("minor" in selection) {
    const value = (selection as { minor: unknown }).minor;
    if (typeof value !== "string" || !/^[1-9]\d{0,17}$/.test(value)) return null;
    return { minor: value };
  }
  return null;
}

export function normalizeTipSelection(selection: unknown): TipSelection | undefined {
  if (selection === undefined || selection === 0) return undefined;
  if (!selection || typeof selection !== "object" || Object.keys(selection).length !== 1) return invalid();
  if ("bps" in selection) {
    const bps = (selection as { bps: unknown }).bps;
    if (bps === 0) return undefined;
    if (typeof bps !== "number" || !Number.isInteger(bps) || bps < 1 || bps > 5000) return invalid();
    return { bps };
  }
  if (!("minor" in selection)) return invalid();
  const value = (selection as { minor: unknown }).minor;
  if (!(typeof value === "string" && /^\d{1,18}$/.test(value)) &&
      !(typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) return invalid();
  const amount = BigInt(value);
  return amount === 0n ? undefined : { minor: amount.toString() };
}

export function calculateTip(settings: TipSettings | undefined, merchandise: bigint, selection: unknown): bigint {
  const normalized = normalizeTipSelection(selection);
  if (!normalized) return 0n;
  if ("bps" in normalized) {
    if (!settings?.tippingEnabled || !settings.tippingPresets.includes(normalized.bps)) return invalid();
    return shareMinorRounded(merchandise, BigInt(normalized.bps), 10000n);
  }
  const amount = BigInt(normalized.minor);
  if (!settings?.tippingEnabled || !settings.tippingCustomEnabled ||
      amount > shareMinor(merchandise, BigInt(settings.tippingMaxBps), 10000n)) return invalid();
  return amount;
}
