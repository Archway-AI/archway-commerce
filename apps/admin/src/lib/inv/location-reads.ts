// Server reads for the locations screens. A refused or missing read gives an empty list or null, so the screen shows its own empty state.
import type { SessionData } from "../session.ts";
import { invFetch } from "./engine.ts";
import type { ShopLocation } from "./location-types.ts";

/** Every location, inactive ones included, default first. */
export async function getAllLocations(session: SessionData): Promise<ShopLocation[]> {
  const res = await invFetch<{ locations: ShopLocation[] }>(session, "/locations");
  if (!res.ok) return [];
  return [...res.data.locations].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
}

export async function getLocation(session: SessionData, id: string): Promise<ShopLocation | null> {
  const res = await invFetch<{ location: ShopLocation }>(session, `/locations/${encodeURIComponent(id)}`);
  return res.ok ? res.data.location : null;
}
