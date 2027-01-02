"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowDownUp, Boxes, ChevronDown, ChevronLeft, ChevronRight, Columns3, FileEdit, FileText, Gift, Link2, ListFilter, Menu as MenuIcon, MoreHorizontal, Package, Percent, Plus, Repeat, RotateCcw, Search, ShieldCheck,
  ShoppingBag, Users, X, Landmark, ShieldAlert,
} from "lucide-react";
import { captureReport, CaptureResults, type CaptureReport } from "./capture-results.tsx";
import type { Answer } from "../lib/action-outcome.ts";
import { APPROVER_HINT } from "../lib/format.ts";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "./governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "./page.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.tsx";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu.tsx";
import { Input } from "./ui/input.tsx";
import { NativeSelect } from "./ui/native-select.tsx";
import { SimpleTooltip, TooltipProvider } from "./ui/tooltip.tsx";
import { activeView, filterQuery, nextServerSort, parseServerSort, tabHrefWithSort, type SavedView } from "../lib/index-query.ts";
import {
  readStoreSelection,
  DEFAULT_STORE_SELECTION_MAX,
  type SelectAllConfig,
  type StoreSelectedItem,
} from "../lib/index-selection.ts";

const ICONS = {
  orders: ShoppingBag, products: Package, customers: Users, discounts: Percent, "gift-cards": Gift,
  subscriptions: Repeat, returns: RotateCcw, pages: FileText, menus: MenuIcon, redirects: Link2,
  approvals: ShieldCheck, inventory: Boxes, drafts: FileEdit, finance: Landmark, disputes: ShieldAlert,
} as const;
export type EmptyIcon = keyof typeof ICONS;

export type IndexColumn = { key: string; label: string; align?: "right" | undefined; defaultHidden?: boolean | undefined; sortable?: boolean | undefined };
/** `label` names the row for assistive tech ("Select #1001"); `sort` holds each sortable column's value. */
export type IndexRow = { id: string; label?: string | undefined; version?: number | undefined; linkValue?: string | undefined; cells: Record<string, ReactNode>; sort?: Record<string, string | number> | undefined };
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
  kind?: "per_row" | "batch" | "tags" | "collection" | undefined;
  method: "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  body?: Record<string, unknown> | undefined;
  tagMode?: "add" | "remove" | undefined;
  tagResource?: "order" | "product" | "customer" | "draft_order" | undefined;
  collectionMode?: "add" | "remove" | undefined;
  tone?: "danger" | undefined;
  confirm?: string | undefined;
  overflow?: boolean | undefined;
};

type CollectionOption = { id: string; title: string; version: number };

export type SelectionLink = {
  label: string;
  action: string;
  href: string;
  param?: string | undefined;
  min?: number | undefined;
  max?: number | undefined;
  useLinkValue?: boolean | undefined;
};

