export type MarketingDiscountInput = {
  id: string;
  code: string | null;
  title: string | null;
  method: "code" | "automatic" | string;
  active: boolean;
  startsAt: string | null;
  endsAt: string | null;
};

export type MarketingDiscountReportRow = {
  discount_id: string | null;
  code: string;
  title: string | null;
  orders: number;
  net_sales: number;
  discounts: number;
};

export type CampaignSummaryRow = {
  id: string | null;
  label: string;
  code: string | null;
  method: string;
  status: "active" | "scheduled" | "expired";
  orders: number;
  netSalesMinor: number;
  discountsMinor: number;
};

/**
 * Storefront & checkout sessions (bot-filtered). A positive count is shown even with no pixel connected: the engine also counts the server's
 * purchases the browser never reported (ANALYTICS-SESSIONS1). A zero needs evidence of tracking and an otherwise quiet reporting window.
 */
export function reportedSessions(metrics: { sessions: number; orders: number } | undefined, trackingConnected: boolean): number | null {
  if (!metrics || (metrics.sessions === 0 && (metrics.orders > 0 || !trackingConnected))) return null;
  return metrics.sessions;
}

export function computeRecoveryRate(recovered: number, total: number): number | null {
  if (total <= 0) return null;
  return Math.round((recovered / total) * 1000) / 10;
}

export function discountLifecycleStatus(
  d: Pick<MarketingDiscountInput, "active" | "startsAt" | "endsAt">,
  now: Date = new Date(),
): "active" | "scheduled" | "expired" {
  if (!d.active) return "expired";
  if (d.startsAt) {
    const starts = new Date(d.startsAt);
    if (!Number.isNaN(starts.getTime()) && starts > now) return "scheduled";
  }
  if (d.endsAt) {
    const ends = new Date(d.endsAt);
    if (!Number.isNaN(ends.getTime()) && ends < now) return "expired";
  }
  return "active";
}

export function summarizeDiscountCampaigns(
  discounts: readonly MarketingDiscountInput[],
  reportRows: readonly MarketingDiscountReportRow[],
  now: Date = new Date(),
): {
  activeCount: number;
  scheduledCount: number;
  attributedOrders: number;
  attributedNetSalesMinor: number;
  attributedDiscountsMinor: number;
  rows: CampaignSummaryRow[];
} {
  let activeCount = 0;
  let scheduledCount = 0;

  const byId = new Map<string, MarketingDiscountReportRow>();
  const byCode = new Map<string, MarketingDiscountReportRow>();
  for (const r of reportRows) {
    if (r.discount_id) byId.set(r.discount_id, r);
    if (r.code) byCode.set(r.code.toUpperCase(), r);
  }

  const seenReport = new Set<MarketingDiscountReportRow>();
  const rows: CampaignSummaryRow[] = [];

  for (const d of discounts) {
    const status = discountLifecycleStatus(d, now);
    if (status === "active") activeCount++;
    else if (status === "scheduled") scheduledCount++;

    const rep = byId.get(d.id) ?? (d.code ? byCode.get(d.code.toUpperCase()) : undefined);
    if (rep) seenReport.add(rep);

    rows.push({
      id: d.id,
      label: d.title || d.code || "Discount",
      code: d.code,
      method: d.method === "automatic" ? "Automatic" : "Discount code",
      status,
      orders: rep?.orders ?? 0,
      netSalesMinor: rep?.net_sales ?? 0,
      discountsMinor: rep?.discounts ?? 0,
    });
  }

  for (const r of reportRows) {
    if (seenReport.has(r)) continue;
    rows.push({
      id: r.discount_id,
      label: r.title || r.code || "Promotion",
      code: r.code || null,
      method: "Attributed",
      status: "expired",
      orders: r.orders,
      netSalesMinor: r.net_sales,
      discountsMinor: r.discounts,
    });
  }

  rows.sort((a, b) => b.netSalesMinor - a.netSalesMinor || b.orders - a.orders || a.label.localeCompare(b.label));

  const attributedOrders = reportRows.reduce((n, r) => n + r.orders, 0);
  const attributedNetSalesMinor = reportRows.reduce((n, r) => n + r.net_sales, 0);
  const attributedDiscountsMinor = reportRows.reduce((n, r) => n + r.discounts, 0);

  return {
    activeCount,
    scheduledCount,
    attributedOrders,
    attributedNetSalesMinor,
    attributedDiscountsMinor,
    rows,
  };
}
