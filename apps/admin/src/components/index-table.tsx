"use client";

import { Checkbox as SharedCheckbox, Input as SharedInput } from "@archwayai/ui/ui";
import { DataTable, Checkbox, EmptyState, Toast } from "@archwayai/ui/ui";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  TriangleAlert, ArrowDownUp, Boxes, ChevronDown, ChevronLeft, ChevronRight, Columns3, FileEdit, FileText, Gift, Link2, ListFilter, Menu as MenuIcon, MoreHorizontal, Package, Percent, Plus, Repeat, RotateCcw, Search, ShieldCheck,
  ShoppingBag, Users, X, Landmark, ShieldAlert,
} from "lucide-react";
import { TitleSlot, useFrameSlots } from "./frame-page.tsx";
import { useOrderCaptures } from "./order-captures.tsx";
import { customerResult, type CustomerReply } from "./customer-bulk-result.ts";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "./governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "./page.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { ConfirmDialog, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.tsx";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu.tsx";
import { Combobox } from "./ui/combobox.tsx";
import { Input, Textarea } from "./ui/input.tsx";
import { SimpleSelect } from "./ui/select.tsx";
import { SimpleTooltip } from "./ui/tooltip.tsx";
import { activeView, filterQuery, nextServerSort, parseServerSort, tabHrefWithSort, type SavedView } from "../lib/index-query.ts";
import {
  buildStorePagePath,
  DEFAULT_STORE_SELECTION_MAX,
  extractStorePageItems,
  mergeStoreSelected,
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
export type IndexRow = { itemCount?: number | null | undefined; confirmationFacts?: Record<string, string>; canDelete?: boolean; id: string; label?: string | undefined; version?: number | undefined; linkValue?: string | undefined; cells: Record<string, ReactNode>; sort?: Record<string, string | number> | undefined };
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

export type CollectionOption = { id: string; title: string; version: number };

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
  showImport?: boolean;
  icon: EmptyIcon;
  text: string;
  actionLabel?: string | undefined;
  actionHref?: string | undefined;
  actionName?: string | undefined;
};

export type IndexTableProps = {
  resultCount?: number;
  truncated?: boolean;
  resource: string;
  staffId: string;
  columns: readonly IndexColumn[];
  rows: readonly IndexRow[];
  summary?: ReactNode;
  controls?: ReactNode;
  namedDateRange?: boolean;
  toolsInFilter?: boolean;
  filters?: readonly FilterDef[] | undefined;
  /** Current URL params, for the search box, chips and saved-view matching. */
  params: Record<string, string>;
  views: readonly SavedView[];
  /** Built-in tabs after "All" (Unfulfilled, Unpaid ...); saved views follow them. */
  allCount?: number | undefined;
  tableTotal?: number | undefined;
  moreHref?: string | undefined;
  tabs?: readonly ViewTab[] | undefined;
  selectionLink?: SelectionLink | undefined;
  selectionLinks?: readonly SelectionLink[] | undefined;
  bulkActions?: readonly BulkAction[] | undefined;
  availableTags?: readonly string[] | undefined;
  availableCollections?: readonly CollectionOption[] | undefined;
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

// Leave the variable-length column (name, action or description) flexible.
// Optional columns share that space when the merchant enables them.
const listWidths: Record<string, Record<string, string>> = {
  customers: { location: "18%", subscription: "13%", orders: "6%", spent: "12%" },
  orders: { order: "7.5%", date: "7%", next: "18%", items: "7%", delivery: "9%", tags: "8%", total: "10%" },
  drafts: { draft: "9%", date: "10%", status: "13%", items: "7%", total: "15%" },
  abandoned_checkouts: { checkout: "8%", date: "9.5%", emailStatus: "10.5%", recoveryStatus: "13%", checkoutStatus: "10%", items: "6%", total: "9%" },
  returns: { return: "10%", order: "7.5%", type: "9%", status: "15%", items: "7%", balance: "13%" },
  approvals: { requester: "18%", money: "15%", status: "13%", created: "15%" },
  "payments-check": { order: "9%", commerce: "16%", stripe: "21%", seen: "12%" },
  subscriptions: { customer: "16%", status: "15%", cadence: "15%", next: "15%" },
};

export function IndexTable(props: IndexTableProps) {
  const { resource, staffId, columns, rows, filters = [], params, views, tabs = [], bulkActions = [], prevHref, nextHref, moreHref, empty, serverSort = false, defaultSort } = props;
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

  const captures = useOrderCaptures(resource === "orders" ? rows.map(({ id, version, linkValue }) => ({ id, version: version ?? 1, linkValue })) : []);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [storeSelection, setStoreSelection] = useState<{ items: StoreSelectedItem[]; capped: boolean } | null>(null);
  const [selectingStore, setSelectingStore] = useState(false);
  const [showSelectedOnly, setShowSelectedOnly] = useState(false);
  const [archivedIds, setArchivedIds] = useState<string[]>([]);
  const runningBulk = useRef(false);
  const [customerResults, setCustomerResults] = useState<{ label: string; result: ActionFeedback }[]>([]);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [busy, setBusy] = useState(false);
  const [advancedTools, setAdvancedTools] = useState(false);
  const showTableTools = !props.toolsInFilter || advancedTools || selected.size > 0;
  const [showOrderTools, setShowOrderTools] = useState(false);
  const [adding, setAdding] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [viewName, setViewName] = useState("");
  const [viewError, setViewError] = useState<string | null>(null);
  const { setNotice } = useFrameSlots();
  const orderNotice = resource === "orders" && setNotice ? viewError || captures.warning : null;
  useEffect(() => {
    if (!orderNotice || !setNotice) return;
    const [first, ...rest] = orderNotice.split(". ");
    setNotice({
      lead: rest.length ? first + "." : orderNotice,
      text: rest.join(". "),
      ...(viewError ? { action: { label: "Reload views", onSelect: () => {
        setViewError(null);
        router.refresh();
      } } } : {}),
    });
    return () => setNotice(null);
  }, [orderNotice, router, setNotice, viewError]);
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(null);
  const [retryCaptures, setRetryCaptures] = useState(false);
  const [eraseReason, setEraseReason] = useState("");
  const [confirmAction, setConfirmAction] = useState<BulkAction | null>(null);
  const [tagAction, setTagAction] = useState<BulkAction | null>(null);
  const [tagInput, setTagInput] = useState("");
  const [tagFilter, setTagFilter] = useState("");
  const [collectionAction, setCollectionAction] = useState<BulkAction | null>(null);
  const [collectionId, setCollectionId] = useState("");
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
  const sortedColumn = columns.find(c => c.key === effectiveSort?.key);
  const conflictingView = resource === "orders" && viewError
    ? views.find(view => view.name.toLowerCase() === viewName.trim().toLowerCase())
    : undefined;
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

  function clearAllSelection() {
    setSelected(new Set());
    setStoreSelection(null);
    setShowSelectedOnly(false);
  }

  async function selectAllMatchingInStore() {
    if (!props.selectAllConfig || selectingStore) return;
    setSelectingStore(true);
    setFeedback(null);
    const max = props.selectAllConfig.max ?? DEFAULT_STORE_SELECTION_MAX;
    let collected: StoreSelectedItem[] = rows.map((r) => ({
      id: r.id,
      version: r.version ?? 1,
      ...(r.linkValue ? { linkValue: r.linkValue } : {}),
    }));
    let capped = false;
    let cursor: string | null = null;
    try {
      for (let page = 0; page < 10; page += 1) {
        const path = buildStorePagePath(props.selectAllConfig, cursor, Math.min(100, max));
        const res = await callAdminApi<Record<string, unknown>>(path, { method: "GET" });
        if (!res.ok || !res.data) {
          setFeedback({ kind: "error", message: res.error ?? "Could not load matching items across pages." });
          return;
        }
        const extracted = extractStorePageItems(res.data, props.selectAllConfig);
        const merged = mergeStoreSelected(collected, extracted.items, max);
        collected = merged.items;
        if (merged.capped || (extracted.nextCursor && collected.length >= max)) {
          capped = true;
          break;
        }
        if (!extracted.nextCursor) break;
        cursor = extracted.nextCursor;
      }
      setSelected(new Set(rows.map((r) => r.id)));
      setStoreSelection({ items: collected, capped });
    } catch {
      setFeedback({ kind: "error", message: "Could not load matching items across pages." });
    } finally {
      setSelectingStore(false);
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
      setCollectionId(props.availableCollections?.[0]?.id ?? "");
      setCollectionAction(a);
      return;
    }
    if (a.confirm) {
      setEraseReason("");
      setConfirmAction(a);
      return;
    }
    void executeBulk(a);
  }

  async function executeBulk(a: BulkAction, tagsList?: string[], pickedCollection?: CollectionOption, undoIds?: string[]) {
    if (runningBulk.current) return;
    runningBulk.current = true;
    setArchivedIds([]);
    setBusy(true);
    setFeedback(null);
    const activeItems: StoreSelectedItem[] = storeSelection
      ? storeSelection.items
      : [...selected].map((id) => {
          const row = rows.find((r) => r.id === id);
          return { id, version: row?.version ?? 1, ...(row?.linkValue ? { linkValue: row.linkValue } : {}) };
        });
    const ids = undoIds ?? activeItems.map((x) => x.id);
    let done = false;

    try {
      if (a.action === "cm.orders.capture") {
        const uncertain = await captures.capture(retryCaptures ? captures.uncertain : activeItems);
        setStoreSelection(null);
        setSelected(new Set(uncertain));
        setShowSelectedOnly(false);
        done = uncertain.length === 0;
      } else if (a.kind === "collection") {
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
        const res = await callAdminApi<{ updated?: number; ids?: string[]; action?: string }>(a.path, {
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
          if (a.action === "cm.order.bulk_status") {
            const changed = res.data?.ids;
            if (res.data?.action !== a.body?.action || !Array.isArray(changed) || changed.length !== res.data?.updated ||
              new Set(changed).size !== count || !changed.every(id => ids.includes(id))) {
              setFeedback({ kind: "error", message: "Order changes could not be confirmed. Check the list before trying again." });
              return;
            }
            if (res.data?.action === "close") setArchivedIds(changed);
          }
          const archived = a.action === "cm.order.bulk_status" && a.body?.action === "close" && count === 1
            ? rows.find(row => row.id === res.data?.ids?.[0])?.linkValue : null;
          setFeedback({ kind: "ok", message: archived ? `Order ${archived} is archived` : `${a.label}: ${count} updated.` });
        }
        done = res.ok;
      } else if (a.action === "cm.customer.send_invite" || a.action === "cm.customers.redact") {
        const inviting = a.action === "cm.customer.send_invite";
        const outcomes = [];
        for (const item of activeItems) {
          const label = rows.find(row => row.id === item.id)?.label || item.label || item.id;
          const response = await callAdminApi<CustomerReply>(a.path.replace("{id}", encodeURIComponent(item.id)), {
            method: a.method, body: a.body, idempotencyKey: `ui-bulk-${a.action}-${item.id}-${crypto.randomUUID()}`,
          }).catch(() => null);
          const result: ActionFeedback = response ? customerResult(inviting, response)
            : { kind: "unknown", message: "No answer. Check the customer before trying again." };
          outcomes.push({ label: !inviting && result.kind === "ok" ? `Customer ${outcomes.length + 1}` : label, result });
        }
        setCustomerResults(outcomes);
        done = true;
      } else {
        let ok = 0;
        let pending = 0;
        const errors: string[] = [];
        let firstPending: { requestId: string; reason: string } | null = null;
        for (const item of activeItems) {
          const draft = a.action === "cm.draft_order.delete" ? deletableDrafts.find(row => row.id === item.id) : null;
          if (a.action === "cm.draft_order.delete" && !draft) continue;
          const res = await callAdminApi(a.path.replace("{id}", encodeURIComponent(item.id)).replace("{version}", String(item.version)), {
            method: a.method,
            ...(a.body !== undefined ? { body: a.body } : {}),
            idempotencyKey: `ui-bulk-${a.action}-${item.id}-${crypto.randomUUID()}`,
          }).catch(error => {
            if (!draft) throw error;
            return null;
          });
          if (!res) {
            errors.push(`${draft?.label}: No answer. Check before retrying.`);
          } else if (res.pending) {
            pending += 1;
            firstPending ??= res.pending;
          } else if (draft && (res.status >= 500 || (res.ok && (res.data?.deleted !== true || res.data.id !== item.id)))) {
            errors.push(`${draft.label}: Deletion unconfirmed. Check before retrying.`);
          } else if (res.ok) ok += 1;
          else errors.push(`${draft ? draft.label + ": " : resource === "orders" ? "Order #" + (item.linkValue ?? item.id) + ": " : ""}${res.error ?? "failed"}`);
        }
        if (errors.length > 0) setFeedback({ kind: "error", message: `${ok} done, ${pending} pending, ${errors.length} failed. ${errors.join(" · ")}` });
        else if (pending > 0 && firstPending) setFeedback({ kind: "pending", ...firstPending, reason: `${pending} sent for approval. ${firstPending.reason}` });
        else setFeedback({ kind: "ok", message: `${a.label}: ${ok} done.` });
        done = errors.length === 0;
      }
    } catch {
      // The request never got an answer (the network dropped): say so, and keep the selection so a retry does not mean picking the rows again.
      setFeedback({ kind: "error", message: `${a.label} did not get an answer. Check the list before you try again: some rows may have changed.` });
    } finally {
      setRetryCaptures(false);
      runningBulk.current = false;
      setBusy(false);
      setConfirmAction(null);
      setTagAction(null);
      setCollectionAction(null);
      if (done && !undoIds) {
        clearAllSelection();
      }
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
        if (res.status === 409) router.refresh();
        setViewError(resource === "orders" && res.status === 409 && data?.error === "The views changed in another tab. Try again."
          ? "The saved view changed. Reload your views before saving again."
          : data?.error ?? "Could not save the view.");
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
        if (res.status === 409) router.refresh();
        setViewError(data?.error ?? `Could not delete the view ${v.name}.`);
        return;
      }
      if (resource !== "orders") router.push(pathname);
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
  const unarchive = archivedIds.length ? bulkActions.find(a => a.action === "cm.order.bulk_status" && a.kind === "batch" && a.body?.action === "open") : undefined;
  const captureAction = bulkActions.find(a => a.action === "cm.orders.capture");
  const primaryBulkActions = bulkActions.filter((a) => !a.overflow);
  const overflowBulkActions = bulkActions.filter((a) => a.overflow);
  const retryCapture = captureAction && captures.uncertain.length > 0 ? (
    <Button type="button" size="sm" disabled={busy} onClick={() => {
      setRetryCaptures(true);
      setConfirmAction(captureAction);
    }}>Try again ({captures.uncertain.length})</Button>
  ) : null;
  const visibleRows = showSelectedOnly && selected.size > 0 ? shown.filter((r) => selected.has(r.id)) : shown;
  const deletableDrafts = rows.filter(row => selected.has(row.id) && row.canDelete === true);
  const activeSelectionCount = storeSelection ? storeSelection.items.length : selected.size;
  const addingProducts = collectionAction?.collectionMode === "add";
  const countLabel = `${activeSelectionCount} ${activeSelectionCount === 1 ? "product" : "products"}`;
  const catalog = resource === "products" || resource === "collections";
  const compactTools = resource === "collections" || resource === "content-redirects";
  const listCount = catalog || resource === "content-redirects";

  function selectionLinkHref(link: SelectionLink) {
    const values = storeSelection
      ? storeSelection.items.map((r) => (link.useLinkValue && r.linkValue ? r.linkValue : r.id))
      : rows
          .filter((r) => selected.has(r.id))
          .map((r) => (link.useLinkValue && r.linkValue ? r.linkValue : r.id));
    return `${link.href}?${link.param ?? "ids"}=${values.map(encodeURIComponent).join(",")}`;
  }

  const chips = filters.filter(f => params[f.key] && !(props.namedDateRange && (f.key === "from" || f.key === "to")));
  const onlyPeriod = props.namedDateRange && !chips.length && !params.q && !activeSortParam;
  const EmptyIconC = resource === "orders" && current ? Search : ICONS[empty.icon];
  const firstDay = resource === "orders" && !rows.length && !current && !params.cursor && !props.error;
  const singleOrder = activeSelectionCount === 1
    ? storeSelection?.items[0]?.linkValue ?? rows.find(row => selected.has(row.id))?.linkValue : null;
  const cancelOne = confirmAction?.action === "cm.order.cancel" && singleOrder;
  const erasing = confirmAction?.action === "cm.customers.redact";
  const invite = confirmAction?.action === "cm.customer.send_invite";
  const deletingDrafts = confirmAction?.action === "cm.draft_order.delete";
  const count = deletingDrafts ? deletableDrafts.length : activeSelectionCount;
  const plural = count === 1 ? "" : "s";
  const orderScope = params.financial_status === "pending" ? "unpaid " : params.status === "open" ? "open " : params.status === "closed" ? "archived " : "";
  const changingStatus = confirmAction?.action === "cm.product.bulk_status";
  const singleRow = !storeSelection && selected.size === 1 ? rows.find(row => selected.has(row.id)) : undefined;
  const singleGift = singleRow && confirmAction?.action === "cm.gift_card.disable";
  const singleDiscount = singleRow && confirmAction?.action === "cm.discount.delete";
  const singleRedirect = singleRow && confirmAction?.action === "cm.redirect.delete";
  const choices = [
    { label: props.allCount === undefined ? "All" : `All ${props.allCount}`, value: pathname },
    ...tabs.map(t => ({ label: t.label, value: `${pathname}?${t.query}` })),
    ...views.map(v => ({ label: v.name, value: `${pathname}?${v.query}` })),
  ];
  const selectedQuery = matched?.query ?? tabMatch?.query ?? (resource === "approvals"
    ? tabs.find(t => t.query === `status=${params.status}`)?.query ?? ""
    : serverSort ? currentWithoutSort : current);
  const positions = ["primary", "secondary", "value", "state"] as const;
  const phoneColumns = [
    [columns[0]?.key],
    resource === "disputes" ? ["due", "type"] : ["customer", "requester", "location", "difference", "type", "date"],
    resource === "transactions" ? ["net"] : resource === "subscriptions" ? ["next"] : resource === "disputes" ? ["amount"] : ["total", "spent", "balance", "inventory", "used", "commerce", "money"],
    resource === "transactions" ? ["order"] : resource === "subscriptions" ? ["status"] : ["next", "status", "fulfillment", "recoveryStatus", "subscription", "stripe"],
  ].map(keys => keys.find(key => visible.some(c => c.key === key)));
  const display = visible.some(c => c.label) ? visible : columns;
  const dataColumns = display.filter(column => column.label);
  const widths = listWidths[resource];
  const countRows = ["customers", "drafts", "returns", "abandoned_checkouts", "orders"].includes(resource);
  const completePage = countRows && !props.truncated && !prevHref && !nextHref && !params.cursor && !showSelectedOnly;
  const visibleSelected = visibleRows.filter(row => selected.has(row.id)).length;
  function selectRows(items: readonly IndexRow[], checked: boolean) {
    const ids = new Set(selected);
    for (const item of items) {
      if (checked) ids.add(item.id);
      else ids.delete(item.id);
    }
    setStoreSelection(null);
    setSelected(ids);
    if (!ids.size) setShowSelectedOnly(false);
  }
  const hasPhoneLayout = phoneColumns.slice(1).some(Boolean);

  const gate = "text-[13px]";
  const iconBtn = "inline-flex size-7 cursor-pointer items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg";
  const selectionOptions = (
    <span className="inline-flex">
      {props.selectAllConfig && (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Selection options"
              disabled={selectingStore}
              className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted hover:bg-hover hover:text-fg"
            >
              <ChevronDown className="size-3" aria-hidden />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem
              onSelect={() => {
                setStoreSelection(null);
                setSelected(new Set(rows.map((r) => r.id)));
              }}
            >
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
    <div className={`commerce-index ${resource === "customers" ? "[&_th]:font-medium!" : ""} ${widths ? "[&_td]:wrap-anywhere" : ""} min-w-0 max-w-full space-y-3 ${countRows ? "commerce-list" : ""} ${["products", "discounts"].includes(resource) ? "commerce-catalog-list" : ""} ${(listCount || resource === "gift-cards") && !selected.size ? "pointer-fine:[&_thead_[role=checkbox]]:opacity-0 [&_thead:hover_[role=checkbox]]:opacity-100 [&_thead:focus-within_[role=checkbox]]:opacity-100" : ""}`} data-order-tools={resource === "orders" && showOrderTools || undefined} data-testid={`index-${resource}`}>
      {/* Confirm dialog for destructive bulk actions */}
      {confirmAction && (
        <ConfirmDialog
          open={Boolean(confirmAction)}
          onOpenChange={(open) => { if (!open) { setConfirmAction(null); setRetryCaptures(false); } }}
          title={confirmAction.action === "cm.product.delete" ? `Delete ${countLabel}?` : singleDiscount ? "Delete 1 discount?" : erasing ? `Erase personal details for ${activeSelectionCount} customer${activeSelectionCount === 1 ? "" : "s"}?` : cancelOne ? `Cancel order ${singleOrder}?`
            : deletingDrafts ? `Delete ${count} draft${plural}?`
            : invite ? `Send ${count} account invite${plural}?`
            : confirmAction.action === "cm.return.approve" ? `Approve ${count} return${plural}?`
            : changingStatus ? `Change status for ${activeSelectionCount} ${activeSelectionCount === 1 ? "product" : "products"}`
            : singleGift ? "Deactivate gift card?" : singleRedirect ? "Delete redirect?" : confirmAction.label}
          description={singleRedirect ? "Visitors to the old address will no longer be forwarded to its destination. You cannot undo this." : singleDiscount ? "Discounts used by orders cannot be deleted. Deletion is permanent. Deactivate this discount to prevent new uses." : singleGift ? "The remaining balance stays on the card. It cannot be used for new purchases after deactivation. This cannot be undone." : erasing ? "You cannot undo this." : cancelOne ? `${singleRow?.itemCount === 1 ? "The item returns" : "The items return"} to stock. Refund any payment separately. Subscriptions stay active. You cannot undo the cancellation.`
            : resource === "returns" && count === 1 && singleRow?.label && confirmAction.confirm ? `${singleRow.label}. ${confirmAction.confirm}`
            : deletingDrafts ? `${count === 1 ? deletableDrafts[0]?.label : "Selected open drafts"} will be deleted. Orders that already exist are kept. This cannot be undone.`
            : invite && !storeSelection && count <= 3 ? `An account invite will be emailed to ${rows.filter(row => selected.has(row.id)).map(row => row.label).join(" and ")}.`
            : (confirmAction.confirm ?? "").replace("{n}", String(retryCaptures ? captures.uncertain.length : activeSelectionCount))}
          cancelLabel={cancelOne ? "Keep order" : "Cancel"}
          confirmLabel={singleDiscount ? "Delete discount" : erasing ? "Erase details" : cancelOne ? "Cancel order" : deletingDrafts && count === 1 ? "Delete draft" : invite ? "Send invites"
            : changingStatus ? "Change status" : singleGift ? "Deactivate" : singleRedirect ? "Delete redirect" : confirmAction.label}
          size={singleGift || singleDiscount || resource === "products" || singleRedirect ? "regular" : "compact"}
          danger={!singleGift && confirmAction.tone === "danger"}
          busy={busy}
          onConfirm={() => void executeBulk(erasing && eraseReason.trim()
            ? { ...confirmAction, body: { ...confirmAction.body, reason: eraseReason.trim() } }
            : confirmAction)}
        >
          {erasing && <label className="block pt-2 text-[13px] font-medium">Reason
            <Textarea rows={2} className="mt-1" value={eraseReason} placeholder="Bulk erasure from Customers list" onChange={e => setEraseReason(e.target.value)} disabled={busy} />
          </label>}
          {changingStatus && <div className="space-y-1 pt-3 text-sm">
            <p className="text-[13px]">Status</p>
            <SimpleSelect className="h-9! text-sm!" ariaLabel="Status" disabled={busy} value={confirmAction.label}
              options={bulkActions.filter(item => item.action === confirmAction.action).map(item => ({
                value: item.label, label: item.label === "Archive products" ? "Archived" : item.label.replace("Set as ", "").replace(/^./, c => c.toUpperCase()),
              }))}
              onValueChange={value => {
                const next = bulkActions.find(item => item.action === confirmAction.action && item.label === value);
                if (next) setConfirmAction(next);
              }} />
            {confirmAction.body?.status === "unlisted" && <p className="text-[13px] text-muted">Published products can still be bought there.</p>}
          </div>}
          {singleRow?.confirmationFacts && (singleGift || singleRedirect || singleDiscount) ? <dl className={singleRedirect ? "mt-3 space-y-2 text-sm" : singleGift ? "space-y-2 px-4 py-3 text-[13px]" : "space-y-2 px-4 py-3 text-sm"}>
            {Object.entries(singleRow.confirmationFacts).map(([label, value]) => <div className="flex justify-between gap-3" key={label}>
              <dt className="text-muted">{label}</dt><dd className="min-w-0 wrap-anywhere text-right">{value}</dd>
            </div>)}
          </dl> : resource === "products" ? (
            <dl className="mt-3 max-h-40 divide-y divide-line overflow-auto text-sm">
              {(storeSelection?.items ?? [...selected].map((id): StoreSelectedItem => ({ id, version: 1 }))).map(item =>
                <div key={item.id} className="flex justify-between gap-3 py-2"><dt className="text-muted">Product</dt>
                  <dd className="min-w-0 wrap-anywhere text-right">{rows.find(row => row.id === item.id)?.label || item.label || item.id}</dd></div>)}
            </dl>
          ) : (resource === "customers" && (!invite || storeSelection || count > 3) || resource === "gift-cards" || resource === "discounts" || resource === "collections" || resource === "content-redirects") && <ol className={erasing ? "max-h-48 overflow-auto px-4 py-2 text-xs text-muted wrap-anywhere" : "max-h-48 list-decimal overflow-auto px-7 py-2 text-sm wrap-anywhere"}>
            {(storeSelection?.items ?? [...selected].map((id): StoreSelectedItem => ({ id, version: 1 }))).map(item =>
              <li key={item.id}>{rows.find(row => row.id === item.id)?.label || item.label || item.id}</li>)}
          </ol>}
          {confirmAction.action === "cm.draft_order.delete" && (count > 1 || deletableDrafts.length < selected.size) && (
            <div className="max-h-48 overflow-auto px-4 py-2 text-sm">
              {count > 1 && deletableDrafts.map(row => <p key={row.id}>{row.label}</p>)}
              {deletableDrafts.length < selected.size && <p>Completed drafts will be kept.</p>}
            </div>
          )}
          {resource === "returns" && !(count === 1 && singleRow?.label && confirmAction.confirm) && <ul className="max-h-48 overflow-auto px-4 py-2 text-sm">
            {rows.filter(row => selected.has(row.id)).map(row => <li key={row.id}>{row.label}</li>)}
          </ul>}
        </ConfirmDialog>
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
                              <SharedCheckbox checked={checked} onCheckedChange={() => toggleSuggestedTag(tag)} />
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
          <DialogContent className="max-w-[30rem]">
            <DialogHeader>
              <DialogTitle>{addingProducts ? `Add ${countLabel} to a collection` : `Remove ${countLabel} from a collection`}</DialogTitle>
              <DialogDescription>
                {addingProducts ? "The selected products are added as soon as you apply the change." : "The selected products are removed from this collection as soon as you apply the change."}
              </DialogDescription>
            </DialogHeader>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const picked = (props.availableCollections ?? []).find((c) => c.id === collectionId);
                if (!picked) return;
                void executeBulk(collectionAction, undefined, picked);
              }}
            >
              <div className="space-y-1 pt-3 text-sm">
                <label className="text-[13px] font-medium" htmlFor="bulk-collection">Collection</label>
                <Combobox id="bulk-collection" ariaLabel="Collection" value={collectionId} onChange={setCollectionId}
                  options={(props.availableCollections ?? []).map(c => ({ value: c.id, label: c.title }))}
                  searchPlaceholder="Search manual collections" emptyText="No manual collections found." />
              </div>
              <DialogFooter>
                <Button type="button" variant="secondary" disabled={busy} onClick={() => setCollectionAction(null)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={busy || !collectionId} data-archway-action={collectionAction.action}>
                  {busy ? "Saving..." : addingProducts ? "Add products" : "Remove products"}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}

      {resource === "orders" && !firstDay && !props.error && (
        <TitleSlot>
          <button type="button" className="inline-flex size-8 items-center justify-center rounded-sm hover:bg-hover sm:hidden"
            aria-label="Search, filters and totals" aria-expanded={showOrderTools} onClick={() => setShowOrderTools(open => !open)}>
            <ListFilter className="size-4" aria-hidden />
          </button>
        </TitleSlot>
      )}
      {!firstDay && !props.error && <div className={`${resource === "orders" && !showOrderTools ? "hidden sm:flex" : "flex"} flex-wrap items-center gap-2`}>
        {choices.length > 1 && <nav aria-label="Saved views" className="flex flex-wrap items-center gap-1">
          {choices.map(({ label, value }, index) => {
            const active = value === (selectedQuery ? `${pathname}?${selectedQuery}` : pathname);
            const href = serverSort && index <= tabs.length
              ? tabHrefWithSort(pathname, value.split("?")[1] ?? "", activeSortParam) : value;
            return <Link key={index} href={href} prefetch={false} aria-current={active ? "page" : undefined}
              className="inline-flex min-h-7 items-center rounded-[var(--radius-sm)] px-2.5 text-[13px] text-muted hover:bg-hover aria-[current=page]:font-medium aria-[current=page]:bg-[var(--ds-selected)] aria-[current=page]:text-fg">{label}</Link>;
          })}
        </nav>}
        {matched && (
          <button type="button" aria-label={`Delete view ${matched.name}`} data-archway-action="admin.view.delete"
            onClick={() => setDeletingView(matched)} className={iconBtn}><X className="size-3.5" aria-hidden /></button>
        )}
        <span className="flex-1" />
        {props.controls}
        {props.searchable !== false && <form className={resource === "abandoned_checkouts" ? "relative w-full sm:w-72" : catalog ? "relative w-full sm:w-44" : "relative w-full sm:w-60"} role="search" onSubmit={(e) => {
          e.preventDefault();
          const q = String(new FormData(e.currentTarget).get("q") ?? "");
          go({ ...filterOnly(), q });
        }}>
          <Search className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 size-3.5 text-dim" aria-hidden />
          <input name="q" type="search" aria-label="Search" defaultValue={params.q ?? ""} placeholder={props.searchPlaceholder && props.searchPlaceholder !== "Search and filter" ? props.searchPlaceholder : `Search ${resource.replace(/[_-]/g, " ")}`}
            className={`w-full rounded-[var(--radius-sm)] border border-[var(--ds-edge)] bg-bg py-1 pl-7 pr-2 ${gate} ${["products", "discounts", "customers", "subscriptions"].includes(resource) ? "text-sm!" : ""} placeholder:text-dim hover:border-line-strong focus:border-line-strong focus:bg-bg`} />
        </form>}
        {filters.length > 0 && resource !== "content-redirects" && (
          <DropdownMenu>
            <SimpleTooltip label="Add filter">
              <DropdownMenuTrigger asChild>
                <button type="button" aria-label="Add filter" className={BUTTON_SECONDARY}>
                  <ListFilter className="size-4" aria-hidden /> Filter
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
              {onlyPeriod && !matched && <DropdownMenuItem onSelect={() => setSaving(true)}>Save as view</DropdownMenuItem>}
              {props.toolsInFilter && <DropdownMenuCheckboxItem checked={showTableTools} disabled={selected.size > 0}
                onCheckedChange={checked => setAdvancedTools(checked === true)}>
                {hasSelection ? "Selection, columns and sorting" : "Columns and sorting"}
              </DropdownMenuCheckboxItem>}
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
        {showTableTools && <DropdownMenu>
          <SimpleTooltip label={compactTools ? "List options" : "Choose columns"}>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label={compactTools ? "More" : "Choose columns"} className={compactTools ? BUTTON_SECONDARY : iconBtn}>
                {compactTools ? "More" : <Columns3 className="size-4" aria-hidden />}
              </button>
            </DropdownMenuTrigger>
          </SimpleTooltip>
          <DropdownMenuContent align="end" className="min-w-48" onCloseAutoFocus={event => {
            if (filterPicked.current) { filterPicked.current = false; event.preventDefault(); }
          }}>
            {resource === "content-redirects" && filters.map(filter => (
              <DropdownMenuItem key={filter.key} onSelect={() => {
                filterPicked.current = true;
                setAdding(filter.key);
                setDraft(params[filter.key] ?? "");
              }}>{filter.label}</DropdownMenuItem>
            ))}
            {compactTools && sortableCols.map(column => (
              <DropdownMenuItem key={column.key} onSelect={() => toggleSort(column.key)}>
                Sort by {column.label}{effectiveSort?.key === column.key ? (effectiveSort.dir === 1 ? " (ascending)" : " (descending)") : ""}
              </DropdownMenuItem>
            ))}
            {compactTools && <p className="px-2 py-1 text-xs text-muted">Columns</p>}
            {columns.map((c) => (
              <DropdownMenuCheckboxItem
                key={c.key}
                aria-label={c.label || "Actions"}
                checked={!hidden.has(c.key)}
                onCheckedChange={() => toggleColumn(c.key)}
                onSelect={(e) => e.preventDefault()}
              >
                {c.label || "Actions"}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>}
        {showTableTools && hasSelection && selectionOptions}
        {showTableTools && !compactTools && sortableCols.length > 0 && (
          <DropdownMenu>
            <SimpleTooltip label="Sort">
              <DropdownMenuTrigger asChild>
                <button type="button" aria-label={sortedColumn ? `Sort, ${sortedColumn.label} ${effectiveSort?.dir === 1 ? "ascending" : "descending"}` : "Sort"} className={iconBtn}>
                  {sortedColumn ? (effectiveSort?.dir === 1 ? "↑" : "↓") : <ArrowDownUp className="size-4" aria-hidden />}
                </button>
              </DropdownMenuTrigger>
            </SimpleTooltip>
            <DropdownMenuContent align="end">
              {sortableCols.map((c) => (
                <DropdownMenuItem key={c.key} onSelect={() => toggleSort(c.key)}>
                  {c.label}{effectiveSort?.key === c.key ? (effectiveSort.dir === 1 ? " (ascending)" : " (descending)") : ""}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>}
      {resource !== "orders" && props.summary}
      {viewError && !orderNotice && <p role="alert" className="border-b border-line px-3 py-1.5 text-xs text-danger">{viewError}
        {resource === "orders" && <Button type="button" size="sm" variant="secondary" className="ml-2" onClick={() => {
          setViewError(null);
          router.refresh();
        }}>Reload views</Button>}
      </p>}

      {!props.error && (chips.length > 0 || adding || saving || Boolean(activeSortParam) || (!onlyPeriod && current !== "" && !matched && !tabMatch)) && (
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
              Sort: {columns.find((c) => c.key === effectiveSort.key)?.label ?? effectiveSort.key} ({effectiveSort.dir === 1 ? "ascending" : "descending"}) <X className="size-3" aria-hidden />
            </button>
          )}
          {chips.filter((f) => f.key !== adding).map((f) => {
            const raw = params[f.key] ?? "";
            if (resource === "approvals" && f.key === "requester") {
              const options = (f.options ?? []).map(({ value, label }) => ({ value, label: `Requested by ${label}` }));
              if (!options.some(option => option.value === raw)) options.unshift({ value: raw, label: `Requested by ${raw}` });
              return (
                <SimpleSelect key={f.key} ariaLabel={f.label} value={raw} className="w-auto"
                  options={options} onValueChange={requester => go({ ...filterOnly(), requester })} />
              );
            }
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
                  <SharedInput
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
          {chips.length > 0 && <button type="button" onClick={() => go(params.q ? { q: params.q } : {})} className={resource === "approvals" ? BUTTON_SECONDARY : "text-xs text-muted underline cursor-pointer"}>{resource === "approvals" ? "Clear" : "Clear all"}</button>}
          {current !== "" && !matched && (!tabMatch || Boolean(activeSortParam)) && !saving && (
            <button type="button" data-archway-action="admin.view.save" onClick={() => setSaving(true)} className="ml-auto inline-flex items-center gap-1 rounded-[var(--radius-sm)] px-2 py-0.5 text-xs font-medium text-muted hover:bg-hover cursor-pointer">
              <Plus className="size-3.5" aria-hidden /> Save as view
            </button>
          )}
          {saving && (
            <span className={`${conflictingView ? "order-first w-full" : "ml-auto"} flex min-w-0 flex-wrap items-center gap-2`}>
              {resource === "orders" && <label htmlFor="order-view-name" className="text-xs font-medium">Saved view</label>}
              {conflictingView ? (
                <SimpleSelect id="order-view-name" ariaLabel="Saved view" className="w-auto max-w-60"
                  value={conflictingView.id}
                  options={[...views.map(view => ({ value: view.id, label: view.name })), { value: "", label: "New view" }]}
                  onValueChange={id => setViewName(views.find(view => view.id === id)?.name ?? "")} />
              ) : (
              <Input id={resource === "orders" ? "order-view-name" : undefined} aria-label={resource === "orders" ? undefined : "View name"} autoFocus value={viewName} onChange={(e) => setViewName(e.target.value)} maxLength={40}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void saveView();
                  else if (e.key === "Escape") {
                    e.preventDefault();
                    setSaving(false);
                    setViewError(null);
                  }
                }}
                className="h-7 w-40 text-xs" placeholder="View name" />
              )}
              <Button type="button" size="sm" data-archway-action="admin.view.save" variant={resource === "orders" ? "outline" : "default"} disabled={viewBusy || Boolean(conflictingView) || !viewName.trim()} onClick={() => void saveView()}>{viewBusy ? "Saving…" : resource === "orders" ? "Save view" : "Save"}</Button>
              {resource === "orders" && (conflictingView || views.some(view => view.name === viewName.trim())) && (
                <Button type="button" size="sm" variant="secondary" onClick={() => setDeletingView(conflictingView ?? views.find(view => view.name === viewName.trim()) ?? null)}>Delete view</Button>
              )}
              <Button type="button" size="sm" variant="secondary" onClick={() => { setSaving(false); setViewError(null); }}>Cancel</Button>
            </span>
          )}
        </div>
      )}

      {resource === "orders" && props.summary && (
        <div className="pb-1">{props.summary}</div>
      )}
      {props.error && (
        <EmptyState icon={<TriangleAlert aria-hidden />} role="alert" className={resource === "orders" ? "[&_p]:text-sm!" : ""} description={props.error} title={resource === "orders" ? "Orders did not load" : "We couldn’t load this list"} primaryLabel="Try again" onPrimary={() => router.refresh()} />
      )}
      {customerResults.length > 0 && <div ref={feedbackRef} tabIndex={-1} aria-label="Customer results" role="status" className="m-3 space-y-2 text-sm wrap-anywhere">
        {customerResults.map(({ label, result }, i) => <div key={i}>
          <strong>{label}</strong>
          {result.kind === "ok" ? <p>{result.message}</p> : <GovernedFeedback feedback={result} />}
        </div>)}
        <Button type="button" variant="secondary" onClick={() => setCustomerResults([])}>Dismiss results</Button>
      </div>}
      {resource === "orders" && captures.warning && captures.warning !== orderNotice && (
        <p role="alert" className="flex items-center gap-2 rounded-lg border border-line bg-surface-subtle p-3 text-sm">
          <TriangleAlert size={15} aria-hidden />{captures.warning}
        </p>
      )}
      {resource === "orders" && captures.notice}
      {retryCapture && (!selected.size || !rows.length) && <>{captures.startOver}{retryCapture}</>}
      {feedback && <div ref={feedbackRef} tabIndex={-1} className="m-3 outline-none">{feedback.kind === "ok"
        ? <Toast className={unarchive ? "fixed! bottom-5 left-1/2 z-50 -translate-x-1/2 [&_button]:bg-transparent" : ""} title={<span className="font-normal">{feedback.message}</span>} onDismiss={() => setFeedback(null)}
            {...(unarchive ? { actionLabel: "Undo", onAction: () => void executeBulk(unarchive, undefined, undefined, archivedIds) } : {})} />
        : <GovernedFeedback feedback={feedback} />}</div>}

      {props.error && rows.length === 0 ? null : rows.length === 0 ? (
        <div data-testid="index-empty" className={firstDay ? "[&_p]:text-sm!" : undefined}>
          <EmptyState icon={<EmptyIconC aria-hidden />} title={current !== "" ? (resource === "orders" ? "No orders match" : "No results match these filters.") : empty.text}
            {...(resource === "orders" && params.q ? { description: `Nothing matches “${params.q}” in ${orderScope}orders. Try another word or clear the search.` } : firstDay ? { description: "Your orders show here when a customer buys, or when you create one for them." } : {})}
          >
          {current === "" && empty.actionLabel && empty.actionHref && (
            <div className="flex flex-wrap justify-center gap-2">
            <Link href={empty.actionHref} prefetch={false} data-archway-action={empty.actionName ?? `${resource}.create`} className={`${BUTTON_PRIMARY} mt-2`}>{empty.actionLabel}</Link>
            {firstDay && empty.showImport && (
            <Link href="/settings/migrate-from-shopify" prefetch={false} className={`${BUTTON_SECONDARY} mt-2`}>Import from Shopify</Link>
            )}
            </div>
          )}
          {current !== "" && <Link href={pathname} prefetch={false} className={`${BUTTON_SECONDARY} mt-2`}>{resource === "orders" && params.q ? "Clear search" : "Clear filters"}</Link>}
          </EmptyState>
        </div>
      ) : (
        <>
        {selected.size > 0 && (
          <>
                    <div role="toolbar" aria-label="Bulk actions" className="flex flex-wrap items-center gap-1.5">
                      <span className="mr-1 text-[13px] font-medium" aria-live="polite">
                        {storeSelection
                          ? `All ${storeSelection.items.length} matching selected${storeSelection.capped ? ` (first ${props.selectAllConfig?.max ?? DEFAULT_STORE_SELECTION_MAX})` : ""}`
                          : `${selected.size} selected on this page`}
                      </span>
                      {resource === "orders" && <div className="flex flex-1 flex-wrap items-center gap-3 text-xs">
                        <button type="button" onClick={clearAllSelection}>Clear selection</button>
                        {props.selectAllConfig && !storeSelection && nextHref &&
                          <button type="button" className={`${BUTTON_SECONDARY} ml-auto`} disabled={selectingStore} onClick={() => void selectAllMatchingInStore()}>
                            {selectingStore ? "Loading matching orders…" : "Select matching orders"}
                          </button>}
                      </div>}
                      {captures.startOver}
                      {retryCapture}
                      {allSelectionLinks
                        .filter((link) => (link.min === undefined || activeSelectionCount >= link.min) && (link.max === undefined || activeSelectionCount <= link.max))
                        .map((link) =>
                          !busy ? (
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
                          disabled={busy}
                          data-archway-action={a.action}
                          onClick={() => requestBulk(a)}
                        >
                          {a.label}
                        </Button>
                      ))}
                      {overflowBulkActions.length > 0 && (
                        <DropdownMenu modal={false}>
                          <DropdownMenuTrigger asChild>
                            <Button type="button" size="sm" variant="secondary" disabled={busy} aria-label="More bulk actions">
                              {resource === "orders" ? "More" : <MoreHorizontal className="size-4" aria-hidden />}
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="start">
                            {overflowBulkActions.map((a) => (
                              <DropdownMenuItem
                                key={a.action + a.label}
                                disabled={a.action === "cm.draft_order.delete" && !deletableDrafts.length}
                                destructive={a.tone === "danger" && resource !== "orders"}
                                data-archway-action={a.action}
                                onSelect={() => requestBulk(a)}
                              >
                                {a.label}
                              </DropdownMenuItem>
                            ))}
                            {resource === "orders" && <DropdownMenuItem onSelect={() => setShowSelectedOnly(!showSelectedOnly)}>
                              {showSelectedOnly ? "Show all rows" : "Show all selected"}
                            </DropdownMenuItem>}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                      {resource !== "orders" && <button
                        type="button"
                        aria-pressed={showSelectedOnly}
                        onClick={() => setShowSelectedOnly((prev) => !prev)}
                        className="ml-auto text-xs text-muted underline cursor-pointer hover:text-fg"
                      >
                        {showSelectedOnly ? "Show all rows" : "Show all selected"}
                      </button>}
                      {resource !== "orders" && <button
                        type="button"
                        onClick={() => clearAllSelection()}
                        className="text-xs text-muted underline cursor-pointer hover:text-fg"
                      >
                        Clear selection
                      </button>}
                    </div>
            {allSelected && props.selectAllConfig && (nextHref || moreHref || storeSelection) && (
              <div className="text-center text-xs text-muted">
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
                            disabled={selectingStore}
                            onClick={() => void selectAllMatchingInStore()}
                            className="cursor-pointer font-medium text-fg underline"
                          >
                            {selectingStore ? "Loading matching items..." : "Select all matching in store"}
                          </button>
                        </span>
                      )}
              </div>
            )}
          </>
        )}
        {/* DataTable has no controlled sort. Server-sorted headers must announce
            the URL's direction even before hydration. Use the kit's table styles. */}
        {serverSort ? (
          <div className="min-w-0 max-w-full overflow-x-auto" data-plain-orders={resource === "orders" && !showOrderTools && !selected.size || undefined} data-slot="data-table" data-state="ready" data-wide="true">
            <table aria-label={resource.replace(/[_-]/g, " ")} className="aui-table">
              <colgroup>
                {hasSelection && <col className="aui-table__check" />}
                {display.map(column => <col key={column.key} style={{ width: widths?.[column.key] }} className={!column.label ? "aui-table__actions" : undefined} />)}
              </colgroup>
              <thead><tr>
                {hasSelection && <th scope="col"><Checkbox aria-label="Select all rows"
                  checked={visibleSelected === visibleRows.length ? true : visibleSelected ? "indeterminate" : false}
                  onCheckedChange={checked => selectRows(visibleRows, checked === true)} /></th>}
                {display.map(c => <th scope="col" key={c.key} data-align={c.align}
                  aria-sort={effectiveSort?.key === c.key ? effectiveSort.dir === 1 ? "ascending" : "descending" : undefined}>
                  {c.sortable ? <button type="button" className={resource === "collections" ? "font-normal text-dim" : "aui-table__sort"} onClick={() => toggleSort(c.key)}>{c.label}</button>
                    : c.label || <span className="sr-only">Actions</span>}
                </th>)}
              </tr></thead>
              <tbody>{visibleRows.map(row => (
                <tr key={row.id} data-row-id={row.id} data-selected={selected.has(row.id) || undefined}>
                  {hasSelection && <td data-phone="check"><Checkbox aria-label={`Select ${row.label ?? "row"}`}
                    checked={selected.has(row.id)} onCheckedChange={checked => selectRows([row], checked === true)} /></td>}
                  {display.map((c, i) => <td key={c.key} data-align={c.align}
                    data-phone={!c.label ? "actions" : positions[hasPhoneLayout ? phoneColumns.indexOf(c.key) : i]}>{c.key === "next" && captures.uncertain.some(item => item.id === row.id)
                      ? <span className="inline-flex items-center gap-1"><span aria-hidden className="size-1.5 rounded-full bg-[var(--ds-warning-dot)]" />Capture unconfirmed</span>
                      : row.cells[c.key]}</td>)}
                </tr>
              ))}</tbody>
            </table>
            {resource === "collections" && <p className="border-t border-line px-4 py-3 text-[13px] text-muted">
              {visibleRows.length} {prevHref || nextHref ? "collections on this page" : `of ${visibleRows.length} collections`}
            </p>}
            {completePage && <div className="aui-table__footer">
              <span role="status">{visibleRows.length} of {visibleRows.length} {resource.replaceAll("_", " ")}</span>
            </div>}
          </div>
        ) : <DataTable
          {...(resource === "approvals" ? { compactColumns: ["action", "requester", "money", "status"] } : {})}
          {...(resource === "subscriptions" ? { compactColumns: ["contract", "customer", "status"] } : {})}
          label={resource === "approvals" ? props.resultCount === 1 ? "request" : "requests" : resource === "content-redirects" ? "Redirects" : resource.replace(/[_-]/g, " ")}
          {...(props.resultCount !== undefined ? { total: props.resultCount } : {})}
          rows={visibleRows}
          {...((completePage || (listCount && !prevHref && !nextHref && !props.truncated && !showSelectedOnly)) ? { total: visibleRows.length } : {})}
          {...(props.tableTotal !== undefined && !showSelectedOnly ? { total: props.tableTotal } : {})}
          {...(moreHref && !showSelectedOnly ? { onShowMore: () => router.push(moreHref, { scroll: false }) } : {})}
          rowId={row => row.id}
          rowLabel={row => row.label ?? "row"}
          {...(hasSelection && showTableTools ? { selection: {
            ids: [...selected],
            onChange: (ids: readonly string[]) => {
              setStoreSelection(null);
              setSelected(new Set(ids));
              if (!ids.length) setShowSelectedOnly(false);
            },
          } } : {})}
          columns={dataColumns.map(c => {
            const phone = hasPhoneLayout ? positions[phoneColumns.indexOf(c.key)] : undefined;
            return {
              id: c.key, label: c.label, cell: (row: IndexRow) => row.cells[c.key],
              ...(widths?.[c.key] ? { width: widths[c.key] } : {}),
              ...(phone ? { phone } : {}),
              ...(c.align ? { align: c.align } : {}),
              ...(c.sortable && showTableTools && !catalog ? { sort: () => 0 } : {}),
              ...(resource === "content-menus" && c.key === "title" ? { width: "26%" } : {}),
              ...(resource === "content-redirects" && c.key === "created" ? { width: "7rem" } : {}),
              ...(resource === "discounts" && c.key === "title" ? { width: "55%" } : {}),
              ...(resource === "checkout-links" && c.key === "title" ? { width: "26%" } : {}),
              ...(resource === "checkout-links" && c.key === "uses" ? { width: "6rem" } : {}),
              ...(resource === "products" && c.key === "title" ? { width: "42%" } : {}),
            };
          })}
          {...(display.some(c => !c.label) ? {
            rowActions: (row: IndexRow) => display.filter(c => !c.label).map(c => <span key={c.key}>{row.cells[c.key]}</span>),
          } : {})}
          onSort={({ id }) => toggleSort(id)}
        />}
        {(prevHref || nextHref) && (
          <nav aria-label="Pagination" className="flex items-center justify-center gap-1 border-t border-line py-1.5">
            {prevHref ? <Link href={prevHref} prefetch={false} aria-label="Previous page" className={iconBtn}><ChevronLeft className="size-4" aria-hidden /></Link> : <span aria-disabled="true" aria-label="Previous page" className={`${iconBtn} opacity-30`}><ChevronLeft className="size-4" aria-hidden /></span>}
            {nextHref ? <Link href={nextHref} prefetch={false} aria-label="Next page" className={iconBtn}><ChevronRight className="size-4" aria-hidden /></Link> : <span aria-disabled="true" aria-label="Next page" className={`${iconBtn} opacity-30`}><ChevronRight className="size-4" aria-hidden /></span>}
          </nav>
        )}
        </>
      )}
    </div>
  );
}
