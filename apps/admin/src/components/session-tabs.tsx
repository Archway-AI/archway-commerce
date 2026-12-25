"use client";

import { useEffect } from "react";
import { shareSession } from "../lib/session-tabs.ts";

/**
 * Loads this tab again when another one signs in to another store, as another person or with another role. The frame is kept from page to page, so without
 * this it goes on naming the former store while its pages and forms already work on the new one. The whole page is loaded, not only its data: a form, a
 * dialog or a running request of the former store must not go on under the new name.
 */
export function SessionTabs({ session }: { session: string }) {
  useEffect(() => shareSession(session, () => window.location.reload()), [session]);
  return null;
}
