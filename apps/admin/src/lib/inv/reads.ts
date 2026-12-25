// Typed engine reads for the INV screens (server only). Each returns the data or null; a missing or refused read shows the screen's empty or
// "not found" state instead of a developer message.
import type { SessionData } from "../session.ts";
import { invFetch } from "./engine.ts";
import type { AdjustmentsResponse, InventoryItem, ItemsResponse, Location, ShopDetails, Transfer, WaitlistRow } from "./types.ts";

/** The shop's locations; inactive ones only when asked (a transfer made before a location closed still names it). */
export async function getLocations(session: SessionData, opts: { includeInactive?: boolean } = {}): Promise<Location[]> {
  const res = await invFetch<{ locations: Location[] }>(session, "/locations");
  if (!res.ok) return [];
  return opts.includeInactive ? res.data.locations : res.data.locations.filter((l) => l.active);
}

/** The shop's time zone and currency. A shop with no zone set shows dates in UTC. */
export async function getShop(session: SessionData): Promise<ShopDetails> {
  const res = await invFetch<ShopDetails>(session, "/shop");
  return res.ok ? res.data : { name: "", ianaTimezone: null, currencyCode: session.principal.currency };
}

export type ItemsQuery = { locationId?: string | undefined; q?: string | undefined; lowStock?: boolean | undefined; after?: string | undefined; limit?: number | undefined; includeUnstocked?: boolean | undefined };

export async function getItems(session: SessionData, query: ItemsQuery = {}): Promise<ItemsResponse> {
  const params = new URLSearchParams();
  if (query.locationId) params.set("locationId", query.locationId);
  if (query.q) params.set("q", query.q);
  if (query.lowStock) params.set("lowStock", "true");
  if (query.after) params.set("after", query.after);
  if (query.includeUnstocked) params.set("includeUnstocked", "true");
  params.set("limit", String(query.limit ?? 50));
  const res = await invFetch<ItemsResponse>(session, `/inventory/items?${params.toString()}`);
  return res.ok ? res.data : { items: [], pageInfo: { nextCursor: null } };
}

/** Items by id using the engine's batched `ids=` filter (up to 250 per call). */
export async function getItemsByIds(session: SessionData, ids: readonly string[]): Promise<Map<string, InventoryItem>> {
  const unique = [...new Set(ids.filter(Boolean))];
  const found = new Map<string, InventoryItem>();
  for (let i = 0; i < unique.length; i += 250) {
    const chunk = unique.slice(i, i + 250);
    const params = new URLSearchParams({ ids: chunk.join(","), includeUnstocked: "true", limit: String(chunk.length) });
    const res = await invFetch<ItemsResponse>(session, `/inventory/items?${params.toString()}`);
    if (res.ok) {
      for (const item of res.data.items) found.set(item.inventoryItemId, item);
    }
  }
  return found;
}

export async function getItem(session: SessionData, id: string): Promise<InventoryItem | null> {
  return (await getItemsByIds(session, [id])).get(id) ?? null;
}

export async function getAdjustments(session: SessionData, itemId: string, opts: { before?: string | undefined; limit?: number | undefined } = {}): Promise<AdjustmentsResponse> {
  const params = new URLSearchParams({ inventoryItemId: itemId, limit: String(opts.limit ?? 25) });
  if (opts.before) params.set("before", opts.before);
  const res = await invFetch<AdjustmentsResponse>(session, `/inventory/adjustments?${params.toString()}`);
  return res.ok ? res.data : { adjustments: [], pageInfo: { nextCursor: null } };
}

export async function getTransfers(session: SessionData, status?: string): Promise<Transfer[]> {
  const params = new URLSearchParams({ limit: "250" });
  if (status) params.set("status", status);
  const res = await invFetch<{ inventoryTransfers: Transfer[] }>(session, `/inventory/transfers?${params.toString()}`);
  return res.ok ? res.data.inventoryTransfers : [];
}

export async function getTransfer(session: SessionData, id: string): Promise<Transfer | null> {
  const res = await invFetch<{ inventoryTransfer: Transfer }>(session, `/inventory/transfers/${encodeURIComponent(id)}`);
  return res.ok ? res.data.inventoryTransfer : null;
}

/** Waitlist demand per variant, most waiting shoppers first (counts only: no addresses are asked for). */
export async function getWaitlist(session: SessionData): Promise<WaitlistRow[]> {
  const res = await invFetch<{ waitlist: WaitlistRow[] }>(session, "/inventory/waitlist?limit=200");
  return res.ok ? res.data.waitlist : [];
}
