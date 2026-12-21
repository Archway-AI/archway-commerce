"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import {
  BarChart3,
  ChevronDown,
  ChevronRight,
  FileText,
  Globe,
  Home,
  Inbox,
  Landmark,
  Megaphone,
  Moon,
  Percent,
  Search,
  Settings,
  ShieldCheck,
  Sun,
  Tag,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  Header,
  NavUser,
  OrgSwitcher,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarProvider,
  SidebarTrigger,
  findActiveEntry,
  isCurrent,
  isWithin,
  useSidebar,
  type LinkProps,
  type ShellNavGroup,
  type ShellNavItem,
  type ShellProps,
} from "@archwayai/ui/shell";
import { THEME_STORAGE_KEY } from "@archwayai/ui/persistence";
import { BrandMark, PRODUCT_LOCKUP } from "./brand-mark.tsx";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.tsx";
import { SimpleTooltip, TooltipProvider } from "./ui/tooltip.tsx";
import { SettingsReturnProvider } from "./settings-return.tsx";
import { Badge } from "./ui/badge.tsx";
import { resolveSubmenuExpanded, searchTriggerPlacement } from "../lib/shell-state.ts";

const ICON_MAP: Record<string, LucideIcon> = {
  home: Home,
  inbox: Inbox,
  tag: Tag,
  users: Users,
  megaphone: Megaphone,
  percent: Percent,
  "file-text": FileText,
  globe: Globe,
  landmark: Landmark,
  "bar-chart-3": BarChart3,
  settings: Settings,
  "shield-check": ShieldCheck,
};

function NavIcon({ name }: { name: string | undefined }) {
  const Icon = (name && ICON_MAP[name]) || Home;
  return <Icon className="size-4 shrink-0" aria-hidden="true" data-lucide-nav={name ?? "home"} />;
}

// React 19: ref is a plain prop, so spreading props forwards it straight to next/link.
function NextLink({ href, ...rest }: LinkProps) {
  return <Link href={href} {...(rest as Omit<ComponentProps<typeof Link>, "href">)} />;
}

export type AdminShellClientProps = Omit<
  ShellProps,
  "LinkComponent" | "currentPath" | "product" | "breadcrumbs" | "mainId" | "utilities" | "children"
> & {
  hasSettings: boolean;
  openOrdersCount?: number | undefined;
  pendingApprovalsCount?: number | undefined;
  children: ReactNode;
};

// Leave data-rail unset until hydration so the pre-paint data-sidebar preference controls desktop width.
// The mobile drawer always needs full labels and submenu controls.
function useAdminSidebar() {
  const { hydrated, viewport, rail, overlayOpen, setOpenMobile } = useSidebar();
  return {
    hydrated,
    viewport: hydrated ? viewport : "desktop",
    rail: hydrated && viewport !== "mobile" && rail,
    overlayOpen: hydrated && overlayOpen,
    setOpenMobile,
  };
}

