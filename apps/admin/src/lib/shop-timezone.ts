import type { SessionData } from "./session.ts";

export async function getShopTimezone(session: SessionData): Promise<string> {
  return session.principal.timezone || "UTC";
}
