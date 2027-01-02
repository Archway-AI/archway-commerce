import type { FulfillmentOrderView } from "../../../../lib/fulfillment-types.ts";

export type PackingSlipPreviewCandidate = Readonly<{
  number: number;
  status?: string | null;
  fulfillmentStatus?: string | null;
  financialStatus?: string | null;
}>;

export type PackingSlipOrderListPage = Readonly<{
  orders: readonly PackingSlipPreviewCandidate[];
  pageInfo?: { hasNextPage?: boolean; nextCursor?: string | null } | null;
}>;

export type PackingSlipOrderDetail = Readonly<{
  fulfillmentOrders?: readonly FulfillmentOrderView[] | null;
}>;

const MAX_PAGES_PER_FILTER = 4;
const MAX_DETAIL_PROBES_PER_FILTER = 8;

/** Matches `src/fulfillment/packing-slip.ts` (`slipContexts`): at least one open fulfillment order with a shippable remaining line. */
export function hasPackableFulfillmentLines(fulfillmentOrders: readonly FulfillmentOrderView[] | null | undefined): boolean {
  if (!fulfillmentOrders || fulfillmentOrders.length === 0) return false;
  return fulfillmentOrders.some((fo) => {
    if (fo.status === "closed" || fo.status === "cancelled") return false;
    const items = fo.lineItems ?? [];
    return items.some((line) => line.requiresShipping && line.remainingQuantity > 0);
  });
}

/**
 * Finds the best recent non-imported open order that actually has shippable remaining lines to preview
 * a packing slip template. Follows cursor pagination across `unfulfilled` and `partial` open orders
 * and verifies fulfillment lines so cancelled, fulfilled, imported, and digital-only orders do not
 * shadow a packable order. Falls back only when no packable order exists.
 */
export async function findPreviewOrderNumber(
  fetchOrderPage: (path: string) => Promise<PackingSlipOrderListPage | null>,
  fetchOrderDetail: (orderNumber: number) => Promise<PackingSlipOrderDetail | null>,
): Promise<number | null> {
  const seen = new Set<number>();
  let firstCandidate: number | null = null;

  for (const fulfillmentStatus of ["unfulfilled", "partial"] as const) {
    let cursor: string | null = null;
    let probes = 0;
    for (let pageIndex = 0; pageIndex < MAX_PAGES_PER_FILTER; pageIndex += 1) {
      const params = new URLSearchParams({
        status: "open",
        imported: "false",
        fulfillment_status: fulfillmentStatus,
        limit: "25",
      });
      if (cursor) params.set("cursor", cursor);

      const page = await fetchOrderPage(`/orders?${params.toString()}`);
      if (!page || page.orders.length === 0) break;

      for (const order of page.orders) {
        if (seen.has(order.number)) continue;
        seen.add(order.number);
        if (firstCandidate === null) firstCandidate = order.number;

        if (order.status === "cancelled" || order.status === "closed" || order.fulfillmentStatus === "fulfilled") {
          continue;
        }
        if (probes >= MAX_DETAIL_PROBES_PER_FILTER) break;
        probes += 1;
        const detail = await fetchOrderDetail(order.number);
        if (detail && hasPackableFulfillmentLines(detail.fulfillmentOrders)) {
          return order.number;
        }
      }

      const nextCursor = page.pageInfo?.hasNextPage ? (page.pageInfo.nextCursor ?? null) : null;
      if (!nextCursor || probes >= MAX_DETAIL_PROBES_PER_FILTER) break;
      cursor = nextCursor;
    }
  }

  if (firstCandidate !== null) return firstCandidate;

  const nonImportedFallback = await fetchOrderPage("/orders?imported=false&limit=1");
  if (nonImportedFallback?.orders[0]) return nonImportedFallback.orders[0].number;

  const anyOrderFallback = await fetchOrderPage("/orders?limit=1");
  return anyOrderFallback?.orders[0]?.number ?? null;
}
