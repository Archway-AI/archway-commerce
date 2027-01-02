"use client";

import type { ArchwayMenuNotice } from "@archwayai/ui/frame";
import { createPortal } from "react-dom";
import { usePathname } from "next/navigation";
import { createContext, useContext, useLayoutEffect, type ReactNode } from "react";
import type { SettingsMenuItem } from "../lib/settings-rail.ts";

export type FrameBack = { label: string; href: string };
export type FramePageState = { pathname: string; hideTabs?: boolean; tabCount?: { id: string; value: number }; title: string; back: FrameBack | undefined };

/** What a page and the settings menu hand to the shared menu around them (admin-shell.tsx). */
export type PageNotice = ArchwayMenuNotice & { lead?: string; onDismiss?: () => void };

type FrameSlots = {
  setNotice?: (notice: PageNotice | null) => void;
  actions?: HTMLElement | null;
  badges?: HTMLElement | null;
  setPage: (page: FramePageState) => void;
  /** Where the settings list goes in the left column. Null until the browser has drawn it. */
  settingsColumn: HTMLElement | null;
  /** The settings list as its own page, which a phone goes back to. */
  setSettingsHref: (href: string) => void;
  /** Active Settings menu items so Back to Settings resolves immediately across sibling layouts. */
  setSettingsItems?: ((items: readonly SettingsMenuItem[]) => void) | undefined;
  /** Null while a Console store cannot be identified. Standalone stores default to false. */
  isShadowStore?: boolean | null | undefined;
  storeStatusLoading?: boolean;
};

const FrameSlotsContext = createContext<FrameSlots>({ setPage: () => {}, settingsColumn: null, setSettingsHref: () => {}, isShadowStore: false });

export function FrameSlotsProvider({ children, ...slots }: FrameSlots & { children?: ReactNode | undefined }) {
  return <FrameSlotsContext.Provider value={slots}>{children}</FrameSlotsContext.Provider>;
}

export const useFrameSlots = () => useContext(FrameSlotsContext);

export function useIsShadowStore() {
  const { isShadowStore = false } = useFrameSlots();
  return isShadowStore;
}

/** Puts the page's title, and the link back to its parent, in the title bar. It draws nothing here: the title bar has the page's only h1. */
export function FramePage({ title, back, hideTabs = false, tabCount }: { tabCount?: FramePageState["tabCount"]; hideTabs?: boolean; title: string; back?: { label: string; href?: string | undefined } | undefined }) {
  const { setPage } = useFrameSlots();
  const pathname = usePathname() ?? "/";
  const label = back?.label;
  const href = back?.href ?? "/";
  const tabId = tabCount?.id;
  const tabValue = tabCount?.value;
  useLayoutEffect(() => {
    setPage({ pathname, title, ...(tabId && tabValue !== undefined ? { tabCount: { id: tabId, value: tabValue } } : {}), ...(hideTabs ? { hideTabs } : {}), back: label === undefined ? undefined : { label, href } });
  }, [setPage, pathname, title, hideTabs, label, href, tabId, tabValue]);
  return null;
}

/** Portals keep client handlers and form context with the page that owns them. */
export function TitleSlot({ children, slot = "actions" }: { children: ReactNode; slot?: "actions" | "badges" }) {
  const target = useFrameSlots()[slot];
  return target ? createPortal(children, target) : <>{children}</>;
}
