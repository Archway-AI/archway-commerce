"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type MouseEvent, type ReactNode } from "react";
import type { ConsoleFrameStore } from "@archwayai/console-kit/frame";
import { AppFrame, type FrameIconName, type FrameNav, type FrameNavItem } from "@archwayai/ui/frame";
import { findActiveEntry, isWithin } from "@archwayai/ui/helpers";
import { THEME_STORAGE_KEY } from "@archwayai/ui/persistence";
import type { ShellProps } from "@archwayai/ui/shell";
import { FrameSlotsProvider, type FramePageState } from "./frame-page.tsx";
import { SettingsReturnProvider, useSettingsReturnHref } from "./settings-return.tsx";
import { useConsoleFrame, type ConsoleFrameState } from "../lib/console-frame.ts";
import { formatInt } from "../lib/format.ts";
import { titleBarForPath, type AdminNavGroup, type AdminNavIconName, type AdminNavItem } from "../lib/nav.ts";
import { usePhoneLayout } from "../lib/phone-layout.ts";
import { markSettingsChoice } from "../lib/settings-focus.ts";
import { resolveActiveSettingsItem, type SettingsMenuItem } from "../lib/settings-rail.ts";

const CommandSearchDialog = dynamic(() => import("./command-search-dialog.tsx"), { ssr: false });

/** Commerce-specific 16x16 glyphs matching @archwayai/ui/frame stroke geometry for nav items not in @archwayai/ui's built-in GLYPHS set. */
const CUSTOM_NAV_GLYPHS: Readonly<Record<string, { name: "tag" | "document"; paths: ReactNode }>> = {
  "/discounts": {
    name: "tag",
    paths: (
      <>
        <path d="M2.5 8.2V3.5a1 1 0 0 1 1-1h4.7l5.3 5.3a1 1 0 0 1 0 1.4l-4.3 4.3a1 1 0 0 1-1.4 0L2.5 8.2z" />
        <circle cx="5.75" cy="5.75" r="0.75" fill="currentColor" stroke="none" />
      </>
    ),
  },
  "/content": {
    name: "document",
    paths: <path d="M3.5 2.5h6l3 3v8h-9zM9.5 2.5v3h3M5.8 8.2h4.4M5.8 10.8h3" />,
  },
};

function isCustomNavIcon(icon: AdminNavIconName): icon is "tag" | "document" {
  return icon === "tag" || icon === "document";
}

function CustomNavGlyph({ name, paths }: { name: "tag" | "document"; paths: ReactNode }) {
  return (
    <svg
      className="aui-frame-glyph"
      data-icon={name}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {paths}
    </svg>
  );
}

// React 19: ref is a plain prop, so spreading props forwards it straight to next/link.
// Every admin page is force-dynamic, so prefetch={false} prevents sidebar hover/mount from triggering
// background SSR fetches across heavy analytics/marketing/order routes.
function FrameLink({ href, onClick, children, className, ...rest }: ComponentProps<"a"> & { readonly href: string }) {
  const isTopLevelNav =
    typeof className === "string" &&
    (className.includes("aui-frame__item") || className.includes("aui-frame-menu__row")) &&
    !className.includes("aui-frame__item-page") &&
    !className.includes("aui-frame-menu__page");
  const customGlyph = isTopLevelNav ? CUSTOM_NAV_GLYPHS[href] : undefined;
  return (
    <Link
      {...(rest as Omit<ComponentProps<typeof Link>, "href">)}
      href={href}
      className={className}
      prefetch={false}
      onClick={(event: MouseEvent<HTMLAnchorElement>) => {
        onClick?.(event);
        if (isWithin("/settings", href.split("?")[0]!)) markSettingsChoice(event.currentTarget);
      }}
    >
      {customGlyph ? <CustomNavGlyph name={customGlyph.name} paths={customGlyph.paths} /> : null}
      {children}
    </Link>
  );
}

export type AdminShellClientProps = {
  hasSettings: boolean;
  /** Session key when signed in through Console (`<orgId>:<keyId>`), or null for standalone sign-in. */
  consoleSession: string | null;
  /** Console store id bound to this session when signed in through Console. */
  consoleStoreId?: string | undefined;
  /** The signed-in person or key, and the store it works in. */
  accountName: string;
  storeName: string;
  storeAction: { label: string; href: string };
  nav: readonly AdminNavGroup[];
  commands?: ShellProps["commands"];
  signOutAction: string;
  openOrdersCount?: number | undefined;
  pendingApprovalsCount?: number | undefined;
  children: ReactNode;
};

function subscribeTheme(notify: () => void) {
  const observer = new MutationObserver(notify);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-ds-mode"] });
  return () => observer.disconnect();
}
const isDark = () => document.documentElement.dataset.dsMode === "dark";

