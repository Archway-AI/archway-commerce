import { cache } from "react";
import { engineOrgFetch } from "./engine.ts";
import type { ShopSettingsView } from "./engine-types.ts";
import type { SessionData } from "./session.ts";

/** Reads the shop's current IANA timezone from GET /shop, deduplicated per server render, falling back to the session principal or UTC. */
export const getShopTimezone = cache(async (session: SessionData): Promise<string> => {
  const res = await engineOrgFetch<ShopSettingsView>(session, "/shop");
  if (res.ok && res.data?.ianaTimezone) return res.data.ianaTimezone;
  return session.principal.timezone ?? "UTC";
});
