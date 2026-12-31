"use client";

import { Disclosure } from "@archwayai/ui/ui";
import {
  Banknote, ClipboardList, Handshake, Languages, MapPin, PanelsTopLeft, ShieldCheck, Store,
  Bell, Blocks, Boxes, ListChecks, RotateCcw, Braces, ChartNoAxesCombined, CheckCheck, CircleDollarSign,
  ContactRound, Container, CreditCard, Database, FileText, Globe, Globe2, Image, KeyRound,
  Mail, Network, Receipt, Search, ShoppingCart, SlidersHorizontal, Truck, Users, Wallet, X,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useFrameSlots } from "../../../components/frame-page.tsx";

import { usePhoneLayout } from "../../../lib/phone-layout.ts";
import { markSettingsChoice } from "../../../lib/settings-focus.ts";
import {
  filterSettingsMenuItems,
  resolveActiveSettingsItem,
  type SettingsMenuItem,

} from "../../../lib/settings-rail.ts";


export type MenuItem = SettingsMenuItem;

const ICONS: Record<string, LucideIcon> = {
  payouts: Banknote, "partner-billing": Handshake, plan: ClipboardList, billing: PanelsTopLeft,
  locations: MapPin, "sales-channels": Store, languages: Languages, "customer-privacy": ShieldCheck,
  users: Users, approvals: CheckCheck, general: Store, payments: CreditCard, checkout: ShoppingCart,
  "customer-accounts": ContactRound, shipping: Truck, taxes: Receipt, markets: Globe2, apps: Blocks, "bulk-operations": ListChecks,
  domains: Globe, "customer-events": ChartNoAxesCombined, notifications: Bell, "custom-data": Boxes,
  "return-policy": RotateCcw, search: Search, policies: FileText, media: Image, email: Mail, "payment-provider": Wallet, hosting: Container,
  "server-events": Network, agentic: CircleDollarSign, "api-access": KeyRound, data: Database,
  import: Database, filters: SlidersHorizontal,
};

const menuOrder = [
  "general", "users", "plan", "domains", "languages", "payments", "checkout", "customer-accounts",
  "shipping", "taxes", "return-policy", "notifications", "customer-privacy", "custom-data", "search",
  "apps", "customer-events", "import",
];
function position(id: string) {
  const rank = menuOrder.indexOf(id);
  return rank < 0 ? menuOrder.length : rank;
}

const groups = [
  { title: "Store", ids: menuOrder.slice(0, 5) },
  { title: "Selling", ids: menuOrder.slice(5, 11) },
  { title: "Messages and data", ids: menuOrder.slice(11, 15) },
  { title: "Connect", ids: menuOrder.slice(15) },
];
const RAIL_SCROLL_KEY = "archway.settings.railScroll";

const MoreSlot = createContext<HTMLDivElement | null>(null);

export function SettingsMore({ children }: { children: ReactNode }) {
  const slot = useContext(MoreSlot);
  if (slot) return createPortal(children, slot);
  return <Disclosure summary="More" className="md:hidden">{children}</Disclosure>;
}

export function SettingsMenu({
  items, loadFailed, storeName, children,
}: {
  items: MenuItem[];
  loadFailed: boolean;
  storeName: string;
  domain: string | null;
  children: ReactNode;
}) {
  const [moreSlot, setMoreSlot] = useState<HTMLDivElement | null>(null);
  const pathname = usePathname();
  const params = useSearchParams();
  const phone = usePhoneLayout();
  const { settingsColumn, setSettingsHref } = useFrameSlots();
  const route = `${pathname}?${params}`;
  const [filter, setFilter] = useState({ route, text: "" });
  if (filter.route !== route) setFilter({ route, text: "" });
  const filtered = filterSettingsMenuItems(items, filter.text)
    .map(item => item.id === "search" ? { ...item, scope: "store" as const } : item)
    .sort((a, b) => position(a.id) - position(b.id));
  const results = filter.text ? filtered : filtered.filter(item => !menuOrder.includes(item.id));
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
  useEffect(() => setSettingsHref(listHref), [setSettingsHref, listHref]);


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
      if (!target) return;
      const disclosure = target.closest("details");
      if (disclosure) disclosure.open = true;
      target.scrollIntoView({ block: "start" });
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

  const menuLink = ({ id, label, href }: MenuItem) => {
    const Icon = ICONS[id] ?? Braces;
    return (
      <li key={id}>
        <Link href={href} prefetch={false} aria-current={selected === id ? "page" : undefined}
          onClick={() => { saveRailScroll(); markSettingsChoice(); }}
          className="flex min-h-11 items-center gap-2 rounded-md px-2 py-1 text-sm text-muted hover:bg-hover aria-[current=page]:bg-surface-strong aria-[current=page]:font-medium aria-[current=page]:text-fg md:min-h-9">
          <Icon className="size-4 shrink-0" aria-hidden />
          {label}
        </Link>
      </li>
    );
  };

  const list = (
    <div className="flex h-full min-w-0 flex-col">
      <div
        ref={railScrollRef}
        onScroll={saveRailScroll}
        data-testid="settings-rail-scroll"
        className="min-h-0 flex-1 overflow-y-auto px-3 pb-3"
      >
        {!filter.text && groups.map(({ title, ids }) => {
          const rows = filtered.filter(({ id }) => ids.includes(id));
          return rows.length > 0 && (
            <section key={title} aria-label={title} className="py-1.5">
              <h2 className="px-2 py-1 text-xs font-medium text-muted">{title}</h2>
              <ul>{rows.map(menuLink)}</ul>
            </section>
          );
        })}
        <Disclosure summary="More" className="px-2 py-2 text-sm"
          key={route} open={items.some(item => item.id === selected && !menuOrder.includes(item.id))}
          onToggle={event => { if (!event.currentTarget.open) setFilter({ route, text: "" }); }}>
      <div className="py-2">
        <div className="flex min-h-9 items-center gap-2 rounded-md border border-line-strong bg-bg px-3 text-muted focus-within:ring-2 focus-within:ring-focus">
          <Search aria-hidden className="size-4 shrink-0" />
          <input
            ref={searchInputRef}
            type="search"
            aria-label="Search settings"
            placeholder="Search settings" title={storeName}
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
          <div ref={setMoreSlot} hidden={!!filter.text} />
          <ul id="archway-commerce">{results.map(menuLink)}</ul>
        </Disclosure>
        {loadFailed && <p role="alert" className="banner banner-err">The settings menu could not be loaded. <button className="underline" onClick={() => window.location.reload()}>Try again</button></p>}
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
      <div className={index ? "hidden md:block" : undefined}><MoreSlot.Provider value={moreSlot}>{children}</MoreSlot.Provider></div>
    </>
  );
}