function toggleTheme() {
  const mode = isDark() ? "light" : "dark";
  document.documentElement.dataset.dsMode = mode;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // Keep the in-page choice even when the browser blocks persistence.
  }
}

const PENDING_APPROVALS = "/approvals?status=pending";

/** Ensures the top-bar avatar label and initials derive cleanly from the authenticated user's name. */
export function resolveAccountDisplayName(name: string | null | undefined): string {
  const trimmed = typeof name === "string" ? name.trim() : "";
  return trimmed || "Account";
}

/** Formats a sidebar counter cleanly: exact integer up to 999, capped to "999+" above so large backlogs stay compact. */
export function formatNavCount(count: number | undefined): number | string | undefined {
  if (!count || count <= 0) return undefined;
  return count > 999 ? "999+" : count;
}

function navCountBadge(count: number | undefined, singular: string, plural: string): number | undefined {
  const formatted = formatNavCount(count);
  if (formatted === undefined) return undefined;
  if (typeof formatted === "number") return formatted;
  const exact = formatInt(count);
  const label = `${exact} ${count === 1 ? singular : plural}`;
  return (<span title={label} aria-label={label}>{formatted}</span>) as unknown as number;
}

/** Matches the active Commerce store inside Console's frame list, preferring exact Console store id then host/name. */
export function findActiveConsoleStore(
  consoleFrame: ConsoleFrameState,
  storeName: string,
  consoleStoreId?: string | null,
): ConsoleFrameStore | null {
  if (typeof consoleFrame !== "object") return null;
  if (consoleStoreId) {
    return consoleFrame.stores.find((s) => s.id === consoleStoreId) ?? null;
  }
  const normalized = storeName.trim().toLowerCase();
  const archwayStores = consoleFrame.stores.filter((s) => s.host === "archway");
  const exact = archwayStores.find((s) => s.name.trim().toLowerCase() === normalized);
  if (exact) return exact;
  const commerceApp = consoleFrame.apps.find((a) => a.slug === "commerce");
  const candidates = commerceApp
    ? archwayStores.filter((s) => commerceApp.storeIds.includes(s.id))
    : archwayStores;
  return candidates.length === 1 ? candidates[0]! : null;
}

