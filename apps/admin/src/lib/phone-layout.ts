import { useSyncExternalStore } from "react";

/** Matches Tailwind's `md:` and AppFrame's column breakpoint (`48rem`), so large text and narrow widths agree. */
const WIDE_LAYOUT_QUERY = "(min-width: 48rem)";

function subscribePhoneLayout(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(WIDE_LAYOUT_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

function readPhoneLayout(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return !window.matchMedia(WIDE_LAYOUT_QUERY).matches;
}

/** True while the viewport is narrower than 48rem. Keeps the server's wide first paint (`false`). */
export function usePhoneLayout(): boolean {
  return useSyncExternalStore(subscribePhoneLayout, readPhoneLayout, () => false);
}
