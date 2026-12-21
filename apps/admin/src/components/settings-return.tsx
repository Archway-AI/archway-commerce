"use client";

import { createContext, useCallback, useContext, useRef, useSyncExternalStore, type ReactNode } from "react";
import { usePathname, useSearchParams } from "next/navigation";

const SettingsReturnHref = createContext("/");
const home = () => "/";

export function useSettingsReturnHref() {
  return useContext(SettingsReturnHref);
}

/** `new URL` throws where `URL.parse` returns null; `URL.parse` is missing before Chrome 126 and Safari 18, and Next 16 still targets Chrome 111 and Safari 16.4. */
function parseUrl(value: string, base: string) {
  try {
    return new URL(value, base);
  } catch {
    return null;
  }
}

function localHref(value: unknown) {
  if (typeof value !== "string" || !value.startsWith("/")) return null;
  const url = parseUrl(value, window.location.origin);
  if (!url || url.origin !== window.location.origin || url.pathname.startsWith("//")) return null;
  return url.pathname + url.search + url.hash;
}

export function SettingsReturnProvider({ inSettings, children }: { inSettings: boolean; children: ReactNode }) {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const previous = useRef("/");
  const snapshot = useCallback(() => previous.current, []);

  const subscribe = useCallback((notify: () => void) => {
    function syncEntry() {
      const { location, history } = window;
      // A traversal can fire before Next has committed its matching route.
      if (location.pathname !== pathname || new URLSearchParams(location.search).toString() !== search) return;
      if (inSettings) {
        const saved = localHref(history.state?.settingsReturnHref);
        if (saved) previous.current = saved;
        else history.replaceState({ ...history.state, settingsReturnHref: previous.current }, "");
      } else {
        previous.current = localHref(location.pathname + location.search + location.hash) ?? "/";
      }
      notify();
    }
    syncEntry();
    window.addEventListener("popstate", syncEntry);
    window.addEventListener("hashchange", syncEntry);
    return () => {
      window.removeEventListener("popstate", syncEntry);
      window.removeEventListener("hashchange", syncEntry);
    };
  }, [inSettings, pathname, search]);

  // Each Settings history entry keeps its own return link through reloads and traversals.
  const href = useSyncExternalStore(subscribe, snapshot, home);
  return <SettingsReturnHref.Provider value={href}>{children}</SettingsReturnHref.Provider>;
}
