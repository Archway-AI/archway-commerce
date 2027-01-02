"use client";

import { usePathname } from "next/navigation";
import { createContext, useContext, useLayoutEffect, type ReactNode } from "react";
import type { SettingsMenuItem } from "../lib/settings-rail.ts";

export type FrameBack = { label: string; href: string };
export type FramePageState = { pathname: string; title: string; back: FrameBack | undefined };

/** What a page and the settings menu hand to the shared menu around them (admin-shell.tsx). */
type FrameSlots = {
  setPage: (page: FramePageState) => void;
  /** Where the settings list goes in the left column. Null until the browser has drawn it. */
  settingsColumn: HTMLElement | null;
  /** The settings list as its own page, which a phone goes back to. */
  setSettingsHref: (href: string) => void;
  /** Active Settings menu items so Back to Settings resolves immediately across sibling layouts. */
  setSettingsItems?: ((items: readonly SettingsMenuItem[]) => void) | undefined;
  /** True when Console reports the active store is a shadow store. */
  isShadowStore?: boolean | undefined;
};

const FrameSlotsContext = createContext<FrameSlots>({ setPage: () => {}, settingsColumn: null, setSettingsHref: () => {}, isShadowStore: false });

export function FrameSlotsProvider({ children, ...slots }: FrameSlots & { children?: ReactNode | undefined }) {
  return <FrameSlotsContext.Provider value={slots}>{children}</FrameSlotsContext.Provider>;
}

export const useFrameSlots = () => useContext(FrameSlotsContext);

export const useIsShadowStore = () => Boolean(useContext(FrameSlotsContext).isShadowStore);

/** Puts the page's title, and the link back to its parent, in the title bar. It draws nothing here: the title bar has the page's only h1. */
export function FramePage({ title, back }: { title: string; back?: { label: string; href?: string | undefined } | undefined }) {
  const { setPage } = useFrameSlots();
  const pathname = usePathname() ?? "/";
  const label = back?.label;
  const href = back?.href ?? "/";
  useLayoutEffect(() => {
    setPage({ pathname, title, back: label === undefined ? undefined : { label, href } });
  }, [setPage, pathname, title, label, href]);
  return null;
}
