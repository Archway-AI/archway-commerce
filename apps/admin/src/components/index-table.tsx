"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowDownUp, Boxes, ChevronLeft, ChevronRight, Columns3, FileEdit, FileText, Gift, Link2, ListFilter, Menu as MenuIcon, Package, Percent, Plus, Repeat, RotateCcw, Search, ShieldCheck,
  ShoppingBag, Users, X, Landmark, ShieldAlert,
} from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "./governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "./page.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.tsx";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu.tsx";
import { Input } from "./ui/input.tsx";
import { SimpleSelect } from "./ui/select.tsx";
import { SimpleTooltip } from "./ui/tooltip.tsx";
import { activeView, filterQuery, nextServerSort, parseServerSort, tabHrefWithSort, type SavedView } from "../lib/index-query.ts";

const ICONS = {
  orders: ShoppingBag, products: Package, customers: Users, discounts: Percent, "gift-cards": Gift,
  subscriptions: Repeat, returns: RotateCcw, pages: FileText, menus: MenuIcon, redirects: Link2,
  approvals: ShieldCheck, inventory: Boxes, drafts: FileEdit, finance: Landmark, disputes: ShieldAlert,
} as const;
export type EmptyIcon = keyof typeof ICONS;

export type IndexColumn = { key: string; label: string; align?: "right" | undefined; defaultHidden?: boolean | undefined; sortable?: boolean | undefined };
/** `label` names the row for assistive tech ("Select #1001"); `sort` holds each sortable column's value. */
export type IndexRow = { id: string; label?: string | undefined; version?: number | undefined; cells: Record<string, ReactNode>; sort?: Record<string, string | number> | undefined };
/** A built-in view tab: a name and the query it stands for. The empty query is "All". */
export type ViewTab = { key: string; label: string; query: string };
export type FilterDef = {
  key: string;
  label: string;
  type: "select" | "text" | "date";
  options?: readonly { value: string; label: string }[] | undefined;
};

/**
 * Bulk actions on selected rows:
 * - default ("per_row"): runs once per selected row using {id} and {version} in path
 * - "batch": sends one governed batch request `{ ids, ...body }` to `path`
 * - "tags": opens a tag dialog and posts `{ resource, ids, addTags | removeTags }` to `/tags/bulk`
 */
export type BulkAction = {
  label: string;
  action: string;
  kind?: "per_row" | "batch" | "tags" | undefined;
  method: "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  body?: Record<string, unknown> | undefined;
  tagMode?: "add" | "remove" | undefined;
  tagResource?: "order" | "product" | "customer" | undefined;
  tone?: "danger" | undefined;
  confirm?: string | undefined;
};

export type EmptyConfig = {
  icon: EmptyIcon;
  text: string;
  actionLabel?: string | undefined;
  actionHref?: string | undefined;
  actionName?: string | undefined;
};

export type IndexTableProps = {
  resource: string;
  staffId: string;
  columns: readonly IndexColumn[];
  rows: readonly IndexRow[];
  filters?: readonly FilterDef[] | undefined;
  /** Current URL params, for the search box, chips and saved-view matching. */
  params: Record<string, string>;
  views: readonly SavedView[];
  /** Built-in tabs after "All" (Unfulfilled, Unpaid ...); saved views follow them. */
  tabs?: readonly ViewTab[] | undefined;
  selectionLink?: { label: string; action: string; href: string };
  bulkActions?: readonly BulkAction[] | undefined;
  prevHref?: string | undefined;
  nextHref?: string | undefined;
  empty: EmptyConfig;
  searchPlaceholder?: string | undefined;
  /** False for a list the engine cannot search: the search box is not drawn. Default true. */
  searchable?: boolean | undefined;
  /** True when the server applies sorting across pages via the URL `sort` parameter. */
  serverSort?: boolean | undefined;
  /** Default server-side sort key when URL `sort` is omitted (e.g. `date_desc`). */
  defaultSort?: string | undefined;
  error?: string | undefined;
};

