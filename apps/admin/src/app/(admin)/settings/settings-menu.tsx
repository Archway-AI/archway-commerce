"use client";

import {
  Banknote, ClipboardList, Handshake, Languages, MapPin, PanelsTopLeft, ShieldCheck, Store,
  Bell, Blocks, Boxes, ListChecks, Braces, ChartNoAxesCombined, CheckCheck, CircleDollarSign,
  ContactRound, Container, CreditCard, Database, FileText, Globe, Globe2, Image, KeyRound,
  Mail, Network, Package, Receipt, RotateCcw, Search, Settings, ShoppingCart, SlidersHorizontal, Truck, Users, Wallet, X,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useFrameSlots } from "../../../components/frame-page.tsx";
import { StoreAvatar } from "../../../components/store-avatar.tsx";
import { usePhoneLayout } from "../../../lib/phone-layout.ts";
import { clearSettingsChoice, lastSettingsChoice, markSettingsChoice } from "../../../lib/settings-focus.ts";
import {
  filterSettingsMenuItems,
  resolveActiveSettingsItem,
  type SettingsMenuItem,
  type SettingsScope,
} from "../../../lib/settings-rail.ts";

type Scope = SettingsScope;
export type MenuItem = SettingsMenuItem;

const ICONS: Record<string, LucideIcon> = {
  payouts: Banknote, "partner-billing": Handshake, plan: ClipboardList, billing: PanelsTopLeft,
  locations: MapPin, "sales-channels": Store, languages: Languages, "customer-privacy": ShieldCheck,
  users: Users, approvals: CheckCheck, general: Settings, payments: CreditCard, checkout: ShoppingCart,
  "customer-accounts": ContactRound, shipping: Truck, taxes: Receipt, markets: Globe2, apps: Blocks, "bulk-operations": ListChecks,
  domains: Globe, "customer-events": ChartNoAxesCombined, notifications: Bell, "custom-data": Boxes,
  policies: FileText, "return-policy": RotateCcw, media: Image, email: Mail, "payment-provider": Wallet, hosting: Container,
  "shipping-providers": Package, "server-events": Network, agentic: CircleDollarSign, "api-access": KeyRound, data: Database,
  filters: SlidersHorizontal, search: Search,
};

const SCOPES: Scope[] = ["store", "platform"];
const RAIL_SCROLL_KEY = "archway.settings.railScroll";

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

