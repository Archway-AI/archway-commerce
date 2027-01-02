"use client";

import { TriangleAlert } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { createContext, useCallback, useContext, useRef, useState, useEffect, type MouseEvent, type ComponentProps, type ReactNode } from "react";
import type { Role } from "../lib/session.ts";
import type { ConsoleFrameStore } from "@archwayai/console-kit/frame";
import { AppFrame, PageActions, type FrameIconName, type FrameNav, type FrameNavItem } from "@archwayai/ui/frame";
import { findActiveEntry, isWithin } from "@archwayai/ui/helpers";
import { THEME_STORAGE_KEY } from "@archwayai/ui/persistence";
import type { ShellProps } from "@archwayai/ui/shell";

import { requestLeave } from "./save-bar.tsx";
import { FrameSlotsProvider, type PageNotice, type FramePageState } from "./frame-page.tsx";
import { SettingsReturnProvider, useSettingsReturnHref } from "./settings-return.tsx";
import { useConsoleFrame, type ConsoleFrameState } from "../lib/console-frame.ts";
import { settingsCommands } from "../lib/settings-commands.ts";
import { createPaletteSearch, mergeCommandEntries, searchLiveRecords, type CommandEntry } from "../lib/command-search.ts";
import { formatInt } from "../lib/format.ts";
import { titleBarForPath, type AdminNavGroup, type AdminNavIconName, type AdminNavItem } from "../lib/nav.ts";
import { usePhoneLayout } from "../lib/phone-layout.ts";
import { markSettingsChoice } from "../lib/settings-focus.ts";
import { resolveActiveSettingsItem, type SettingsMenuItem } from "../lib/settings-rail.ts";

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

// The frame accepts numeric counts only. Preserve the full accessible count when the rail is capped.
const LargeCounts = createContext<Record<string, string>>({});

// React 19: ref is a plain prop, so spreading props forwards it straight to next/link.
// Every admin page is force-dynamic, so prefetch={false} prevents sidebar hover/mount from triggering
// background SSR fetches across heavy analytics/marketing/order routes.
function FrameLink({ href, onClick, children, className, ...rest }: ComponentProps<"a"> & { readonly href: string }) {
  const countLabel = useContext(LargeCounts)[href];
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
      {isTopLevelNav && countLabel && <span title={countLabel} aria-label={countLabel} className="ml-auto">999+</span>}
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
  role?: Role;
  organizationName?: string;
  accountName: string;
  accountEmail?: string | undefined;
  storeName: string;
  storeAction: { label: string; href: string } | null;
  nav: readonly AdminNavGroup[];
  commands?: ShellProps["commands"];
  signOutAction: string;
  openOrdersCount?: number | undefined;
  pendingApprovalsCount?: number | undefined;
  children: ReactNode;
};

type Theme = "light" | "dark" | "auto";

function storedTheme(): Theme {
  try {
    const mode = localStorage.getItem(THEME_STORAGE_KEY);
    if (mode === "dark" || mode === "light") return mode;
  } catch {
    // Storage may be unavailable during rendering or in private browsing.
  }
  return "auto";
}

function useAccountTheme() {
  const [value, setValue] = useState<Theme>(storedTheme);
  useEffect(() => {
    const system = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      document.documentElement.dataset.dsMode = value === "auto" ? (system.matches ? "dark" : "light") : value;
    };
    apply();
    if (value === "auto") system.addEventListener("change", apply);
    return () => system.removeEventListener("change", apply);
  }, [value]);

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === THEME_STORAGE_KEY || event.key === null) setValue(storedTheme());
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);

  function onChange(next: Theme) {
    setValue(next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // The choice still applies to this tab if storage is unavailable.
    }
  }
  return { value, onChange };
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
  const named = archwayStores.filter((s) => s.name.trim().toLowerCase() === normalized);
  // A name found outside Commerce must not fall through to an unrelated installation.
  const matches = named.length ? named : archwayStores;
  const commerceApp = consoleFrame.apps.find((a) => a.slug === "commerce");
  const candidates = commerceApp
    ? matches.filter((s) => commerceApp.storeIds.includes(s.id))
    : matches;
  return candidates.length === 1 ? candidates[0]! : null;
}