function AdminShellFrame({
  nav,
  commands = [],
  consoleSession,
  consoleStoreId,
  accountName,
  storeName,
  storeAction,
  signOutAction,
  inSettings,
  openOrdersCount,
  pendingApprovalsCount = 0,
  children,
}: AdminShellClientProps & { inSettings: boolean }) {
  const pathname = usePathname() ?? "/";
  const section = useSearchParams().get("section");
  const phone = usePhoneLayout();
  const dark = useSyncExternalStore(subscribeTheme, isDark, () => false);
  const returnHref = useSettingsReturnHref();
  const consoleFrame = useConsoleFrame(consoleSession);
  const activeConsoleStore = findActiveConsoleStore(consoleFrame, storeName, consoleStoreId);
  const isShadowStore = activeConsoleStore?.isShadow === true;
  const [page, setPage] = useState<FramePageState | null>(null);
  const [settingsColumn, setSettingsColumn] = useState<HTMLElement | null>(null);
  const [settingsHref, setSettingsHref] = useState("/settings");
  const [settingsRailItems, setSettingsRailItems] = useState<readonly SettingsMenuItem[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchReturnFocusRef = useRef<HTMLElement | null>(null);
  const signOutForm = useRef<HTMLFormElement>(null);

  const syncSettingsItems = useCallback((next: readonly SettingsMenuItem[]) => {
    setSettingsRailItems((prev) =>
      prev.length === next.length && prev.every((item, i) => item.id === next[i]?.id && item.href === next[i]?.href)
        ? prev
        : next,
    );
  }, []);

  const openSearch = useCallback(() => {
    searchReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSearchOpen(true);
  }, [setSearchOpen]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (searchOpen) setSearchOpen(false);
        else openSearch();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [searchOpen, openSearch]);

  // A page gives its own title once it is here. Until then, and for the address before it, the title comes from the address.
  const given = page?.pathname === pathname ? page : undefined;
  const settingsIndex = pathname === "/settings" && !section;
  const bar = settingsIndex && phone ? { title: "Settings", back: undefined } : given ?? titleBarForPath(pathname, nav);

  const ordersBadge = navCountBadge(openOrdersCount, "open unfulfilled order", "open unfulfilled orders");
  const approvalsBadge = navCountBadge(pendingApprovalsCount, "pending approval", "pending approvals");
  const frameItem = (item: AdminNavItem): FrameNavItem => ({
    id: item.id,
    label: item.label,
    href: item.href,
    ...(isCustomNavIcon(item.icon) ? {} : { icon: item.icon as FrameIconName }),
    ...(item.id === "orders" && ordersBadge !== undefined ? { count: ordersBadge } : {}),
    ...(item.children ? { pages: item.children } : {}),
  });
  const settingsItems = nav.filter((g) => g.group === "Settings").flatMap((g) => g.items);
  const settings = settingsItems.find((item) => item.id === "settings");
  const approvals = pendingApprovalsCount > 0 || settingsItems.some((item) => item.id === "approvals");
  const current = findActiveEntry([...nav], pathname, { homeHref: "/" });

  const activeSettingsId = !settingsIndex ? resolveActiveSettingsItem(settingsRailItems, pathname, section) : undefined;
  const resolvedSettingsHref = activeSettingsId ? `/settings?selected=${encodeURIComponent(activeSettingsId)}` : settingsHref;

  const frameNav: FrameNav = inSettings
    ? {
        kind: "list",
        label: "Settings",
        // On a phone the settings list is a page of its own, so a settings page goes back to it first.
        back: phone && !settingsIndex ? { label: "Back to Settings", href: resolvedSettingsHref } : { label: "Back to admin", href: returnHref },
        children: <div ref={setSettingsColumn} className="h-full" />,
      }
    : {
        kind: "menu",
        ...(current ? { currentId: current.id } : {}),
        groups: [
          { items: nav.filter((g) => g.group !== "Settings").flatMap((g) => g.items.map(frameItem)) },
          ...(approvals
            ? [{ items: [{ id: "approvals", label: "Approvals", href: pendingApprovalsCount > 0 ? PENDING_APPROVALS : "/approvals", icon: "check" as const, ...(approvalsBadge !== undefined ? { count: approvalsBadge } : {}) }] }]
            : []),
        ],
        ...(settings ? { settings: { id: settings.id, label: "Store settings", href: settings.href } } : {}),
      };

  return (
    <FrameSlotsProvider
      setPage={setPage}
      settingsColumn={settingsColumn}
      setSettingsHref={setSettingsHref}
      setSettingsItems={syncSettingsItems}
      isShadowStore={isShadowStore}
    >
      <AppFrame
        appSlug="commerce"
        appName="Commerce"
        console={consoleFrame}
        nav={frameNav}
        title={bar.title}
        {...(bar.back ? { back: bar.back } : {})}
        store={{ kind: "fixed", name: storeName, host: "archway" }}
        search={{ label: "Search store", shortcut: "⌘K", onOpen: openSearch }}
        {...(pendingApprovalsCount > 0 ? { approvals: { href: PENDING_APPROVALS, count: pendingApprovalsCount } } : {})}
        account={{
          name: resolveAccountDisplayName(accountName),
          items: [
            storeAction,
            { label: dark ? "Use light mode" : "Use dark mode", onSelect: toggleTheme },
            { label: "Sign out", onSelect: () => signOutForm.current?.requestSubmit() },
          ],
        }}
        LinkComponent={FrameLink}
        mainId="admin-main"
      >
        {isShadowStore && (
          <div
            role="status"
            data-testid="shadow-store-banner"
            className="mb-3 flex flex-wrap items-center gap-2 rounded-[var(--radius-md)] border border-warning/30 bg-[var(--ds-warning-soft)] px-3 py-2 text-xs text-warning"
          >
            <span className="inline-flex items-center gap-1.5 rounded-full bg-warning/15 px-2 py-0.5 font-semibold tracking-tight text-warning">
              <span className="size-1.5 rounded-full bg-[var(--ds-warning-dot)]" aria-hidden />
              Shadow
            </span>
            <span className="font-medium">
              Shadow store — live emails, shipments, and webhooks are fenced.
            </span>
          </div>
        )}
        {children}
      </AppFrame>
      <form ref={signOutForm} method="post" action={signOutAction} hidden />
      {searchOpen && (
        <CommandSearchDialog onOpenChange={setSearchOpen} nav={nav} commands={commands} returnFocusRef={searchReturnFocusRef} />
      )}
    </FrameSlotsProvider>
  );
}

const SETTINGS_PAGES = ["/settings", "/users", "/keys", "/approvals"];

export function AdminShell(props: AdminShellClientProps) {
  const pathname = usePathname() ?? "/";
  const inSettings = props.hasSettings && SETTINGS_PAGES.some((base) => isWithin(base, pathname));
  return (
    <SettingsReturnProvider inSettings={inSettings}>
      <AdminShellFrame {...props} inSettings={inSettings} />
    </SettingsReturnProvider>
  );
}
