// Server reads for the purchase order screens. A refused or missing read gives an empty list or null.
import type { SessionData } from "../session.ts";
import { invFetch } from "./engine.ts";
import type { PurchaseOrder, PurchaseOrderStatus } from "./po-types.ts";

export type PurchaseOrdersPage = { purchaseOrders: PurchaseOrder[]; nextCursor: string | null };

export async function getPurchaseOrders(
  session: SessionData,
  query: { status?: PurchaseOrderStatus | undefined; q?: string | undefined; after?: string | undefined; limit?: number | undefined } = {},
): Promise<PurchaseOrdersPage> {
  const params = new URLSearchParams({ limit: String(query.limit ?? 50) });
  if (query.status) params.set("status", query.status);
  if (query.q) params.set("q", query.q);
  if (query.after) params.set("after", query.after);
  const res = await invFetch<{ purchaseOrders: PurchaseOrder[]; pageInfo?: { nextCursor: string | null } }>(session, `/purchase-orders?${params.toString()}`);
  if (!res.ok) return { purchaseOrders: [], nextCursor: null };
  return { purchaseOrders: res.data.purchaseOrders ?? [], nextCursor: res.data.pageInfo?.nextCursor ?? null };
}

export async function getPurchaseOrder(session: SessionData, id: string): Promise<PurchaseOrder | null> {
  const res = await invFetch<{ purchaseOrder: PurchaseOrder }>(session, `/purchase-orders/${encodeURIComponent(id)}`);
  return res.ok ? res.data.purchaseOrder : null;
}