function AdminShellFrame({
  nav,
  commands = [], role,
  consoleSession,
  consoleStoreId,
  accountName,
  accountEmail,
  organizationName,
  storeName,
  storeAction,
  signOutAction,
  inSettings,
  openOrdersCount,
  pendingApprovalsCount,
  children,
}: AdminShellClientProps & { inSettings: boolean }) {
  const currentPath = usePathname();
  const pathname = currentPath ?? "/";
  const searchParams = useSearchParams();
  const section = searchParams.get("section");
  const phone = usePhoneLayout();
  const theme = useAccountTheme();
  const recentPaths = useRef<string[]>([]);
  useEffect(() => {
    recentPaths.current = [pathname, ...recentPaths.current.filter(path => path !== pathname)].slice(0, 6);
  }, [pathname]);
  const returnHref = useSettingsReturnHref();
  const consoleFrame = useConsoleFrame(consoleSession);
  const activeConsoleStore = findActiveConsoleStore(consoleFrame, storeName, consoleStoreId);
  const showStore = consoleFrame !== "none" || (organizationName ?? storeName) !== storeName;
  const isShadowStore = consoleFrame === "none" ? false : activeConsoleStore?.isShadow ?? null;
  const [notice, setNotice] = useState<PageNotice | null>(null);
  const [page, setPage] = useState<FramePageState | null>(null);
  const [settingsColumn, setSettingsColumn] = useState<HTMLElement | null>(null);
  const [settingsHref, setSettingsHref] = useState("/settings");
  const [settingsRailItems, setSettingsRailItems] = useState<readonly SettingsMenuItem[]>([]);
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  const [badges, setBadges] = useState<HTMLDivElement | null>(null);
  const router = useRouter();
  const signOutForm = useRef<HTMLFormElement>(null);

  const syncSettingsItems = useCallback((next: readonly SettingsMenuItem[]) => {
    setSettingsRailItems((prev) =>
      prev.length === next.length && prev.every((item, i) => item.id === next[i]?.id && item.href === next[i]?.href)
        ? prev
        : next,
    );
  }, []);

  // Promote only the Console picker here. The account menu retains any local action.
  const picker = consoleSession && storeAction && /^https?:\/\//.test(storeAction.href) && URL.canParse?.(storeAction.href)
    ? { label: storeAction.label, onSelect: () => requestLeave(() => window.location.assign(storeAction.href)) }
    : null;

  const [beginSearch] = useState(createPaletteSearch);
  const searchScope = JSON.stringify([
    consoleSession, consoleStoreId, role, organizationName, storeName, activeConsoleStore?.id,
    typeof consoleFrame === "object" ? consoleFrame.org.id : consoleFrame,
  ]);
  async function search(query: string, signal: AbortSignal) {
    const entries: CommandEntry[] = commands.map(cmd => ({ ...cmd, group: cmd.group ?? "Actions" }));
    // Search also matches href. Keep the external address only in the selection handler.
    if (picker) entries.push({ id: "cmd-switch-store", label: picker.label, href: "", group: "Actions", aliases: "change store" });
    for (const item of nav.flatMap(group => group.items)) {
      entries.push({ ...item, group: "Pages" });
      for (const child of item.children ?? []) entries.push({ ...child, group: item.label });
    }
    entries.push(...settingsCommands(role));
    if (!query.trim()) {
      for (const path of recentPaths.current) {
        const page = entries.find(item => item.href === path && item.group !== "Create");
        if (page) entries.push({ ...page, group: "Recent" });
      }
    }
    if (signal.aborted) return [];
    const request = beginSearch(document.querySelector(".aui-frame-search"), searchScope, query);
    // Cancel intermediate keystrokes before starting the list reads.
    if (query.trim().length >= 2) await new Promise(resolve => setTimeout(resolve, 180));
    if (signal.aborted || !request.current()) return [];
    let incomplete = false;
    const records = await searchLiveRecords(query, signal, request.recent(), () => { incomplete = true; });
    if (signal.aborted || !request.current()) return [];
    const results = mergeCommandEntries(entries, records, query);
    // The shared frame displays its existing failure state for a rejected search.
    if (incomplete && !results.length) {
      request.failed();
      throw new Error("Search incomplete");
    }
    return results.map((entry, index) => ({
      hint: incomplete && index === 0 ? "Partial results" : undefined,
      id: entry.id, label: entry.label, detail: entry.subtitle, group: entry.group,
      onSelect: picker && entry.id === "cmd-switch-store"
        ? picker.onSelect
        : () => requestLeave(() => router.push(entry.href)),
    }));
  }

  // A page gives its own title once it is here. Until then, and for the address before it, the title comes from the address.
  const given = page?.pathname === pathname ? page : undefined;
  const settingsIndex = pathname === "/settings" && !section;
  const bar = settingsIndex && phone ? { title: "Settings", back: undefined } : given ?? titleBarForPath(pathname, nav);

  // Only promote the picker on these lists, with an exact current store and another visible installation.
  // A name match is enough for display, never for deciding that a switch is available.
  const storeIds = typeof consoleFrame === "object" ? consoleFrame.apps.find(app => app.slug === "commerce")?.storeIds : undefined;
  const showPicker = currentPath && ["/", "/orders", "/drafts", "/returns"].includes(currentPath) && !bar.back &&
    typeof consoleFrame === "object" && (consoleFrame.org.role === "owner" || consoleFrame.org.role === "admin") &&
    consoleStoreId && activeConsoleStore?.id === consoleStoreId && storeIds?.includes(consoleStoreId) &&
    consoleFrame.stores.some(store => store.id !== consoleStoreId && storeIds.includes(store.id));

  const ordersBadge = formatNavCount(openOrdersCount);
  const approvalsBadge = formatNavCount(pendingApprovalsCount);
  const frameItem = (item: AdminNavItem): FrameNavItem => ({
    id: item.id,
    label: item.label,
    href: item.href,
    ...(item.id === "finance" ? { pages: item.children?.filter(child => child.id === "payouts") ?? [] } : {}),
    ...(isCustomNavIcon(item.icon) ? {} : { icon: item.icon as FrameIconName }),
    ...(item.id === "orders" && openOrdersCount === undefined ? { countLoading: true } : {}),
    ...(item.id === "orders" && typeof ordersBadge === "number" ? { count: ordersBadge } : {}),

  });
  const settingsItems = nav.filter((g) => g.group === "Settings").flatMap((g) => g.items);
  const settings = settingsItems.find((item) => item.id === "settings");
  const approvals = pendingApprovalsCount !== undefined && pendingApprovalsCount > 0 || settingsItems.some((item) => item.id === "approvals");
  const current = findActiveEntry([...nav], pathname, { homeHref: "/" });

  const items = nav.filter(g => g.group !== "Settings").flatMap(g => g.items);
  const group = (...ids: string[]) => ids.flatMap(id => items.filter(item => item.id === id).map(frameItem));
  const parent = items.find(item => item.children?.some(child => isWithin(child.href, pathname)) || item.href === pathname);
  const pages = parent?.children && parent.id !== "analytics" ? [
    ...(parent.id === "content" ? [] : [{ id: parent.id, label: parent.id === "finance" ? "Summary" : parent.label, href: parent.href }]),
    ...parent.children.map(child => child.id === given?.tabCount?.id ? { ...child, count: given.tabCount.value, showZero: true } : child),
  ] : [];
  const inventoryList = ["/inventory/levels", "/inventory/purchase-orders", "/inventory/transfers", "/inventory/waitlist"].includes(pathname);
  const groupEditor = pathname === "/segments" && (searchParams.has("id") || searchParams.has("new"));
  const tab = groupEditor || given?.hideTabs ? undefined : pages.find(item => item.href === (inventoryList ? "/inventory" : pathname));
  const activeSettingsId = !settingsIndex ? resolveActiveSettingsItem(settingsRailItems, pathname, section) : undefined;
  const resolvedSettingsHref = activeSettingsId ? `/settings?selected=${encodeURIComponent(activeSettingsId)}` : settingsHref;

  const frameNav: FrameNav = inSettings
    ? {
        kind: "list",
        label: "Settings",
        // On a phone the settings list is a page of its own, so a settings page goes back to it first.
        back: phone && !settingsIndex ? { label: "Back to Settings", href: resolvedSettingsHref } : { label: "Commerce", href: returnHref },
        children: <div ref={setSettingsColumn} className="h-full" />,
      }
    : {
        kind: "menu",
        ...(pathname === "/approvals" ? { currentId: "home" } : (parent ?? current) ? { currentId: (parent ?? current)!.id } : {}),
        groups: [
          { items: group("home", "orders", "products", "customers") },
          { label: "Sell", items: group("discounts", "content", "markets", "marketing") },
          { label: "Money", items: group("finance", "analytics") },
          ...(approvals
            ? [{ items: [{ id: "approvals", label: "Approvals", href: pendingApprovalsCount !== undefined && pendingApprovalsCount > 0 ? PENDING_APPROVALS : "/approvals", icon: "check" as const, countLoading: pendingApprovalsCount === undefined, ...(typeof approvalsBadge === "number" ? { count: approvalsBadge } : {}) }] }]
            : []),
        ],
        ...(settings ? { settings: { id: settings.id, label: "Store settings", href: settings.href } } : {}),
      };

  return (
    <FrameSlotsProvider setNotice={setNotice} actions={actions} badges={badges} setPage={setPage} settingsColumn={settingsColumn} setSettingsHref={setSettingsHref} setSettingsItems={syncSettingsItems} isShadowStore={isShadowStore} storeStatusLoading={consoleFrame === "loading"}>
      <LargeCounts.Provider value={{
        ...(ordersBadge === "999+" ? { "/orders": `${formatInt(openOrdersCount)} open unfulfilled orders` } : {}),
        ...(approvalsBadge === "999+" ? { [PENDING_APPROVALS]: `${formatInt(pendingApprovalsCount)} pending approvals` } : {}),
      }}>
      <AppFrame
        {...(notice && !isShadowStore && !notice.onDismiss ? { notice: { ...notice, text: [notice.lead, notice.text].filter(Boolean).join(" ") } } : {})}
        appSlug="commerce"
        appName="Commerce"
        console={consoleFrame}
        nav={frameNav}
        {...(consoleFrame === "loading" ? {} : { organizationName: organizationName ?? storeName })}
        title={tab && parent && pathname !== "/subscriptions" ? parent.label : bar.title}
        actions={{ content: <div ref={setActions} className="flex min-w-0 flex-wrap items-center justify-end gap-2 empty:hidden" /> }}
        titleBadge={<>
          <div ref={setBadges} className="flex flex-wrap items-center gap-2 empty:hidden" />
          {/* Console can answer after someone has aimed at a page action. Keep the switch beside the title. */}
          {picker && showPicker && (
            <button type="button" className="aui-frame-button max-sm:px-2!" aria-label={picker.label} title={picker.label} onClick={picker.onSelect}>
              <span className="sm:hidden">Switch store</span>
              <span className="hidden sm:inline">{picker.label}</span>
            </button>
          )}
        </>}
        {...(tab ? { tabs: { pages, currentId: tab.id } } : {})}
        {...(!tab && bar.back ? { back: bar.back } : {})}
        {...(showStore ? { store: {
          kind: "fixed" as const, name: activeConsoleStore?.name ?? storeName, host: activeConsoleStore?.host ?? "archway",
        } } : {})}
        search={{
          label: "Search Commerce",
          shortcut: "⌘K",
          groups: [{ heading: "Commerce search · First 50 each for returns, transfers, pages and posts", onSearchApp: search }],
        }}
        {...(pendingApprovalsCount !== undefined && pendingApprovalsCount > 0 ? { approvals: { href: PENDING_APPROVALS, count: pendingApprovalsCount } } : {})}
        account={{
          name: resolveAccountDisplayName(accountName),
          ...(accountEmail ? { email: accountEmail } : {}),
          theme,
          items: [
            ...(storeAction ? [{ ...storeAction, icon: "store" as const }] : []),
            { label: "Sign out", icon: "arrow", onSelect: () => requestLeave(() => signOutForm.current?.requestSubmit()) },
          ],
        }}
        LinkComponent={FrameLink}
        mainId="admin-main"
      >
        {inSettings && !phone && !bar.back && <PageActions back={null} />}
        {isShadowStore === null && consoleFrame !== "loading" && (
          <PageWarning
            lead="Store status unknown"
            text={consoleFrame === "unavailable"
              ? "Actions may be live. Reload when Console is back and check the store before making changes."
              : "Actions may be live. Verify the store in Console before proceeding."}
          />
        )}
        {isShadowStore && <PageWarning lead="Test store" text="Live emails, shipments and events are paused." />}
        {notice && (isShadowStore || notice.onDismiss) && <PageWarning {...notice} />}
        {children}
      </AppFrame>
      </LargeCounts.Provider>
      <form ref={signOutForm} method="post" action={signOutAction} hidden />
    </FrameSlotsProvider>
  );
}

const SETTINGS_PAGES = ["/settings", "/users", "/keys"];

export function AdminShell(props: AdminShellClientProps) {
  const pathname = usePathname() ?? "/";
  const inSettings = props.hasSettings && SETTINGS_PAGES.some((base) => isWithin(base, pathname));
  return (
    <SettingsReturnProvider inSettings={inSettings}>
      <AdminShellFrame {...props} inSettings={inSettings} />
    </SettingsReturnProvider>
  );
}

function PageWarning({ lead, text, action, onDismiss }: PageNotice) {
  return (
    <div role="status" className="aui-frame__notice">
      <TriangleAlert size={16} aria-hidden className="shrink-0 text-warning" />
      <span>{lead && <strong>{lead}</strong>} {text}</span>
      {action && <button type="button" className="aui-frame-button" disabled={action.disabled} onClick={() => action.onSelect()}>{action.label}</button>}
      {onDismiss && <button type="button" className="aui-frame-button" onClick={onDismiss}>Dismiss</button>}
    </div>
  );
}