export type EmptyConfig = {
  icon: EmptyIcon;
  text: string;
  filteredText?: string | undefined;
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
  selectionLink?: SelectionLink | undefined;
  selectionLinks?: readonly SelectionLink[] | undefined;
  bulkActions?: readonly BulkAction[] | undefined;
  availableTags?: readonly string[] | undefined;
  selectAllConfig?: SelectAllConfig | undefined;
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
  const [storeSelection, setStoreSelection] = useState<{ items: StoreSelectedItem[]; capped: boolean } | null>(null);
  const [selectingStore, setSelectingStore] = useState(false);
  const selectionRequest = useRef<AbortController | null>(null);
  const [showSelectedOnly, setShowSelectedOnly] = useState(false);
  const [result, setFeedback] = useState<ActionFeedback | CaptureReport | null>(null);
  const feedback = result?.kind === "captures" ? null : result;
  // Orders is keyed by store, staff and grants. A fresh marker prevents a
  // remount from resuming the old batch. Leave any request already sent alone.
  const captureView = useRef<AbortSignal | null>(null);
  useLayoutEffect(() => {
    if (resource !== "orders") return;
    const view = new AbortController();
    captureView.current = view.signal;
    return () => view.abort();
  }, [resource, staffId]);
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
  const [tagFilter, setTagFilter] = useState("");
  const [collectionAction, setCollectionAction] = useState<BulkAction | null>(null);
  const [collections, setCollections] = useState<CollectionOption[] | "error" | null>(null);
  useEffect(() => {
    if (!collectionAction) return;
    let closed = false;
    type Collection = { id: string; title: string; version?: number; kind?: string; ruleSet?: unknown };
    void callAdminApi<{ collections: Collection[] }>("/collections?limit=100")
      .then(({ ok, data }) => {
        if (closed) return;
        if (!ok || !data?.collections) {
          setCollections("error");
          return;
        }
        setCollections(data.collections
          .filter((c) => c.kind !== "smart" && !c.ruleSet)
          .map((c) => ({ id: c.id, title: c.title, version: c.version ?? 1 })));
      })
      .catch(() => { if (!closed) setCollections("error"); });
    return () => { closed = true; };
  }, [collectionAction]);
  const [collectionId, setCollectionId] = useState("");
  const [collectionFilter, setCollectionFilter] = useState("");
  const [viewBusy, setViewBusy] = useState(false);
  const [deletingView, setDeletingView] = useState<SavedView | null>(null);
  /** The bulk result banner takes focus when a bulk action ends: the toolbar that held the focused button is gone by then. */
  const feedbackRef = useRef<HTMLDivElement>(null);
  /** The filter being added takes focus once the Add filter menu has closed: the menu holds focus while it is open. */
  const filterFieldRef = useRef<HTMLInputElement | HTMLSelectElement | null>(null);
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

  function cancelStoreSelection() {
    selectionRequest.current?.abort();
    selectionRequest.current = null;
    setSelectingStore(false);
  }

  // Erasing customers or removing a filtered tag can change the page during refresh.
  // Keep the result and any in-flight action, but never reuse a confirmation or a store-wide selection.
  const customerRows = resource === "customers" ? JSON.stringify(rows.map(row => row.id)) : null;
  const [previousRows, setPreviousRows] = useState(customerRows);
  if (previousRows !== customerRows) {
    setPreviousRows(customerRows);
    setSelected(new Set(storeSelection ? [] : rows.filter(row => selected.has(row.id)).map(row => row.id)));
    setStoreSelection(null);
    setShowSelectedOnly(false);
    setConfirmAction(null);
    setTagAction(null);
    setCollectionAction(null);
  }
  useLayoutEffect(() => cancelStoreSelection, [customerRows]);

  function selectPage() {
    cancelStoreSelection();
    setStoreSelection(null);
    setSelected(new Set(rows.map((r) => r.id)));
  }

  function clearAllSelection() {
    cancelStoreSelection();
    setSelected(new Set());
    setStoreSelection(null);
    setShowSelectedOnly(false);
  }

  async function selectAllMatchingInStore() {
    if (!props.selectAllConfig || selectionRequest.current || busy || confirmAction || tagAction || collectionAction) return;
    const request = new AbortController();
    selectionRequest.current = request;
    setSelectingStore(true);
    if (result?.kind !== "captures") setFeedback(null);
    const pageItems = rows.map((r) => ({
      id: r.id,
      version: r.version ?? 1,
      ...(r.linkValue ? { linkValue: r.linkValue } : {}),
    }));
    try {
      const result = await readStoreSelection(
        props.selectAllConfig, pageItems, request.signal,
        path => callAdminApi<Record<string, unknown>>(path, { method: "GET" }),
      );
      if (request.signal.aborted || !result) return;
      if ("error" in result) {
        setFeedback({ kind: "error", message: result.error });
        return;
      }
      setSelected(new Set(rows.map((r) => r.id)));
      setStoreSelection(result);
    } finally {
      if (!request.signal.aborted) {
        selectionRequest.current = null;
        setSelectingStore(false);
      }
    }
  }

  function go(next: Record<string, string>) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(next)) if (v.trim() !== "") q.set(k, v.trim());
    clearAllSelection();
    router.push(q.size > 0 ? `${pathname}?${q.toString()}` : pathname);
  }
  const filterOnly = (): Record<string, string> => Object.fromEntries(new URLSearchParams(current));

  function requestBulk(a: BulkAction) {
    if (a.kind === "tags") {
      setTagInput("");
      setTagFilter("");
      setTagAction(a);
      return;
    }
    if (a.kind === "collection") {
      setCollectionFilter("");
      setCollections(null);
      setCollectionId("");
      setCollectionAction(a);
      return;
    }
    if (a.confirm) {
      setConfirmAction(a);
      return;
    }
    void executeBulk(a);
  }

  async function executeBulk(a: BulkAction, tagsList?: string[], pickedCollection?: CollectionOption) {
    const capture = resource === "orders" && a.action === "cm.orders.capture";
    const view = capture ? captureView.current : null;
    if (capture && (!view || view.aborted)) return;
    setBusy(true);
    setFeedback(null);
    const activeItems: StoreSelectedItem[] = storeSelection
      ? storeSelection.items
      : [...selected].map((id) => {
          const row = rows.find((r) => r.id === id);
          return { id, version: row?.version ?? 1, ...(row?.linkValue ? { linkValue: row.linkValue } : {}) };
        });
    const ids = activeItems.map((x) => x.id);
    const captureReplies: Answer[] | null = capture ? [] : null;
    let done = false;

    try {
      if (a.kind === "collection") {
        if (!pickedCollection) {
          setFeedback({ kind: "error", message: "Select a collection first." });
          return;
        }
        let ver = pickedCollection.version;
        let ok = 0;
        let pending = 0;
        const errors: string[] = [];
        let firstPending: { requestId: string; reason: string } | null = null;
        for (const id of ids) {
          const res = await callAdminApi<{ version?: number }>(
            `/collections/${encodeURIComponent(pickedCollection.id)}/products/${encodeURIComponent(id)}?expectedVersion=${ver}`,
            {
              method: a.collectionMode === "remove" ? "DELETE" : "PUT",
              idempotencyKey: `ui-bulk-${a.action}-${pickedCollection.id}-${id}-${crypto.randomUUID()}`,
            },
          );
          if (res.pending) {
            pending += 1;
            firstPending ??= res.pending;
          } else if (res.ok) {
            ok += 1;
            if (typeof res.data?.version === "number") ver = res.data.version;
          } else {
            errors.push(res.error ?? "failed");
          }
        }
        if (errors.length > 0) setFeedback({ kind: "error", message: `${errors.length} of ${ids.length} failed: ${errors[0]}` });
        else if (pending > 0 && firstPending) setFeedback({ kind: "pending", ...firstPending, reason: `${pending} sent for approval. ${firstPending.reason}` });
        else setFeedback({ kind: "ok", message: `${a.label} (${pickedCollection.title}): ${ok} updated.` });
        done = errors.length === 0;
      } else if (a.kind === "batch" || a.kind === "tags") {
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
        for (const item of activeItems) {
          const res = await callAdminApi(a.path.replace("{id}", encodeURIComponent(item.id)).replace("{version}", String(item.version)), {
            method: a.method,
            ...(a.body !== undefined ? { body: a.body } : {}),
            idempotencyKey: `ui-bulk-${a.action}-${item.id}-${crypto.randomUUID()}`,
          });
          if (view?.aborted) return;
          captureReplies?.push(res);
          if (res.pending) {
            pending += 1;
            firstPending ??= res.pending;
          } else if (res.ok) ok += 1;
          else errors.push(res.error ?? "failed");
        }
        if (captureReplies) setFeedback(captureReport(staffId, activeItems, captureReplies));
        else if (errors.length > 0) setFeedback({ kind: "error", message: `${errors.length} of ${ids.length} failed: ${errors[0]}` });
        else if (pending > 0 && firstPending) setFeedback({ kind: "pending", ...firstPending, reason: `${pending} sent for approval. ${firstPending.reason}` });
        else setFeedback({ kind: "ok", message: `${a.label}: ${ok} done.` });
        done = errors.length === 0;
      }
    } catch {
      if (view?.aborted) return;
      // The request never got an answer (the network dropped): say so, and keep the selection so a retry does not mean picking the rows again.
      if (captureReplies) setFeedback(captureReport(staffId, activeItems, captureReplies));
      else setFeedback({ kind: "error", message: `${a.label} did not get an answer. Check the list before you try again: some rows may have changed.` });
    } finally {
      setBusy(false);
      setConfirmAction(null);
      setTagAction(null);
      setCollectionAction(null);
      if (!view?.aborted) {
        if (done) clearAllSelection();
        router.refresh();
        requestAnimationFrame(() => {
          if (!view?.aborted) feedbackRef.current?.focus();
        });
      }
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
  const tagSuggestions = useMemo(() => {
    const set = new Set<string>();
    for (const t of props.availableTags ?? []) if (t.trim()) set.add(t.trim());
    const needle = tagFilter.trim().toLowerCase();
    return [...set].sort((a, b) => a.localeCompare(b)).filter((t) => !needle || t.toLowerCase().includes(needle));
  }, [props.availableTags, tagFilter]);

  function toggleSuggestedTag(tag: string) {
    const lower = tag.toLowerCase();
    const exists = parsedTags.some((t) => t.toLowerCase() === lower);
    const next = exists ? parsedTags.filter((t) => t.toLowerCase() !== lower) : [...parsedTags, tag];
    setTagInput(next.join(", "));
  }

  const allSelectionLinks: readonly SelectionLink[] = [
    ...(props.selectionLink ? [props.selectionLink] : []),
    ...(props.selectionLinks ?? []),
  ];
  const hasSelection = bulkActions.length > 0 || allSelectionLinks.length > 0;
  const primaryBulkActions = bulkActions.filter((a) => !a.overflow);
  const overflowBulkActions = bulkActions.filter((a) => a.overflow);
  const visibleRows = showSelectedOnly && selected.size > 0 ? shown.filter((r) => selected.has(r.id)) : shown;
  const activeSelectionCount = storeSelection ? storeSelection.items.length : selected.size;
  const filteredCollections = useMemo(() => {
    const needle = collectionFilter.trim().toLowerCase();
    if (!Array.isArray(collections)) return [];
    return collections.filter((c) => !needle || c.title.toLowerCase().includes(needle));
  }, [collections, collectionFilter]);

  function selectionLinkHref(link: SelectionLink) {
    const values = storeSelection
      ? storeSelection.items.map((r) => (link.useLinkValue && r.linkValue ? r.linkValue : r.id))
      : rows
          .filter((r) => selected.has(r.id))
          .map((r) => (link.useLinkValue && r.linkValue ? r.linkValue : r.id));
    return `${link.href}?${link.param ?? "ids"}=${values.map(encodeURIComponent).join(",")}`;
  }

  const chips = filters.filter((f) => (params[f.key] ?? "") !== "");
  const EmptyIconC = ICONS[empty.icon];
  const tab = (active: boolean) =>
    `inline-flex items-center gap-1 rounded-[var(--radius-sm)] px-2 py-1 text-[13px] font-medium ${active ? "bg-surface-strong text-fg" : "text-muted hover:bg-hover"}`;

  const activeFilter = adding ? filters.find(f => f.key === adding) : undefined;
  const gate = "text-[13px]";
  const iconBtn = "inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg";
  const someSelected = selected.size > 0 && !allSelected;
  const allChecked = (
    <span className="inline-flex items-center gap-0.5">
      <input
        type="checkbox"
        aria-label="Select all on page"
        checked={allSelected}
        ref={(el) => { if (el) el.indeterminate = someSelected; }}
        onChange={() => {
          if (allSelected) clearAllSelection();
          else selectPage();
        }}
      />
      {props.selectAllConfig && (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Selection options"
              disabled={selectingStore || busy}
              className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted hover:bg-hover hover:text-fg"
            >
              <ChevronDown className="size-3" aria-hidden />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem onSelect={selectPage}>
              Select this page ({rows.length})
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void selectAllMatchingInStore()}>
              {selectingStore ? "Loading matching items..." : "Select all matching in store"}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => clearAllSelection()}>
              Unselect all
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </span>
  );

  return (
    <div className="min-w-0 max-w-full overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface" data-testid={`index-${resource}`}>
      {/* Confirm dialog for destructive bulk actions */}
      {confirmAction && (
        <ConfirmDialog
          open={Boolean(confirmAction)}
          onOpenChange={(open) => { if (!open) setConfirmAction(null); }}
          title={confirmAction.label}
          description={(confirmAction.confirm ?? "").replace("{n}", String(activeSelectionCount))}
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
                  ? `Enter comma-separated tags to remove from ${activeSelectionCount} selected item(s).`
                  : `Enter comma-separated tags to add to ${activeSelectionCount} selected item(s).`}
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
                {(props.availableTags?.length ?? 0) > 0 && (
                  <div className="space-y-1.5 rounded-[var(--radius-sm)] border border-line bg-surface-subtle p-2">
                    <Input
                      aria-label="Filter existing tags"
                      value={tagFilter}
                      onChange={(e) => setTagFilter(e.target.value)}
                      placeholder="Filter existing tags..."
                      className="h-7 text-xs"
                    />
                    <div className="max-h-32 space-y-1 overflow-y-auto">
                      {tagSuggestions.length === 0 ? (
                        <p className="px-1 py-1 text-xs text-muted">No matching existing tags.</p>
                      ) : (
                        tagSuggestions.map((tag) => {
                          const checked = parsedTags.some((t) => t.toLowerCase() === tag.toLowerCase());
                          return (
                            <label key={tag} className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 text-xs text-fg hover:bg-hover">
                              <input type="checkbox" checked={checked} onChange={() => toggleSuggestedTag(tag)} />
                              <span className="truncate">{tag}</span>
                            </label>
                          );
                        })
                      )}
                    </div>
                  </div>
                )}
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

      {/* Bulk collection membership dialog */}
      {collectionAction && (
        <Dialog open={Boolean(collectionAction)} onOpenChange={(open) => { if (!open) setCollectionAction(null); }}>
          <DialogContent className="max-w-sm">
            <DialogHeader>
              <DialogTitle>{collectionAction.label}</DialogTitle>
              <DialogDescription>
                {collectionAction.collectionMode === "remove"
                  ? `Choose a manual collection to remove ${activeSelectionCount} selected product(s) from.`
                  : `Choose a manual collection to add ${activeSelectionCount} selected product(s) to.`}
              </DialogDescription>
            </DialogHeader>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const picked = filteredCollections.find((c) => c.id === collectionId);
                if (!picked) return;
                void executeBulk(collectionAction, undefined, picked);
              }}
            >
              <div className="space-y-2.5 p-4">
                <Input
                  aria-label="Filter collections"
                  value={collectionFilter}
                  onChange={(e) => { setCollectionFilter(e.target.value); setCollectionId(""); }}
                  placeholder="Search manual collections..."
                  className="h-8 text-xs"
                />
                <div className="max-h-44 space-y-1 overflow-y-auto rounded-[var(--radius-sm)] border border-line bg-surface-subtle p-2">
                  {collections === null ? (
                    <p role="status" className="text-xs text-muted">Loading collections…</p>
                  ) : collections === "error" ? (
                    <p role="alert" className="banner banner-err">Could not load collections. Close this dialog and try again.</p>
                  ) : filteredCollections.length === 0 ? (
                    <p className="px-1 py-1 text-xs text-muted">No manual collections found.</p>
                  ) : (
                    filteredCollections.map((col) => (
                      <label key={col.id} className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs text-fg hover:bg-hover">
                        <input
                          type="radio"
                          name="bulk-collection"
                          checked={collectionId === col.id}
                          onChange={() => setCollectionId(col.id)}
                        />
                        <span className="truncate">{col.title}</span>
                      </label>
                    ))
                  )}
                </div>
              </div>
              <DialogFooter>
                <Button type="button" variant="secondary" disabled={busy} onClick={() => setCollectionAction(null)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={busy || !collectionId} data-archway-action={collectionAction.action}>
                  {busy ? "Saving..." : collectionAction.label}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}

      {result?.kind === "captures" && resource === "orders" && result.staffId === staffId &&
        bulkActions.some(a => a.action === "cm.orders.capture") && (
          <div ref={feedbackRef} tabIndex={-1} className="m-3 outline-none">
            <CaptureResults report={result} approverHint={APPROVER_HINT} />
          </div>
        )}

      {/* One line: view tabs, search, filter, columns, sort. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-2 py-1.5">
        <div role="tablist" aria-label="Saved views" className="flex flex-wrap items-center gap-0.5">
          <Link
            role="tab"
            prefetch={false}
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
              prefetch={false}
              aria-selected={tabMatch?.key === t.key && !matched}
              href={serverSort ? tabHrefWithSort(pathname, t.query, activeSortParam) : `${pathname}?${t.query}`}
              className={tab(tabMatch?.key === t.key && !matched)}
            >
              {t.label}
            </Link>
          ))}
          {views.map((v) => (
            <span key={v.id} className="inline-flex items-center">
              <Link role="tab" prefetch={false} aria-selected={matched?.id === v.id} href={`${pathname}?${v.query}`} className={tab(matched?.id === v.id)}>{v.name}</Link>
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
        <TooltipProvider>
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
        </TooltipProvider>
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
          {activeFilter && (
            <span className="flex items-center gap-1.5 rounded-[var(--radius-md)] border border-line-strong bg-bg px-2 py-1">
              <span className="text-xs text-muted">{activeFilter.label}</span>
              {activeFilter.type === "select" ? (
                <NativeSelect
                  aria-label={activeFilter.label}
                  ref={(field) => { filterFieldRef.current = field; }}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  className="h-7 w-40 border border-line bg-surface px-2 text-xs"
                >
                  <option value="">Any</option>
                  {activeFilter.options?.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </NativeSelect>
              ) : (
                <Input
                  aria-label={activeFilter.label}
                  ref={(field) => { filterFieldRef.current = field; }}
                  type={activeFilter.type === "date" ? "date" : "text"}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setAdding(null);
                    } else if (e.key === "Enter") {
                      e.preventDefault();
                      go({ ...filterOnly(), [activeFilter.key]: draft });
                      setAdding(null);
                    }
                  }}
                  className="h-7 w-40 text-xs"
                />
              )}
              <Button type="button" size="sm" data-archway-action="admin.filter.apply" onClick={() => { go({ ...filterOnly(), [activeFilter.key]: draft }); setAdding(null); }}>
                Apply
              </Button>
              <button type="button" aria-label="Cancel filter" onClick={() => setAdding(null)} className="rounded p-1 hover:bg-hover cursor-pointer">
                <X className="size-3" aria-hidden />
              </button>
            </span>
          )}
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
      {selectingStore && (
        <div className="m-3 flex flex-wrap items-center gap-2 text-sm" role="status">
          Loading matching items…
          <button type="button" onClick={cancelStoreSelection} className="cursor-pointer underline max-sm:min-h-11">Cancel selection</button>
        </div>
      )}
      {feedback && <div ref={feedbackRef} tabIndex={-1} className="m-3 outline-none"><GovernedFeedback feedback={feedback} /></div>}

      {props.error && rows.length === 0 ? null : rows.length === 0 ? (
        <div className="flex flex-col items-center gap-2 px-6 py-14 text-center" data-testid="index-empty">
          <EmptyIconC className="size-9 text-dim" aria-hidden />
          <p className="max-w-sm text-sm text-fg">{current !== "" ? (empty.filteredText ?? "No results match these filters.") : empty.text}</p>
          {current === "" && empty.actionLabel && empty.actionHref && (
            <Link href={empty.actionHref} prefetch={false} data-archway-action={empty.actionName ?? `${resource}.create`} className={`${BUTTON_PRIMARY} mt-2`}>{empty.actionLabel}</Link>
          )}
          {current !== "" && <Link href={pathname} prefetch={false} className={`${BUTTON_SECONDARY} mt-2`}>Clear filters</Link>}
        </div>
      ) : (
        <>
        {/* Anchor absolute screen-reader labels inside the scroll area, even in offscreen columns. */}
        <div className="relative min-w-0 max-w-full overflow-x-auto">
          <table className={`w-full border-collapse text-left text-[13px] ${visible.length >= 9 ? "min-w-max" : visible.length >= 6 ? "min-w-3xl" : visible.length === 5 ? "min-w-xl" : ""}`}>
            <thead>
              {selected.size > 0 ? (
                <>
                <tr className="border-b border-line bg-surface-strong">
                  <th className="w-12 px-3 py-2 align-middle">{allChecked}</th>
                  <th colSpan={visible.length} className="px-3 py-1 font-normal">
                    <div role="toolbar" aria-label="Bulk actions" className="flex flex-wrap items-center gap-1.5">
                      <span className="mr-1 text-[13px] font-medium" aria-live="polite">
                        {storeSelection
                          ? `All ${storeSelection.items.length} matching selected${storeSelection.capped ? ` (first ${props.selectAllConfig?.max ?? DEFAULT_STORE_SELECTION_MAX})` : ""}`
                          : `${selected.size} selected on this page`}
                      </span>
                      {allSelectionLinks
                        .filter((link) => (link.min === undefined || activeSelectionCount >= link.min) && (link.max === undefined || activeSelectionCount <= link.max))
                        .map((link) =>
                          !busy && !selectingStore ? (
                            <Link
                              key={link.action + link.label}
                              prefetch={false}
                              className={BUTTON_SECONDARY}
                              data-archway-action={link.action}
                              href={selectionLinkHref(link)}
                            >
                              {link.label}
                            </Link>
                          ) : null,
                        )}
                      {primaryBulkActions.map((a) => (
                        <Button
                          key={a.action + a.label}
                          type="button"
                          size="sm"
                          variant={a.tone === "danger" ? "destructive-outline" : "secondary"}
                          disabled={busy || selectingStore}
                          data-archway-action={a.action}
                          onClick={() => requestBulk(a)}
                        >
                          {a.label}
                        </Button>
                      ))}
                      {overflowBulkActions.length > 0 && (
                        <DropdownMenu modal={false}>
                          <DropdownMenuTrigger asChild>
                            <Button type="button" size="sm" variant="secondary" disabled={busy || selectingStore} aria-label="More bulk actions">
                              <MoreHorizontal className="size-4" aria-hidden />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="start">
                            {overflowBulkActions.map((a) => (
                              <DropdownMenuItem
                                key={a.action + a.label}
                                disabled={busy || selectingStore}
                                destructive={a.tone === "danger"}
                                data-archway-action={a.action}
                                onSelect={() => requestBulk(a)}
                              >
                                {a.label}
                              </DropdownMenuItem>
                            ))}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                      <button
                        type="button"
                        aria-pressed={showSelectedOnly}
                        onClick={() => setShowSelectedOnly((prev) => !prev)}
                        className="ml-auto text-xs text-muted underline cursor-pointer hover:text-fg"
                      >
                        {showSelectedOnly ? "Show all rows" : "Show all selected"}
                      </button>
                      <button
                        type="button"
                        onClick={() => clearAllSelection()}
                        className="text-xs text-muted underline cursor-pointer hover:text-fg"
                      >
                        Clear selection
                      </button>
                    </div>
                  </th>
                </tr>
                {allSelected && props.selectAllConfig && (nextHref || storeSelection) && (
                  <tr className="border-b border-line bg-surface-subtle text-xs text-muted">
                    <td colSpan={visible.length + 1} className="px-3 py-1.5 text-center">
                      {storeSelection ? (
                        <span>
                          All {storeSelection.items.length} matching item(s) in this store are selected
                          {storeSelection.capped ? ` (limited to ${props.selectAllConfig.max ?? DEFAULT_STORE_SELECTION_MAX} per bulk action)` : ""}.{" "}
                          <button type="button" onClick={() => clearAllSelection()} className="cursor-pointer font-medium text-fg underline">
                            Clear selection
                          </button>
                        </span>
                      ) : (
                        <span>
                          All {rows.length} item(s) on this page are selected.{" "}
                          <button
                            type="button"
                            disabled={selectingStore || busy}
                            onClick={() => void selectAllMatchingInStore()}
                            className="cursor-pointer font-medium text-fg underline"
                          >
                            {selectingStore ? "Loading matching items..." : "Select all matching in store"}
                          </button>
                        </span>
                      )}
                    </td>
                  </tr>
                )}
                </>
              ) : (
                <tr className="border-b border-line bg-surface-strong text-xs font-medium text-muted">
                  <th className="w-12 whitespace-nowrap px-3 py-2 align-middle">{hasSelection && allChecked}</th>
                  {visible.map((c) => (
                    <th key={c.key} aria-sort={effectiveSort?.key === c.key ? (effectiveSort.dir === 1 ? "ascending" : "descending") : undefined}
                      className={`whitespace-nowrap px-3 py-2 align-middle font-medium ${c.align === "right" ? "text-right" : ""}`}>
                      {c.sortable ? (
                        <button type="button" onClick={() => toggleSort(c.key)} className="inline-flex items-center gap-1 whitespace-nowrap hover:text-fg cursor-pointer">
                          {c.label}{effectiveSort?.key === c.key ? <span aria-hidden>{effectiveSort.dir === 1 ? "↑" : "↓"}</span> : null}
                        </button>
                      ) : c.label}
                    </th>
                  ))}
                </tr>
              )}
            </thead>
            <tbody className="divide-y divide-line">
              {visibleRows.map((r) => (
                <tr key={r.id} data-selected={selected.has(r.id)} className={`h-10 hover:bg-hover ${selected.has(r.id) ? "bg-surface-strong" : ""}`}>
                  <td className="whitespace-nowrap px-3 py-2 align-middle">
                    {hasSelection && (
                      <input type="checkbox" aria-label={`Select ${r.label ?? "row"}`} checked={selected.has(r.id)}
                        onChange={() => {
                          cancelStoreSelection();
                          setStoreSelection(null);
                          const n = new Set(selected);
                          if (n.has(r.id)) n.delete(r.id);
                          else n.add(r.id);
                          setSelected(n);
                          if (n.size === 0) setShowSelectedOnly(false);
                        }} />
                    )}
                  </td>
                  {visible.map((c) => <td key={c.key} className={`whitespace-nowrap px-3 py-2 align-middle ${c.align === "right" ? "text-right" : ""}`}>{r.cells[c.key] ?? ""}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        </>
      )}
      {(rows.length > 0 || (!props.error && empty.filteredText)) && (prevHref || nextHref) && (
        <nav aria-label="Pagination" className="flex items-center justify-center gap-1 border-t border-line py-1.5">
          {prevHref ? <Link href={prevHref} prefetch={false} aria-label="Previous page" className={iconBtn}><ChevronLeft className="size-4" aria-hidden /></Link> : <span aria-disabled="true" aria-label="Previous page" className={`${iconBtn} opacity-30`}><ChevronLeft className="size-4" aria-hidden /></span>}
          {nextHref ? <Link href={nextHref} prefetch={false} aria-label="Next page" className={iconBtn}><ChevronRight className="size-4" aria-hidden /></Link> : <span aria-disabled="true" aria-label="Next page" className={`${iconBtn} opacity-30`}><ChevronRight className="size-4" aria-hidden /></span>}
        </nav>
      )}
    </div>
  );
}
