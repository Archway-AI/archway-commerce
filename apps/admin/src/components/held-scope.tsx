"use client";

import { setHeldScope } from "../lib/held-request.ts";

/**
 * Names whose holds this tab reads: `<org>:<principal>`. The admin layout renders it before the page, so a screen's first read already has the scope. It sets the
 * scope while rendering, not in an effect, because a dialog opened by the page's #hash reads its hold during the first render; the same value every time
 * for one session, so rendering it again changes nothing. On the server nothing is stored, so nothing it sets is ever used there.
 */
export function HeldScope({ scope }: { scope: string }) {
  setHeldScope(scope);
  return null;
}
