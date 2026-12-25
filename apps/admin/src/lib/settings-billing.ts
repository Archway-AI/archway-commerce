// What GET /billing answers (src/shop/billing-admin.ts) and the text the Plan, Billing and Partner billing pages make of it. Pure, so a test can feed it
// the engine's real bodies. Money arrives as minor-unit text per currency and is never summed across currencies.
import { formatMoney } from "./format.ts";

export type MoneyByCurrency = Record<string, string>;
export type UsageWindow = {
  orders: { count: number; gmvMinorByCurrency: MoneyByCurrency };
  outbox: { events: number; delivered: number };
  webhooks: { deliveries: number };
  apps: { installed: number; platform: number };
};
export type BillingView = {
  schema: "archway.commerce.billing.v1";
  generatedAt: string;
  usage: { window: { from: string; to: string }; last30Days: UsageWindow; allTime: UsageWindow } | null;
  shipping: {
    account: { billingMode: string; markupBps: number; status: string; mode: string; walletFunded: boolean; walletMethodPriority: string | null } | null;
    labels: { labelCount: number; voidedCount: number; carrierCostMinor: MoneyByCurrency; platformFeeMinor: MoneyByCurrency; billedMinor: MoneyByCurrency };
  };
  processingFees: { provider: "stripe"; byCurrency: { currency: string; transactions: number; grossMinor: string; feeMinor: string; recentFeeMinor: string }[] };
  platformApps: { id: string; title: string; handle: string; installedAt: string }[];
};

/** "C$12.00, $3.00" for a per-currency map of minor units; "None" when it has no currency. */
export function moneyMapText(map: MoneyByCurrency | undefined): string {
  const entries = Object.entries(map ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
  return entries.length ? entries.map(([currency, minor]) => formatMoney(minor, currency)).join(", ") : "None";
}

const BILLING_MODES: Record<string, string> = {
  platform_consolidated: "Archway pays the carrier and bills this store",
  merchant_wallet: "Paid from this store’s own wallet",
  byok: "This store’s own carrier account",
};
export const billingModeText = (mode: string): string => BILLING_MODES[mode] ?? mode.replace(/_/g, " ");

/** Basis points as a percentage: 250 is "2.5%". */
export const markupText = (bps: number): string => `${(bps / 100).toFixed(2).replace(/\.?0+$/, "")}%`;

export const countText = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