export function IndexTable(props: IndexTableProps) {
  const { resource, staffId, columns, rows, filters = [], params, views, tabs = [], bulkActions = [], prevHref, nextHref, empty, serverSort = false, defaultSort } = props;
  const router = useRouter();
  const pathname = usePathname();
  const colKey = `cm:cols:${staffId}:${resource}`;

  const [hidden, setHidden] = useState<Set<string>>(() => new Set(columns.filter((c) => c.defaultHidden).map((c) => c.key)));
  useEffect(() => {
    try {
      const stored = localStorage.getItem(colKey);
      // Restoring a saved preference after hydration; reading storage during render would mismatch the server HTML.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      if (stored) setHidden(new Set(JSON.parse(stored) as string[]));
    } catch {
      /* a damaged preference is ignored */
    }
  }, [colKey]);

  function toggleColumn(key: string) {
    const next = new Set(hidden);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setHidden(next);
    localStorage.setItem(colKey, JSON.stringify([...next]));
  }

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [viewName, setViewName] = useState("");
  const [viewError, setViewError] = useState<string | null>(null);
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(null);
  const [confirmAction, setConfirmAction] = useState<BulkAction | null>(null);
  const [tagAction, setTagAction] = useState<BulkAction | null>(null);
  const [tagInput, setTagInput] = useState("");
  const [viewBusy, setViewBusy] = useState(false);
  const [deletingView, setDeletingView] = useState<SavedView | null>(null);
  /** The bulk result banner takes focus when a bulk action ends: the toolbar that held the focused button is gone by then. */
  const feedbackRef = useRef<HTMLDivElement>(null);
  /** The filter being added takes focus once the Add filter menu has closed: the menu holds focus while it is open. */
  const filterFieldRef = useRef<HTMLInputElement>(null);
  /** Set when a filter is picked from Add filter: only then does the menu not give focus back to its button (Escape still does). */
  const filterPicked = useRef(false);
  useEffect(() => {
    if (!adding) return;
    const frame = requestAnimationFrame(() => filterFieldRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [adding]);

  const visible = useMemo(() => columns.filter((c) => !hidden.has(c.key)), [columns, hidden]);
  const current = filterQuery(params);
  const currentWithoutSort = useMemo(() => {
    const rest = { ...params };
    delete rest.sort;
    return filterQuery(rest);
  }, [params]);
  const activeSortParam = serverSort ? (params.sort?.trim() || undefined) : undefined;
  const effectiveSort = serverSort ? parseServerSort(activeSortParam, defaultSort) : sort;
  const matched = activeView(views, params);
  const shown = useMemo(() => {
    if (serverSort || !sort) return rows;
    return [...rows].sort((a, b) => {
      const x = a.sort?.[sort.key] ?? "";
      const y = b.sort?.[sort.key] ?? "";
      return (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y))) * sort.dir;
    });
  }, [rows, serverSort, sort]);
  const sortableCols = columns.filter((c) => c.sortable);
  const toggleSort = (key: string) => {
    if (serverSort) {
      const next = nextServerSort(key, activeSortParam, defaultSort);
      const nextParams = filterOnly();
      if (defaultSort && next === defaultSort) delete nextParams.sort;
      else nextParams.sort = next;
      go(nextParams);
      return;
    }
    setSort((cur) => (cur?.key === key ? { key, dir: cur.dir === 1 ? -1 : 1 } : { key, dir: 1 }));
  };
  const allSelected = rows.length > 0 && selected.size === rows.length;
  const tabMatch = tabs.find((t) => (serverSort ? t.query === currentWithoutSort : t.query === current));

  function go(next: Record<string, string>) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(next)) if (v.trim() !== "") q.set(k, v.trim());
    setSelected(new Set());
    router.push(q.size > 0 ? `${pathname}?${q.toString()}` : pathname);
  }
  const filterOnly = (): Record<string, string> => Object.fromEntries(new URLSearchParams(current));

  function requestBulk(a: BulkAction) {
    if (a.kind === "tags") {
      setTagInput("");
      setTagAction(a);
      return;
    }
    if (a.confirm) {
      setConfirmAction(a);
      return;
    }
    void executeBulk(a);
  }

  async function executeBulk(a: BulkAction, tagsList?: string[]) {
    setBusy(true);
    setFeedback(null);
    const ids = [...selected];
    let done = false;

    try {
      if (a.kind === "batch" || a.kind === "tags") {
        const body =
          a.kind === "tags"
            ? {
                resource: a.tagResource,
                ids,
                ...(a.tagMode === "remove" ? { removeTags: tagsList ?? [] } : { addTags: tagsList ?? [] }),
              }
            : { ids, ...(a.body ?? {}) };
        const res = await callAdminApi<{ updated?: number }>(a.path, {
          method: a.method,
          body,
          idempotencyKey: `ui-bulk-${a.action}-${crypto.randomUUID()}`,
        });
        if (res.pending) {
          setFeedback({ kind: "pending", ...res.pending });
        } else if (!res.ok) {
          setFeedback({ kind: "error", message: res.error ?? `${a.label} failed.` });
        } else {
          const count = res.data?.updated ?? ids.length;
          setFeedback({ kind: "ok", message: `${a.label}: ${count} updated.` });
        }
        done = res.ok;
      } else {
        let ok = 0;
        let pending = 0;
        const errors: string[] = [];
        let firstPending: { requestId: string; reason: string } | null = null;
        for (const id of ids) {
          const version = rows.find((r) => r.id === id)?.version ?? 1;
          const res = await callAdminApi(a.path.replace("{id}", encodeURIComponent(id)).replace("{version}", String(version)), {
            method: a.method,
            ...(a.body !== undefined ? { body: a.body } : {}),
            idempotencyKey: `ui-bulk-${a.action}-${id}-${crypto.randomUUID()}`,
          });
          if (res.pending) {
            pending += 1;
            firstPending ??= res.pending;
          } else if (res.ok) ok += 1;
          else errors.push(res.error ?? "failed");
        }
        if (errors.length > 0) setFeedback({ kind: "error", message: `${errors.length} of ${ids.length} failed: ${errors[0]}` });
        else if (pending > 0 && firstPending) setFeedback({ kind: "pending", ...firstPending, reason: `${pending} sent for approval. ${firstPending.reason}` });
        else setFeedback({ kind: "ok", message: `${a.label}: ${ok} done.` });
        done = errors.length === 0;
      }
    } catch {
      // The request never got an answer (the network dropped): say so, and keep the selection so a retry does not mean picking the rows again.
      setFeedback({ kind: "error", message: `${a.label} did not get an answer. Check the list before you try again: some rows may have changed.` });
    } finally {
      setBusy(false);
      setConfirmAction(null);
      setTagAction(null);
      if (done) setSelected(new Set());
      router.refresh();
      requestAnimationFrame(() => feedbackRef.current?.focus());
    }
  }

  async function saveView() {
    if (viewBusy || !viewName.trim()) return;
    setViewError(null);
    setViewBusy(true);
    try {
      const res = await fetch("/api/views", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ resource, name: viewName.trim(), query: current }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        setViewError(data?.error ?? "Could not save the view.");
        return;
      }
      setSaving(false);
      setViewName("");
      router.refresh();
    } catch {
      setViewError("Could not save the view. Check your connection and try again.");
    } finally {
      setViewBusy(false);
    }
  }
  async function deleteView(v: SavedView) {
    setViewError(null);
    setViewBusy(true);
    try {
      const res = await fetch("/api/views", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ resource, id: v.id }) });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        setViewError(data?.error ?? `Could not delete the view ${v.name}.`);
        return;
      }
      router.push(pathname);
      router.refresh();
    } catch {
      setViewError(`Could not delete the view ${v.name}. Check your connection and try again.`);
    } finally {
      setViewBusy(false);
      setDeletingView(null);
    }
  }

  const parsedTags = tagInput
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

  const chips = filters.filter((f) => (params[f.key] ?? "") !== "");
  const EmptyIconC = ICONS[empty.icon];
  const tab = (active: boolean) =>
    `inline-flex items-center gap-1 rounded-[var(--radius-sm)] px-2 py-1 text-[13px] font-medium ${active ? "bg-surface-strong text-fg" : "text-muted hover:bg-hover"}`;

  const gate = "text-[13px]";
  const iconBtn = "inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg";
  const someSelected = selected.size > 0 && !allSelected;
  const allChecked = (
    <input
      type="checkbox"
      aria-label="Select all on page"
      checked={allSelected}
      ref={(el) => { if (el) el.indeterminate = someSelected; }}
      onChange={() => setSelected(allSelected ? new Set() : new Set(rows.map((r) => r.id)))}
    />
  );

  return (
    <div className="min-w-0 max-w-full rounded-[var(--radius-lg)] border border-line bg-surface" data-testid={`index-${resource}`}>
      {/* Confirm dialog for destructive bulk actions */}
      {confirmAction && (
        <ConfirmDialog
          open={Boolean(confirmAction)}
          onOpenChange={(open) => { if (!open) setConfirmAction(null); }}
          title={confirmAction.label}
          description={(confirmAction.confirm ?? "").replace("{n}", String(selected.size))}
          confirmLabel={confirmAction.label}
          danger={confirmAction.tone === "danger"}
          busy={busy}
          onConfirm={() => void executeBulk(confirmAction)}
        />
      )}

      {deletingView && (
        <ConfirmDialog
          open
          onOpenChange={(open) => { if (!open) setDeletingView(null); }}
          title={`Delete view ${deletingView.name}?`}
          description="The view's filters are not changed anywhere else. This cannot be undone."
          confirmLabel="Delete view"
          danger
          busy={viewBusy}
          onConfirm={() => void deleteView(deletingView)}
        />
      )}

      {/* Bulk tags dialog */}
      {tagAction && (
        <Dialog open={Boolean(tagAction)} onOpenChange={(open) => { if (!open) setTagAction(null); }}>
          <DialogContent className="max-w-sm">
            <DialogHeader>
              <DialogTitle>{tagAction.label}</DialogTitle>
              <DialogDescription>
                {tagAction.tagMode === "remove"
                  ? `Enter comma-separated tags to remove from ${selected.size} selected item(s).`
                  : `Enter comma-separated tags to add to ${selected.size} selected item(s).`}
              </DialogDescription>
            </DialogHeader>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (parsedTags.length === 0) return;
                void executeBulk(tagAction, parsedTags);
              }}
            >
              <div className="space-y-2.5 p-4">
                <Input
                  aria-label="Tags"
                  autoFocus
                  value={tagInput}
                  onChange={(e) => setTagInput(e.target.value)}
                  placeholder="vip, summer, priority"
                />
                {parsedTags.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {parsedTags.map((t) => (
                      <Badge key={t} variant="neutral">{t}</Badge>
                    ))}
                  </div>
                )}
              </div>
              <DialogFooter>
                <Button type="button" variant="secondary" disabled={busy} onClick={() => setTagAction(null)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={busy || parsedTags.length === 0} data-archway-action={tagAction.action}>
                  {busy ? "Saving..." : tagAction.label}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}

      {/* One line: view tabs, search, filter, columns, sort. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-2 py-1.5">
        <div role="tablist" aria-label="Saved views" className="flex flex-wrap items-center gap-0.5">
          <Link
            role="tab"
            aria-selected={serverSort ? currentWithoutSort === "" && !matched : current === ""}
            href={serverSort ? tabHrefWithSort(pathname, "", activeSortParam) : pathname}
            className={tab(serverSort ? currentWithoutSort === "" && !matched : current === "")}
          >
            All
          </Link>
          {tabs.map((t) => (
            <Link
              key={t.key}
              role="tab"
              aria-selected={tabMatch?.key === t.key && !matched}
              href={serverSort ? tabHrefWithSort(pathname, t.query, activeSortParam) : `${pathname}?${t.query}`}
              className={tab(tabMatch?.key === t.key && !matched)}
            >
              {t.label}
            </Link>
          ))}
          {views.map((v) => (
            <span key={v.id} className="inline-flex items-center">
              <Link role="tab" aria-selected={matched?.id === v.id} href={`${pathname}?${v.query}`} className={tab(matched?.id === v.id)}>{v.name}</Link>
              {matched?.id === v.id && (
                <button type="button" aria-label={`Delete view ${v.name}`} data-archway-action="admin.view.delete" onClick={() => setDeletingView(v)} className="rounded p-1 text-muted hover:bg-hover cursor-pointer">
                  <X className="size-3.5" aria-hidden />
                </button>
              )}
            </span>
          ))}
        </div>
        {props.searchable === false ? <span className="flex-1" /> : <form className="relative min-w-[160px] flex-1" role="search" onSubmit={(e) => {
          e.preventDefault();
          const q = String(new FormData(e.currentTarget).get("q") ?? "");
          go({ ...filterOnly(), q });
        }}>
          <Search className="pointer-events-none absolute left-2 top-1.5 size-3.5 text-dim" aria-hidden />
          <input name="q" type="search" aria-label="Search" defaultValue={params.q ?? ""} placeholder={props.searchPlaceholder ?? "Search and filter"}
            className={`w-full rounded-[var(--radius-sm)] border border-transparent bg-transparent py-1 pl-7 pr-2 ${gate} placeholder:text-dim hover:border-line focus:border-line-strong focus:bg-bg`} />
        </form>}
        {filters.length > 0 && (
          <DropdownMenu>
            <SimpleTooltip label="Add filter">
              <DropdownMenuTrigger asChild>
                <button type="button" aria-label="Add filter" className={iconBtn}>
                  <ListFilter className="size-4" aria-hidden />
                </button>
              </DropdownMenuTrigger>
            </SimpleTooltip>
            {/* A picked filter's field takes focus once it opens; Escape or click-away returns focus to this button. */}
            <DropdownMenuContent
              align="end"
              onCloseAutoFocus={(e) => {
                if (!filterPicked.current) return;
                filterPicked.current = false;
                e.preventDefault();
              }}
            >
              {filters.map((f) => (
                <DropdownMenuItem
                  key={f.key}
                  onSelect={() => {
                    filterPicked.current = true;
                    setAdding(f.key);
                    setDraft(params[f.key] ?? "");
                  }}
                >
                  {f.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <DropdownMenu>
          <SimpleTooltip label="Choose columns">
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label="Choose columns" className={iconBtn}>
                <Columns3 className="size-4" aria-hidden />
              </button>
            </DropdownMenuTrigger>
          </SimpleTooltip>
          <DropdownMenuContent align="end" className="min-w-48">
            {columns.map((c) => (
              <DropdownMenuCheckboxItem
                key={c.key}
                aria-label={c.label}
                checked={!hidden.has(c.key)}
                onCheckedChange={() => toggleColumn(c.key)}
                onSelect={(e) => e.preventDefault()}
              >
                {c.label}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        {sortableCols.length > 0 && (
          <DropdownMenu>
            <SimpleTooltip label="Sort">
              <DropdownMenuTrigger asChild>
                <button type="button" aria-label="Sort" className={iconBtn}>
                  <ArrowDownUp className="size-4" aria-hidden />
                </button>
              </DropdownMenuTrigger>
            </SimpleTooltip>
            <DropdownMenuContent align="end">
              {sortableCols.map((c) => (
                <DropdownMenuItem key={c.key} onSelect={() => toggleSort(c.key)}>
                  {c.label}{effectiveSort?.key === c.key ? (effectiveSort.dir === 1 ? " (A to Z)" : " (Z to A)") : ""}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {viewError && <p role="alert" className="border-b border-line px-3 py-1.5 text-xs text-danger">{viewError}</p>}

      {(chips.length > 0 || adding || Boolean(activeSortParam) || (current !== "" && !matched && !tabMatch)) && (
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-1.5" data-testid="filter-chips">
          {activeSortParam && effectiveSort && (
            <button
              type="button"
              aria-label="Reset sort"
              onClick={() => {
                const n = filterOnly();
                delete n.sort;
                go(n);
              }}
              className="inline-flex items-center gap-1 rounded-full border border-line-strong bg-bg px-2.5 py-0.5 text-xs cursor-pointer hover:bg-hover"
            >
              Sort: {columns.find((c) => c.key === effectiveSort.key)?.label ?? effectiveSort.key} ({effectiveSort.dir === 1 ? "A to Z" : "Z to A"}) <X className="size-3" aria-hidden />
            </button>
          )}
          {chips.filter((f) => f.key !== adding).map((f) => {
            const raw = params[f.key] ?? "";
            const label = f.options?.find((o) => o.value === raw)?.label ?? raw;
            return (
              <button key={f.key} type="button" aria-label={`Remove filter ${f.label}`} onClick={() => { const n = filterOnly(); delete n[f.key]; go(n); }}
                className="inline-flex items-center gap-1 rounded-full border border-line-strong bg-bg px-2.5 py-0.5 text-xs cursor-pointer hover:bg-hover">
                {f.label}: {label} <X className="size-3" aria-hidden />
              </button>
            );
          })}
          {adding && (() => {
            const f = filters.find((x) => x.key === adding);
            if (!f) return null;
            return (
              <span className="flex items-center gap-1.5 rounded-[var(--radius-md)] border border-line-strong bg-bg px-2 py-1">
                <span className="text-xs text-muted">{f.label}</span>
                {f.type === "select" ? (
                  <div className="w-40">
                    <SimpleSelect
                      ariaLabel={f.label}
                      value={draft}
                      onValueChange={setDraft}
                      options={[{ value: "", label: "Any" }, ...(f.options ?? [])]}
                      className="h-7 text-xs"
                    />
                  </div>
                ) : (
                  <Input
                    aria-label={f.label}
                    ref={filterFieldRef}
                    type={f.type === "date" ? "date" : "text"}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setAdding(null);
                      } else if (e.key === "Enter") {
                        e.preventDefault();
                        go({ ...filterOnly(), [f.key]: draft });
                        setAdding(null);
                      }
                    }}
                    className="h-7 w-40 text-xs"
                  />
                )}
                <Button type="button" size="sm" data-archway-action="admin.filter.apply" onClick={() => { go({ ...filterOnly(), [f.key]: draft }); setAdding(null); }}>
                  Apply
                </Button>
                <button type="button" aria-label="Cancel filter" onClick={() => setAdding(null)} className="rounded p-1 hover:bg-hover cursor-pointer">
                  <X className="size-3" aria-hidden />
                </button>
              </span>
            );
          })()}
          {chips.length > 0 && <button type="button" onClick={() => go(params.q ? { q: params.q } : {})} className="text-xs text-muted underline cursor-pointer">Clear all</button>}
          {current !== "" && !matched && (!tabMatch || Boolean(activeSortParam)) && !saving && (
            <button type="button" data-archway-action="admin.view.save" onClick={() => setSaving(true)} className="ml-auto inline-flex items-center gap-1 rounded-[var(--radius-sm)] px-2 py-0.5 text-xs font-medium text-muted hover:bg-hover cursor-pointer">
              <Plus className="size-3.5" aria-hidden /> Save as view
            </button>
          )}
          {saving && (
            <span className="ml-auto flex items-center gap-2">
              <Input aria-label="View name" autoFocus value={viewName} onChange={(e) => setViewName(e.target.value)} maxLength={40}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void saveView();
                  else if (e.key === "Escape") {
                    e.preventDefault();
                    setSaving(false);
                    setViewError(null);
                  }
                }}
                className="h-7 w-40 text-xs" placeholder="View name" />
              <Button type="button" size="sm" data-archway-action="admin.view.save" disabled={viewBusy || !viewName.trim()} onClick={() => void saveView()}>{viewBusy ? "Saving…" : "Save"}</Button>
              <Button type="button" size="sm" variant="secondary" onClick={() => { setSaving(false); setViewError(null); }}>Cancel</Button>
            </span>
          )}
        </div>
      )}

      {props.error && (
        <div role="alert" className="banner banner-err m-3">
          We couldn&rsquo;t load this list.{" "}
          <button type="button" onClick={() => router.refresh()} className="cursor-pointer font-medium underline">Try again</button>
        </div>
      )}
      {feedback && <div ref={feedbackRef} tabIndex={-1} className="m-3 outline-none"><GovernedFeedback feedback={feedback} /></div>}

      {props.error && rows.length === 0 ? null : rows.length === 0 ? (
        <div className="flex flex-col items-center gap-2 px-6 py-14 text-center" data-testid="index-empty">
          <EmptyIconC className="size-9 text-dim" aria-hidden />
          <p className="max-w-sm text-sm text-fg">{current !== "" ? "No results match these filters." : empty.text}</p>
          {current === "" && empty.actionLabel && empty.actionHref && (
            <Link href={empty.actionHref} data-archway-action={empty.actionName ?? `${resource}.create`} className={`${BUTTON_PRIMARY} mt-2`}>{empty.actionLabel}</Link>
          )}
          {current !== "" && <Link href={pathname} className={`${BUTTON_SECONDARY} mt-2`}>Clear filters</Link>}
        </div>
      ) : (
        <>
        {/* Anchor absolute screen-reader labels inside the scroll area, even in offscreen columns. */}
        <div className="relative min-w-0 max-w-full overflow-x-auto">
          <table className={`w-full border-collapse text-left text-[13px] ${visible.length >= 6 ? "min-w-3xl" : visible.length === 5 ? "min-w-xl" : ""}`}>
            <thead>
              {selected.size > 0 ? (
                <tr className="border-b border-line bg-surface-strong">
                  <th className="w-9 px-3 py-1.5">{allChecked}</th>
                  <th colSpan={visible.length} className="px-3 py-1 font-normal">
                    <div role="toolbar" aria-label="Bulk actions" className="flex flex-wrap items-center gap-1.5">
                      <span className="mr-1 text-[13px] font-medium" aria-live="polite">{selected.size} selected on this page</span>
                      {props.selectionLink && !busy && (
                        <Link
                          className={BUTTON_SECONDARY}
                          data-archway-action={props.selectionLink.action}
                          href={`${props.selectionLink.href}?ids=${[...selected].map(encodeURIComponent).join(",")}`}
                        >
                          {props.selectionLink.label}
                        </Link>
                      )}
                      {bulkActions.map((a) => (
                        <Button
                          key={a.action + a.label}
                          type="button"
                          size="sm"
                          variant={a.tone === "danger" ? "destructive-outline" : "secondary"}
                          disabled={busy}
                          data-archway-action={a.action}
                          onClick={() => requestBulk(a)}
                        >
                          {a.label}
                        </Button>
                      ))}
                      <button type="button" onClick={() => setSelected(new Set())} className="ml-auto text-xs text-muted underline cursor-pointer">Clear selection</button>
                    </div>
                  </th>
                </tr>
              ) : (
                <tr className="border-b border-line bg-surface-strong text-xs font-medium text-muted">
                  <th className="w-9 px-3 py-1.5">{bulkActions.length > 0 && allChecked}</th>
                  {visible.map((c) => (
                    <th key={c.key} aria-sort={effectiveSort?.key === c.key ? (effectiveSort.dir === 1 ? "ascending" : "descending") : undefined}
                      className={`whitespace-nowrap px-3 py-1.5 font-medium ${c.align === "right" ? "text-right" : ""}`}>
                      {c.sortable ? (
                        <button type="button" onClick={() => toggleSort(c.key)} className="inline-flex items-center gap-1 hover:text-fg cursor-pointer">
                          {c.label}{effectiveSort?.key === c.key ? <span aria-hidden>{effectiveSort.dir === 1 ? "↑" : "↓"}</span> : null}
                        </button>
                      ) : c.label}
                    </th>
                  ))}
                </tr>
              )}
            </thead>
            <tbody className="divide-y divide-line">
              {shown.map((r) => (
                <tr key={r.id} data-selected={selected.has(r.id)} className={`h-9 hover:bg-hover ${selected.has(r.id) ? "bg-surface-strong" : ""}`}>
                  <td className="px-3 py-1">
                    {bulkActions.length > 0 && (
                      <input type="checkbox" aria-label={`Select ${r.label ?? "row"}`} checked={selected.has(r.id)}
                        onChange={() => { const n = new Set(selected); if (n.has(r.id)) n.delete(r.id); else n.add(r.id); setSelected(n); }} />
                    )}
                  </td>
                  {visible.map((c) => <td key={c.key} className={`px-3 py-1 ${c.align === "right" ? "text-right" : ""}`}>{r.cells[c.key] ?? ""}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {(prevHref || nextHref) && (
          <nav aria-label="Pagination" className="flex items-center justify-center gap-1 border-t border-line py-1.5">
            {prevHref ? <Link href={prevHref} aria-label="Previous page" className={iconBtn}><ChevronLeft className="size-4" aria-hidden /></Link> : <span aria-disabled="true" aria-label="Previous page" className={`${iconBtn} opacity-30`}><ChevronLeft className="size-4" aria-hidden /></span>}
            {nextHref ? <Link href={nextHref} aria-label="Next page" className={iconBtn}><ChevronRight className="size-4" aria-hidden /></Link> : <span aria-disabled="true" aria-label="Next page" className={`${iconBtn} opacity-30`}><ChevronRight className="size-4" aria-hidden /></span>}
          </nav>
        )}
        </>
      )}
    </div>
  );
}