export function SettingsMenu({
  items, loadFailed, storeName, domain, children,
}: {
  items: MenuItem[];
  loadFailed: boolean;
  storeName: string;
  domain: string | null;
  children?: ReactNode;
}) {
  const pathname = usePathname();
  const params = useSearchParams();
  const phone = usePhoneLayout();
  const { settingsColumn, setSettingsHref, setSettingsItems } = useFrameSlots();
  const route = `${pathname}?${params}`;
  const [filter, setFilter] = useState({ route, text: "" });
  if (filter.route !== route) setFilter({ route, text: "" });
  const filtered = filterSettingsMenuItems(items, filter.text);
  const section = params.get("section");
  const index = pathname === "/settings" && !section;
  const current = resolveActiveSettingsItem(items, pathname, section);
  const selected = index && phone ? params.get("selected") ?? current : current;
  const listHref = current ? `/settings?selected=${encodeURIComponent(current)}` : "/settings";
  // The list is in the shared menu's left column. A phone has no column, so there /settings is the list. The server draws it for a phone and hides it
  // from a wider window, where the column takes it as soon as the browser has drawn the column.
  const inColumn = settingsColumn !== null && !phone;
  const railScrollRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  useFocusHeadingAfterChoice(route);
  useLayoutEffect(() => {
    setSettingsItems?.(items);
    if (!index) setSettingsHref(listHref);
  }, [index, items, listHref, setSettingsHref, setSettingsItems]);
  const titles = { store: storeName, platform: "Archway Commerce" };

  // Preserve the Settings rail scroll position across group, child, and layout transitions (e.g. /users, /approvals).
  useLayoutEffect(() => {
    const scroller = railScrollRef.current;
    if (!scroller) return;
    let y = -1;
    try {
      const saved = window.sessionStorage.getItem(RAIL_SCROLL_KEY);
      if (saved !== null) {
        const parsed = Number(saved);
        if (Number.isFinite(parsed) && parsed >= 0) y = parsed;
      }
    } catch {
      return;
    }
    if (y < 0) return;
    scroller.scrollTop = y;
    const raf = window.requestAnimationFrame(() => {
      if (railScrollRef.current && railScrollRef.current.getClientRects().length > 0 && Math.abs(railScrollRef.current.scrollTop - y) > 2) {
        railScrollRef.current.scrollTop = y;
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [route, inColumn]);

  // Honor deep-link hash anchors (e.g. #archway-commerce in the rail or section anchors in content).
  useEffect(() => {
    const scrollToHash = () => {
      const hash = window.location.hash.replace(/^#/, "");
      if (!hash) return;
      const target = document.getElementById(decodeURIComponent(hash));
      if (target) target.scrollIntoView({ block: "start" });
    };
    scrollToHash();
    window.addEventListener("hashchange", scrollToHash);
    return () => window.removeEventListener("hashchange", scrollToHash);
  }, [route, inColumn]);

  const saveRailScroll = () => {
    const scroller = railScrollRef.current;
    if (!scroller || scroller.getClientRects().length === 0) return;
    try {
      window.sessionStorage.setItem(RAIL_SCROLL_KEY, String(scroller.scrollTop));
    } catch {
      // ignore storage errors
    }
  };

  const clearSearch = () => {
    setFilter({ route, text: "" });
    searchInputRef.current?.focus();
  };

  const list = (
    <div className="flex h-full min-w-0 flex-col">
      <div className="shrink-0 p-3">
        <div className="flex min-h-9 items-center gap-2 rounded-md border border-line-strong bg-bg px-3 text-muted focus-within:ring-2 focus-within:ring-focus">
          <Search aria-hidden className="size-4 shrink-0" />
          <input
            ref={searchInputRef}
            type="search"
            aria-label="Search settings"
            placeholder="Search settings"
            value={filter.text}
            onChange={(event) => setFilter({ route, text: event.target.value })}
            onKeyDown={(event) => {
              // Chromium clears a search box on Escape by itself; Firefox does not.
              if (event.key === "Escape" && filter.text) {
                event.preventDefault();
                setFilter({ route, text: "" });
              }
            }}
            className="min-h-9 min-w-0 flex-1 bg-transparent text-sm text-fg outline-none placeholder:text-muted"
          />
          {filter.text && (
            <button
              type="button"
              aria-label="Clear settings search"
              onClick={clearSearch}
              className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus cursor-pointer"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          )}
        </div>
      </div>
      <div
        ref={railScrollRef}
        onScroll={saveRailScroll}
        data-testid="settings-rail-scroll"
        className="min-h-0 flex-1 overflow-y-auto px-3 pb-3"
      >
        {SCOPES.map((scope) => {
          const rows = filtered.filter((item) => item.scope === scope);
          if (!rows.length) return null;
          return (
            <section
              key={scope}
              id={scope === "platform" ? "archway-commerce" : `settings-${scope}`}
              aria-label={titles[scope]}
              className="border-t border-line py-2"
            >
              <div className="flex min-h-11 items-center justify-between gap-2 px-2 py-1.5">
                <div className="min-w-0">
                  <h2 className="truncate text-sm font-semibold">{titles[scope]}</h2>
                  {scope === "store" && domain && <p className="truncate text-xs text-muted" title={domain}>{domain}</p>}
                </div>
                {scope === "store" && <StoreAvatar name={storeName} />}
              </div>
              <ul>
                {rows.map(({ id, label, href }) => {
                  const Icon = ICONS[id] ?? Braces;
                  return (
                    <li key={id}>
                      <Link
                        href={href}
                        prefetch={false}
                        aria-current={selected === id ? "page" : undefined}
                        onClick={() => {
                          saveRailScroll();
                          markSettingsChoice();
                        }}
                        className="flex min-h-11 items-center gap-3 rounded-md px-3 py-1.5 text-sm text-fg hover:bg-hover aria-[current=page]:bg-surface-strong aria-[current=page]:font-semibold"
                      >
                        <Icon className="size-4 shrink-0 text-muted" aria-hidden />
                        {label}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
        {loadFailed && <p role="alert" className="banner banner-err">The settings menu could not be loaded.</p>}
        {!loadFailed && !filtered.length && (
          <div role="status" className="px-2 py-3 text-sm text-muted">
            <p>No matching settings.</p>
            {filter.text && (
              <button
                type="button"
                onClick={clearSearch}
                className="mt-1.5 text-xs font-medium text-fg underline underline-offset-2 cursor-pointer"
              >
                Clear search
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );

  return (
    <>
      {inColumn && createPortal(list, settingsColumn)}
      {index && !inColumn && <nav aria-label="Settings" className="md:hidden">{list}</nav>}
      <div className={index ? "hidden md:block" : undefined}>{children}</div>
    </>
  );
}
