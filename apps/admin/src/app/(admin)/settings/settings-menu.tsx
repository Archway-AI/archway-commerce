"use client";

import { initialsOf, useViewport } from "@archwayai/ui/shell";
import {
  Banknote, Building2, ClipboardList, Handshake, Languages, MapPin, PanelsTopLeft, ShieldCheck, Store,
  Bell, Blocks, Boxes, Braces, ChartNoAxesCombined, CheckCheck, ChevronLeft, CircleDollarSign,
  ContactRound, Container, CreditCard, Database, FileText, Globe, Globe2, Image, KeyRound,
  Mail, Network, Receipt, Search, Settings, ShoppingCart, SlidersHorizontal, Truck, Users, Wallet, X,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useSettingsReturnHref } from "../../../components/settings-return.tsx";
import { StoreAvatar } from "../../../components/store-avatar.tsx";
import {
  filterSettingsMenuItems,
  resolveActiveSettingsItem,
  type SettingsMenuItem,
  type SettingsScope,
} from "../../../lib/settings-rail.ts";

type Scope = SettingsScope;
export type MenuItem = SettingsMenuItem;

const ICONS: Record<string, LucideIcon> = {
  organization: Building2, payouts: Banknote, "partner-billing": Handshake, plan: ClipboardList, billing: PanelsTopLeft,
  locations: MapPin, "sales-channels": Store, languages: Languages, "customer-privacy": ShieldCheck,
  users: Users, approvals: CheckCheck, general: Settings, payments: CreditCard, checkout: ShoppingCart,
  "customer-accounts": ContactRound, shipping: Truck, taxes: Receipt, markets: Globe2, apps: Blocks,
  domains: Globe, "customer-events": ChartNoAxesCombined, notifications: Bell, "custom-data": Boxes,
  policies: FileText, media: Image, email: Mail, "payment-provider": Wallet, hosting: Container,
  "server-events": Network, agentic: CircleDollarSign, "api-access": KeyRound, data: Database,
  filters: SlidersHorizontal,
};

const SCOPES: Scope[] = ["organization", "store", "platform"];
const RAIL_SCROLL_KEY = "archway.settings.railScroll";

/** Focus is lost when it is on <body> or on an element that is no longer shown (the browser moves it to <body> a moment later). */
const focusLost = () => {
  const active = document.activeElement;
  return !active || active === document.body || active.getClientRects().length === 0;
};

/** A heading is not focusable by default: give it tabindex -1 so a script can move focus to it without adding a tab stop. */
function focusHeading(root: HTMLElement) {
  const heading = root.querySelector("h1");
  if (!heading || heading.getClientRects().length === 0) return null;
  heading.tabIndex = -1;
  heading.focus();
  return heading;
}

/** When the user last chose a menu item. Users and permissions and Approvals open under their own layout, which mounts a second menu, so this is not a ref. */
let chosenAt = 0;

/**
 * A choice from the list hides the list (at 390 px), and the way back hides the page; either way the focused link goes with it and focus falls to <body>.
 * After such a choice, focus goes to the new route's heading. The page can take seconds to load, and a loading skeleton can show a heading that the
 * loaded page then replaces, so for 15 seconds focus goes to the heading whenever the heading it last focused is gone and focus is on <body>.
 * A user who moves focus elsewhere is not pulled back.
 */
