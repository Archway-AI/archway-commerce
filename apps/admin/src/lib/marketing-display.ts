import {
  computeRecoveryRate, summarizeDiscountCampaigns,
  type MarketingDiscountInput, type MarketingDiscountReportRow,
} from "./marketing.ts";

// Each report owns its currency. Only use the store formatter if its scale agrees.
export function reportCurrency(value: string | null | undefined, digits: (code: string) => number) {
  const code = value?.toUpperCase();
  if (!code || !Intl.supportedValuesOf("currency").includes(code)) return null;
  const options = new Intl.NumberFormat("en", { style: "currency", currency: code }).resolvedOptions();
  return options.maximumFractionDigits === digits(code) ? code : null;
}

export function promotionDisplay(
  discounts: readonly MarketingDiscountInput[] | null,
  rows: readonly MarketingDiscountReportRow[] | null,
) {
  const summary = summarizeDiscountCampaigns(discounts ?? [], rows ?? []);
  const ordersKnown = rows?.every((row) => Number.isSafeInteger(row.orders) && row.orders >= 0);
  const salesKnown = rows?.every((row) => Number.isSafeInteger(row.net_sales));
  return {
    activeCount: discounts ? summary.activeCount : null,
    scheduledCount: discounts ? summary.scheduledCount : null,
    attributedOrders: ordersKnown ? summary.attributedOrders : null,
    attributedNetSalesMinor: salesKnown ? summary.attributedNetSalesMinor : null,
    rows: summary.rows.map((row) => ({
      ...row,
      // Unmatched sales can belong to a discount outside the loaded list.
      status: row.method === "Attributed" ? null : row.status,
      orders: ordersKnown ? row.orders : null,
      netSalesMinor: salesKnown ? row.netSalesMinor : null,
    })),
  };
}

type CheckoutCounts = { all: number; recovered: number; notRecovered: number };

export function recoveryDisplay(counts: CheckoutCounts | null, enabled: boolean | undefined) {
  const available = counts !== null && [counts.all, counts.recovered, counts.notRecovered]
    .every((count) => Number.isSafeInteger(count) && count >= 0 && count <= counts.all);
  const rate = available ? computeRecoveryRate(counts.recovered, counts.all) : null;
  return {
    status: enabled === true ? "Enabled" : enabled === false ? "Disabled" : "Unavailable",
    summary: available ? `${counts.recovered} of ${counts.all}` : "Unavailable",
    detail: available ? `${counts.notRecovered} incomplete and ${counts.recovered} recovered checkouts tracked.` : "Checkout counts unavailable.",
    rate: !available ? "Recovery rate unavailable" : rate === null ? "No abandoned checkouts yet" : `${rate}% recovery rate`,
  };
}

export function audienceDisplay(
  subscribers: { customers: readonly unknown[]; pageInfo: { nextCursor: string | null } } | null,
  pixels: readonly { status: string }[] | null,
) {
  const count = subscribers?.customers?.length;
  const label = count == null ? null : `${count}${subscribers?.pageInfo?.nextCursor ? "+" : ""}`;
  const active = pixels?.filter((pixel) => pixel.status === "connected").length;
  return {
    subscriberCount: label ?? "Unavailable",
    optedIn: label === null ? "Unavailable" : `${label} opted in`,
    tracking: (active ?? 0) > 0,
    activePixels: active == null ? "Unavailable" : `${active} active`,
    pixelSummary: pixels ? `${pixels.length} ${pixels.length === 1 ? "pixel" : "pixels"} configured for storefront conversion tracking.` : "Pixel counts unavailable.",
  };
}