function SidebarNavRow({
  item,
  currentPath,
  activeId,
  badgeCount,
  settingsRail,
  manualExpanded,
  onToggleSubmenu,
}: {
  item: ShellNavItem;
  currentPath: string;
  activeId: string | undefined;
  badgeCount?: number | undefined;
  settingsRail: boolean;
  manualExpanded: Readonly<Record<string, boolean | undefined>>;
  onToggleSubmenu: (id: string, currentlyExpanded: boolean) => void;
}) {
  const { rail, viewport, setOpenMobile } = useAdminSidebar();
  const children = item.children ?? [];
  const childActive = children.some((c) => c.id === activeId || isWithin(c.href, currentPath));
  const parentExact = activeId === item.id || (item.href !== "/" && isWithin(item.href, currentPath));
  const isActiveBranch = parentExact || childActive;
  const expanded = resolveSubmenuExpanded({
    itemId: item.id,
    hasChildren: children.length > 0,
    isActiveBranch,
    manualState: manualExpanded,
    rail,
    settingsRail,
  });
  const rowActive = activeId === item.id || (rail && childActive);
  const showDisclosure = !settingsRail && !rail && children.length > 0;
  const subId = `nav-sub-${item.id}`;

  const button = (
    <SidebarMenuButton asChild isActive={rowActive} tooltip={settingsRail ? "" : item.label}>
      <NextLink
        href={item.href}
        onClick={() => { if (viewport === "mobile") setOpenMobile(false); }}
        aria-current={isCurrent(item.href, currentPath) ? "page" : undefined}
        className={showDisclosure ? "pr-7" : undefined}
      >
        <NavIcon name={item.icon} />
        <span className="archway-shell__label min-w-0 flex-1 truncate">{item.label}</span>
        {!settingsRail && !rail && typeof badgeCount === "number" && badgeCount > 0 && (
          <span className={`archway-shell__label ml-auto rounded-full bg-surface-strong px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-fg ${showDisclosure ? "mr-5" : ""}`}>
            {badgeCount}
          </span>
        )}
      </NextLink>
    </SidebarMenuButton>
  );

  return (
    <SidebarMenuItem>
      <div className="relative flex items-center">
        <div className="min-w-0 flex-1">
          {settingsRail ? <SimpleTooltip label={item.label} side="right">{button}</SimpleTooltip> : button}
        </div>
        {showDisclosure && (
          <button
            type="button"
            aria-label={`Toggle ${item.label} submenu`}
            aria-expanded={expanded}
            aria-controls={subId}
            onClick={(e) => {
              e.stopPropagation();
              onToggleSubmenu(item.id, expanded);
            }}
            className="absolute right-1 inline-flex size-6 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus cursor-pointer"
          >
            {expanded ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
          </button>
        )}
      </div>
      {expanded && (
        <SidebarMenuSub id={subId} data-testid={subId}>
          {children.map((child) => (
            <SidebarMenuSubItem key={child.id}>
              <SidebarMenuSubButton asChild isActive={activeId === child.id || isWithin(child.href, currentPath)}>
                <NextLink
                  href={child.href}
                  onClick={() => { if (viewport === "mobile") setOpenMobile(false); }}
                  aria-current={isCurrent(child.href, currentPath) ? "page" : undefined}
                >
                  <span>{child.label}</span>
                </NextLink>
              </SidebarMenuSubButton>
            </SidebarMenuSubItem>
          ))}
        </SidebarMenuSub>
      )}
    </SidebarMenuItem>
  );
}

function CommandSearchDialog({
  open,
  onOpenChange,
  nav,
  commands,
  returnFocusRef,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  nav: ShellNavGroup[];
  commands: NonNullable<ShellProps["commands"]>;
  returnFocusRef: React.RefObject<HTMLElement | null>;
}) {
  const resultRefs = useRef<(HTMLAnchorElement | null)[]>([]);
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);

  const entries = useMemo(() => {
    const items: { id: string; label: string; href: string; group: string }[] = [];
    for (const g of nav) {
      for (const item of g.items) {
        items.push({ id: item.id, label: item.label, href: item.href, group: "Pages" });
        for (const child of item.children ?? []) {
          items.push({ id: child.id, label: `${item.label} / ${child.label}`, href: child.href, group: "Pages" });
        }
      }
    }
    for (const cmd of commands) {
      items.push({ id: cmd.id, label: cmd.label, href: cmd.href, group: cmd.group ?? "Actions" });
    }
    const q = query.trim().toLowerCase();
    if (!q) return items.slice(0, 14);
    return items.filter((e) => e.label.toLowerCase().includes(q) || e.href.toLowerCase().includes(q)).slice(0, 16);
  }, [nav, commands, query]);

  const clampedIdx = entries.length === 0 ? -1 : Math.min(activeIdx, entries.length - 1);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) {
          setQuery("");
          setActiveIdx(0);
        }
      }}
    >
      <DialogContent
        className="max-w-lg p-0"
        showClose={false}
        onCloseAutoFocus={(e) => {
          if (returnFocusRef.current?.isConnected) {
            e.preventDefault();
            returnFocusRef.current.focus();
          }
        }}
      >
        <DialogHeader className="sr-only">
          <DialogTitle>Search store</DialogTitle>
        </DialogHeader>
        <div className="flex items-center gap-2 border-b border-line px-3 py-2.5">
          <Search className="size-4 shrink-0 text-muted" aria-hidden />
          <input
            type="search"
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                onOpenChange(false);
                setQuery("");
                setActiveIdx(0);
                return;
              }
              if (e.key === "ArrowDown" && entries.length > 0) {
                e.preventDefault();
                setActiveIdx((i) => (i + 1) % entries.length);
                return;
              }
              if (e.key === "ArrowUp" && entries.length > 0) {
                e.preventDefault();
                setActiveIdx((i) => (i - 1 + entries.length) % entries.length);
                return;
              }
              if (e.key === "Enter" && clampedIdx >= 0 && resultRefs.current[clampedIdx]) {
                e.preventDefault();
                resultRefs.current[clampedIdx]!.click();
              }
            }}
            placeholder="Search pages and actions..."
            aria-label="Search store"
            aria-activedescendant={clampedIdx >= 0 ? `cmd-search-opt-${entries[clampedIdx]!.id}` : undefined}
            className="h-auto w-full bg-transparent text-sm text-fg placeholder:text-dim outline-none"
          />
          <kbd className="rounded border border-line px-1.5 py-0.5 font-mono text-[10px] text-muted">ESC</kbd>
        </div>
        <div className="max-h-80 overflow-y-auto p-1.5">
          {entries.length === 0 ? (
            <p className="px-3 py-6 text-center text-xs text-muted">No matching pages or actions.</p>
          ) : (
            <ul role="listbox" aria-label="Search results" className="space-y-0.5">
              {entries.map((entry, index) => {
                const active = index === clampedIdx;
                return (
                  <li key={entry.id} id={`cmd-search-opt-${entry.id}`} role="option" aria-selected={active}>
                    <Link
                      href={entry.href}
                      ref={(el) => { resultRefs.current[index] = el; }}
                      prefetch={false}
                      onMouseEnter={() => setActiveIdx(index)}
                      onNavigate={() => { onOpenChange(false); setQuery(""); setActiveIdx(0); }}
                      className={`flex w-full items-center justify-between gap-2 rounded-[var(--radius-sm)] px-2.5 py-1.5 text-left text-[13px] text-fg cursor-pointer ${
                        active ? "bg-hover" : "hover:bg-hover"
                      }`}
                    >
                      <span className="truncate">{entry.label}</span>
                      <span className="text-[11px] text-muted">{entry.group}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function toggleTheme() {
  const root = document.documentElement;
  const mode = root.dataset.dsMode === "dark" ? "light" : "dark";
  root.dataset.dsMode = mode;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, mode);
    // NavUser subscribes to storage changes, which browsers only send to other tabs.
    window.dispatchEvent(new StorageEvent("storage", { key: THEME_STORAGE_KEY, newValue: mode }));
  } catch {
    // Keep the in-page choice even when the browser blocks persistence.
  }
}

function AdminShellFrame({
  nav,
  commands = [],
  principal,
  orgs,
  orgSwitcher,
  signOutAction,
  inSettings,
  openOrdersCount,
  pendingApprovalsCount = 0,
  children,
}: AdminShellClientProps & { inSettings: boolean }) {
  const pathname = usePathname() ?? "/";
  const { hydrated, viewport, rail, overlayOpen, setOpenMobile } = useAdminSidebar();
  const [searchOpen, setSearchOpen] = useState(false);
  const [manualSubmenus, setManualSubmenus] = useState<Record<string, boolean | undefined>>({});
  const searchReturnFocusRef = useRef<HTMLElement | null>(null);

  const toggleSubmenu = (id: string, currentlyExpanded: boolean) => {
    setManualSubmenus((prev) => ({ ...prev, [id]: !currentlyExpanded }));
  };

  const openSearch = (trigger?: HTMLElement | null) => {
    searchReturnFocusRef.current = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setSearchOpen(true);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen((prev) => {
          if (!prev && document.activeElement instanceof HTMLElement) {
            searchReturnFocusRef.current = document.activeElement;
          }
          return !prev;
        });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const product = {
    name: PRODUCT_LOCKUP,
    mark: <BrandMark className="size-5 shrink-0" />,
    homeHref: "/",
  };
  const settingsRail = inSettings && viewport !== "mobile";
  const searchPlacement = searchTriggerPlacement({ viewport, rail, settingsRail });
  const current = findActiveEntry(nav, pathname, { homeHref: product.homeHref });
  const activeId = inSettings ? "settings" : current?.id;
  const section = current?.label ?? (inSettings ? "Settings" : product.name);
  const workspace = orgs.find((org) => org.active)?.name;
  const breadcrumbs = workspace ? [{ label: workspace }, { label: section }] : [{ label: section }];

  const mainGroups = nav.filter((g) => g.group !== "Settings");
  const settingsGroups = nav.filter((g) => g.group === "Settings");

  return (
    <TooltipProvider>
      <div
        data-archway-shell=""
        data-viewport={viewport}
        data-rail={settingsRail ? "true" : hydrated ? String(rail) : undefined}
        data-settings={inSettings || undefined}
        data-overlay-open={String(overlayOpen)}
        className="archway-shell"
      >
        <a href="#admin-main" className="archway-shell__skip">
          Skip to main content
        </a>
        <Header product={product} breadcrumbs={breadcrumbs} LinkComponent={NextLink}>
          {pendingApprovalsCount > 0 && (
            <Link href="/approvals?status=pending" className="inline-flex items-center">
              <Badge variant="warning" className="cursor-pointer hover:opacity-90">
                {pendingApprovalsCount}<span className="max-sm:sr-only"> waiting approval</span>
                <ShieldCheck className="size-3 sm:hidden" aria-hidden />
              </Badge>
            </Link>
          )}
          {searchPlacement === "header" && (
            <button
              type="button"
              onClick={(e) => openSearch(e.currentTarget)}
              aria-label="Search"
              data-testid="header-search-trigger"
              className="inline-flex h-8 items-center gap-2 rounded-[var(--radius-sm)] border border-line bg-surface px-2.5 text-xs text-muted hover:border-line-strong hover:text-fg cursor-pointer"
            >
              <Search className="size-3.5" aria-hidden />
              <span className="hidden sm:inline">Search</span>
              <kbd className="hidden rounded border border-line bg-bg px-1 py-0.25 font-mono text-[10px] sm:inline">⌘K</kbd>
            </button>
          )}
          <button type="button" onClick={toggleTheme} className="archway-shell__icon-btn">
            <span className="[[data-ds-mode=dark]_&]:hidden" title="Switch to dark mode">
              <Moon className="size-4" aria-hidden />
              <span className="sr-only">Switch to dark mode</span>
            </span>
            <span className="hidden [[data-ds-mode=dark]_&]:inline-flex" title="Switch to light mode">
              <Sun className="size-4" aria-hidden />
              <span className="sr-only">Switch to light mode</span>
            </span>
          </button>
        </Header>

        <Sidebar>
          <SidebarHeader>
            <NextLink
              href={product.homeHref}
              onClick={() => { if (viewport === "mobile") setOpenMobile(false); }}
              className="archway-shell__row archway-shell__touch-row flex h-8 min-w-0 flex-1 items-center gap-2 rounded-(--ds-radius-sm) px-2 text-sm font-medium outline-hidden ring-(--ds-accent) hover:bg-(--ds-hover) focus-visible:ring-2"
            >
              <span className="archway-shell__brand-mark flex size-6 shrink-0 items-center justify-center">{product.mark}</span>
              <span className="archway-shell__label min-w-0 truncate">{product.name}</span>
            </NextLink>
            {viewport === "mobile" ? (
              <button
                type="button"
                aria-label="Close navigation"
                onClick={() => setOpenMobile(false)}
                className="archway-shell__icon-btn"
              >
                <X className="size-4" aria-hidden />
              </button>
            ) : settingsRail ? null : (
              <SidebarTrigger />
            )}
          </SidebarHeader>

          <OrgSwitcher orgs={orgs} LinkComponent={NextLink} add={orgSwitcher?.add} />

          {/* Store search bar at the top of the sidebar when expanded (single Search trigger on screen). */}
          {searchPlacement === "sidebar" && (
            <div className="px-2 pb-1.5 pt-0.5">
              <button
                type="button"
                onClick={(e) => openSearch(e.currentTarget)}
                aria-label="Search"
                data-testid="sidebar-search-trigger"
                className="flex h-8 w-full items-center gap-2 rounded-[var(--radius-sm)] border border-line bg-bg px-2.5 text-xs text-muted hover:border-line-strong hover:text-fg cursor-pointer"
              >
                <Search className="size-3.5 shrink-0" aria-hidden />
                <span className="flex-1 text-left">Search</span>
                <kbd className="rounded border border-line px-1 font-mono text-[10px]">⌘K</kbd>
              </button>
            </div>
          )}

          <nav aria-label="Primary" className="flex min-h-0 flex-1 flex-col">
            <SidebarContent>
              {mainGroups.map((group) => (
                <SidebarGroup key={group.group} className="py-1">
                  <SidebarMenu>
                    {group.items.map((item) => (
                      <SidebarNavRow
                        key={item.id}
                        item={item}
                        currentPath={pathname}
                        settingsRail={settingsRail}
                        activeId={activeId}
                        badgeCount={item.id === "orders" ? openOrdersCount : undefined}
                        manualExpanded={manualSubmenus}
                        onToggleSubmenu={toggleSubmenu}
                      />
                    ))}
                  </SidebarMenu>
                </SidebarGroup>
              ))}
            </SidebarContent>

            {/* Pin Settings just above the store and user footer. */}
            {settingsGroups.length > 0 && (
              <div className="border-t border-line px-2 py-1.5">
                <SidebarMenu>
                  {settingsGroups.flatMap((group) =>
                    group.items.map((item) => (
                      <SidebarNavRow
                        key={item.id}
                        item={item}
                        currentPath={pathname}
                        settingsRail={settingsRail}
                        activeId={activeId}
                        manualExpanded={manualSubmenus}
                        onToggleSubmenu={toggleSubmenu}
                      />
                    )),
                  )}
                </SidebarMenu>
              </div>
            )}
          </nav>

          <SidebarFooter>
            <NavUser principal={principal} signOutAction={signOutAction} />
          </SidebarFooter>
        </Sidebar>

        {viewport === "tablet" && overlayOpen ? <div className="archway-shell__scrim" aria-hidden="true" /> : null}
        <div className="archway-shell__content min-w-0">
          <main id="admin-main" className={inSettings ? "w-full" : "w-full px-3 py-3 sm:px-4"}>
            {children}
          </main>
        </div>

        <CommandSearchDialog open={searchOpen} onOpenChange={setSearchOpen} nav={nav} commands={commands} returnFocusRef={searchReturnFocusRef} />
      </div>
    </TooltipProvider>
  );
}

export function AdminShell(props: AdminShellClientProps) {
  const pathname = usePathname() ?? "/";
  const inSettings = props.hasSettings && ["/settings", "/users", "/keys", "/approvals"].some((base) => isWithin(base, pathname));
  return (
    <SidebarProvider currentPath={pathname} shortcut={!inSettings}>
      <SettingsReturnProvider inSettings={inSettings}>
        <AdminShellFrame {...props} inSettings={inSettings} />
      </SettingsReturnProvider>
    </SidebarProvider>
  );
}
