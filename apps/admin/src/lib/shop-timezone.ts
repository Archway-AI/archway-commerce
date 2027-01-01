import type { SessionData } from "./session.ts";

/** The session check refreshes the cookie's timezone when the engine supplies it. */
export async function getShopTimezone(session: SessionData): Promise<string> {
  return session.principal.timezone || "UTC";
}
