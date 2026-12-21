"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

const bookmarks = new Map([
  ["#shipping", "/settings?section=shipping"],
  ["#tax", "/settings?section=taxes"],
  ["#filters", "/settings?section=filters"],
  ["#brand", "/settings/general/branding"],
]);

/** Old index links include a fragment that the browser never sends to the server. */
export function SettingsBookmark() {
  const router = useRouter();
  useEffect(() => {
    function openBookmark() {
      const href = bookmarks.get(window.location.hash);
      if (href) router.replace(href);
    }
    openBookmark();
    window.addEventListener("hashchange", openBookmark);
    return () => window.removeEventListener("hashchange", openBookmark);
  }, [router]);
  return null;
}