function useFocusHeadingAfterChoice(route: string, rootFor: () => HTMLElement | null) {
  useEffect(() => {
    if (Date.now() - chosenAt > 15_000) return;
    if (!focusLost()) {
      chosenAt = 0;
      return;
    }
    const root = rootFor();
    if (!root) return;
    let heading: HTMLElement | null = null;
    const regain = () => {
      if (heading?.isConnected || !focusLost()) return;
      heading = focusHeading(root);
    };
    regain();
    const observer = new MutationObserver(regain);
    observer.observe(root, { childList: true, subtree: true });
    const stop = setTimeout(() => observer.disconnect(), 15_000);
    return () => { observer.disconnect(); clearTimeout(stop); };
    // rootFor reads refs only; the effect must run once per route.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route]);
  return () => { chosenAt = Date.now(); };
}

export function SettingsMenu({
  items, loadFailed, organizationName, storeName, domain, userName, userRole, children,
}: {
  items: MenuItem[];
  loadFailed: boolean;
  organizationName: string;
  storeName: string;
  domain: string | null;
  userName: string;
  userRole: string;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const params = useSearchParams();
  const viewport = useViewport();
  const returnHref = useSettingsReturnHref();
  const route = `${pathname}?${params}`;
  const [filter, setFilter] = useState({ route, text: "" });
  if (filter.route !== route) setFilter({ route, text: "" });
  const filtered = filterSettingsMenuItems(items, filter.text);
  const section = params.get("section");
  const index = pathname === "/settings" && !section;
  const current = resolveActiveSettingsItem(items, pathname, section);
  const currentLabel = items.find((i) => i.id === current)?.label;
  const selected = index && viewport === "mobile" ? params.get("selected") ?? current : current;
  const listHref = current ? `/settings?selected=${encodeURIComponent(current)}` : "/settings";
  const navRef = useRef<HTMLElement>(null);
  const railScrollRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const pageRef = useRef<HTMLDivElement>(null);
  const markChoice = useFocusHeadingAfterChoice(route, () => (index ? navRef.current : pageRef.current));
  const titles = { organization: organizationName, store: storeName, platform: "Archway Commerce" };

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
  }, [route]);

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
  }, [route]);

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

  return (
    <div className="md:grid md:grid-cols-[minmax(14rem,17rem)_minmax(0,1fr)]">
      <nav
        ref={navRef}
        aria-label="Settings"
        className={`${index ? "flex" : "hidden"} h-[calc(100dvh-var(--ds-header-h))] min-w-0 flex-col bg-surface md:sticky md:top-0 md:flex md:border-r md:border-line`}
      >
        <div className="shrink-0 space-y-1 px-3 pb-3 pt-1">
          <Link
            href={returnHref}
            aria-label="Back to admin"
            title="Back to admin"
            className="flex min-h-11 items-center gap-2 rounded-md px-2 text-base font-semibold hover:bg-hover"
          >
            <ChevronLeft className="size-4" aria-hidden />
            Settings
          </Link>
          <h1 className="px-2 pt-1 text-2xl font-semibold md:hidden">Settings</h1>
          <div className="flex min-h-11 items-center gap-2 rounded-md border border-line-strong bg-bg px-3 text-muted focus-within:ring-2 focus-within:ring-focus">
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
              className="min-h-11 min-w-0 flex-1 bg-transparent text-sm text-fg outline-none placeholder:text-muted"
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
                          aria-current={selected === id ? "page" : undefined}
                          onClick={() => {
                            saveRailScroll();
                            markChoice();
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
        <div className="flex shrink-0 items-center gap-3 border-t border-line px-4 py-3">
          <span aria-hidden className="archway-shell__avatar">{initialsOf(userName)}</span>
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">{userName}</p>
            <p className="truncate text-xs text-muted">{userRole}</p>
          </div>
        </div>
      </nav>
      <div ref={pageRef} className={`${index ? "hidden" : "block"} min-w-0 px-3 py-3 md:block md:px-5`}>
        <nav aria-label="Settings breadcrumb" className="mb-2 flex items-center gap-1.5 md:hidden">
          <Link
            href={listHref}
            aria-label="Back to Settings"
            onClick={markChoice}
            className="flex min-h-11 w-fit items-center gap-1 rounded-md px-2 text-sm font-medium hover:bg-hover"
          >
            <ChevronLeft className="size-4" aria-hidden />
            Settings
          </Link>
          {currentLabel && (
            <>
              <span aria-hidden className="text-muted">/</span>
              <span className="truncate text-sm text-muted">{currentLabel}</span>
            </>
          )}
        </nav>
        {children}
      </div>
    </div>
  );
}
