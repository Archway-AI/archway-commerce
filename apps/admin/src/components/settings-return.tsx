"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { usePathname, useSearchParams } from "next/navigation";

import { clearSettingsChoice, lastSettingsChoice } from "../lib/settings-focus.ts";

/**
 * Focus is lost when it is on <body> or on an element that is no longer shown (the browser moves it to <body> a moment later). It is also lost when it
 * is still on the link that was chosen in the title bar: that link stays, but now leads somewhere else.
 */
const focusLost = (chosen: Element | null) => {
  const active = document.activeElement;
  return !active || active === document.body || active === chosen || active.getClientRects().length === 0;
};

/**
 * A choice from the list hides the list on a phone, and the way back hides the page; either way focus falls to <body>. After such a choice, focus goes
 * to the title bar's heading, which now names the page that opened. A person who moves focus elsewhere is not pulled back.
 */
function useFocusHeadingAfterChoice(route: string) {
  useEffect(() => {
    const { at, link } = lastSettingsChoice();
    if (Date.now() - at > 15_000) return;
    clearSettingsChoice();
    if (!focusLost(link)) return;
    const heading = document.querySelector("h1");
    if (!heading) return;
    // A heading is not focusable by default: tabindex -1 lets a script move focus to it without adding a tab stop.
    heading.tabIndex = -1;
    heading.focus();
  }, [route]);
}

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
  // Approvals leaves the settings menu, so handle the choice here across layouts.
  useFocusHeadingAfterChoice(`${pathname}?${search}`);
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
