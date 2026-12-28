import { shareMinor, shareMinorRounded } from "../money/money.ts";
import type { ShopSettings } from "../shop/settings.ts";
import { CheckoutRefused } from "./refusal.ts";

export type TipSettings = Pick<ShopSettings["checkout"], "tippingEnabled" | "tippingPresets" | "tippingCustomEnabled" | "tippingMaxBps" | "tippingLabel">;

function invalid(): never {
  throw new CheckoutRefused("invalid_tip", "Choose an available tip or select No tip.");
}

export function customTipLimit(settings: TipSettings, merchandise: bigint): bigint {
  return shareMinor(merchandise, BigInt(settings.tippingMaxBps), 10000n);
}

export function calculateTip(settings: TipSettings | undefined, merchandise: bigint, selection: unknown): bigint {
  if (selection === undefined || selection === 0) return 0n;
  if (!selection || typeof selection !== "object" || Object.keys(selection).length !== 1) return invalid();
  if ("bps" in selection) {
    const bps = selection.bps;
    if (bps === 0) return 0n;
    if (!settings?.tippingEnabled || typeof bps !== "number" || !Number.isInteger(bps) ||
        bps < 1 || bps > 5000 || !settings.tippingPresets.includes(bps)) return invalid();
    return shareMinorRounded(merchandise, BigInt(bps), 10000n);
  }
  if (!("minor" in selection)) return invalid();
  const value = selection.minor;
  if (!(typeof value === "string" && /^\d{1,18}$/.test(value)) &&
      !(typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) return invalid();
  const amount = BigInt(value);
  if (amount === 0n) return amount;
  if (!settings?.tippingEnabled || !settings.tippingCustomEnabled ||
      amount > customTipLimit(settings, merchandise)) return invalid();
  return amount;
}
