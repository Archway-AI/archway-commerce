"use client";

import Link from "next/link";
import { useMemo, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../../components/page.tsx";
import { EmptyState, StatCard, StatusBadge } from "../../../../../components/ui.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../../../../components/ui/dialog.tsx";
import { NativeSelect } from "../../../../../components/ui/native-select.tsx";
import { formatDateTime, formatInt } from "../../../../../lib/format.ts";
import {
  KIND_LABELS,
  PROVIDER_LABELS,
  RESOLUTION_STATUS_META,
  SETTLEMENT_STAGE_META,
  STATE_META,
  allowedResolutionsFor,
  applyPendingResolutionToItem,
  buildResolutionPayload,
  decrementReconciliationCounts,
  defaultResolutionFor,
  fetchReconciliationPage,
  fetchReconciliationQueue,
  filterReconciliationItems,
  formatReconciliationAmount,
  isResolutionFullyResolved,
  isResolutionStillPending,
  isUnsettledConfirmedItem,
  kindLabel,
  mergeReconciliationPages,
  normalizeReconciliationCounts,
  normalizeReconciliationItem,
  providerLabel,
  recomputeReconciliationCounts,
  reconcileRefreshedQueue,
  resolutionOptionsFor,
  resolveReconciliationOperation,
  settlementStageOf,
  transitionReconciliationCounts,
  workerHealthTone,
  type ReconciliationCounts,
  type ReconciliationFilters,
  type ReconciliationItem,
  type ReconciliationKind,
  type ReconciliationProvider,
  type ReconciliationResolution,
  type ReconciliationState,
  type ReconciliationWorkerHealth,
  type ResolveReconciliationResponse,
} from "./reconciliation.ts";

const INPUT = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg";

export function ReconciliationQueue({
  initialItems,
  initialCounts,
  initialWorkerHealth = null,
  initialNextCursor = null,
  timeZone,
}: {
  initialItems: ReconciliationItem[];
  initialCounts: ReconciliationCounts;
  initialWorkerHealth?: ReconciliationWorkerHealth | null;
  initialNextCursor?: string | null;
  timeZone?: string;
}) {
  const router = useRouter();
  const normalizedInitialItems = useMemo(() => initialItems.map(normalizeReconciliationItem), [initialItems]);
  const [items, setItems] = useState<ReconciliationItem[]>(normalizedInitialItems);
  const itemsRef = useRef<ReconciliationItem[]>(normalizedInitialItems);
  const queueEpochRef = useRef(0);
  const [counts, setCounts] = useState<ReconciliationCounts>(() =>
    normalizeReconciliationCounts(normalizedInitialItems, initialCounts),
  );
  const [workerHealth, setWorkerHealth] = useState<ReconciliationWorkerHealth | null>(initialWorkerHealth);
  const [nextCursor, setNextCursor] = useState<string | null>(initialNextCursor);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [filters, setFilters] = useState<ReconciliationFilters>({
    provider: "all",
    state: "all",
    kind: "all",
    query: "",
  });

  const [activeItem, setActiveItem] = useState<ReconciliationItem | null>(null);
  const [resolution, setResolution] = useState<ReconciliationResolution>("confirm");
  const [providerReferenceId, setProviderReferenceId] = useState("");
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [receipts, setReceipts] = useState<ResolveReconciliationResponse[]>([]);

  const filteredItems = useMemo(
    () => filterReconciliationItems(items, filters),
    [items, filters],
  );

  const activeResolutionOptions = useMemo(
    () => (activeItem ? resolutionOptionsFor(activeItem) : []),
    [activeItem],
  );

  const effectiveResolution = useMemo<ReconciliationResolution>(() => {
    if (!activeItem) return resolution;
    const allowed = allowedResolutionsFor(activeItem);
    return allowed.includes(resolution) ? resolution : defaultResolutionFor(activeItem);
  }, [activeItem, resolution]);

  const previewDraft = useMemo(() => {
    if (!activeItem) return null;
    return buildResolutionPayload(activeItem, { resolution: effectiveResolution, providerReferenceId, reason });
  }, [activeItem, effectiveResolution, providerReferenceId, reason]);

  const awaitingOrderCount = useMemo(() => {
    if (typeof counts.unsettledConfirmed === "number") return counts.unsettledConfirmed;
    return items.filter(isUnsettledConfirmedItem).length;
  }, [counts.unsettledConfirmed, items]);

  const showAwaitingOrderStat =
    typeof counts.unsettledConfirmed === "number" ||
    items.some(isUnsettledConfirmedItem);

  const settledReceipts = useMemo(
    () => receipts.filter((receipt) => isResolutionFullyResolved(receipt)),
    [receipts],
  );
  const pendingReceipts = useMemo(
    () => receipts.filter((receipt) => isResolutionStillPending(receipt)),
    [receipts],
  );

  function openResolveDialog(item: ReconciliationItem) {
    const initialRes = defaultResolutionFor(item);
    setActiveItem(item);
    setResolution(initialRes);
    setProviderReferenceId(
      initialRes === "bind_candidate" && item.candidates.length === 1
        ? (item.candidates[0]?.id ?? "")
        : item.providerOperationId ?? "",
    );
    setReason("");
    setDialogError(null);
  }

  function closeResolveDialog() {
    if (submitting) return;
    setActiveItem(null);
    setDialogError(null);
  }

  async function handleLoadMore() {
    if (!nextCursor || loadingMore || refreshing || submitting) return;
    const epoch = queueEpochRef.current;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const result = await fetchReconciliationPage({ cursor: nextCursor });
      if (epoch !== queueEpochRef.current) return;
      if (!result.ok) {
        setLoadMoreError(result.error);
        return;
      }
      const merged = mergeReconciliationPages(itemsRef.current, result.data.items);
      itemsRef.current = merged;
      setItems(merged);
      setCounts(normalizeReconciliationCounts(merged, result.data.counts));
      setNextCursor(result.data.nextCursor ?? null);
      if (result.data.workerHealth !== undefined) {
        setWorkerHealth(result.data.workerHealth);
      }
    } finally {
      setLoadingMore(false);
    }
  }

  function applyQueueSnapshot(next: {
    items: ReconciliationItem[];
    counts: ReconciliationCounts;
    nextCursor?: string | null;
    workerHealth?: ReconciliationWorkerHealth | null;
  }) {
    itemsRef.current = next.items;
    setItems(next.items);
    setCounts(next.counts);
    setNextCursor(next.nextCursor ?? null);
    if (next.workerHealth !== undefined) {
      setWorkerHealth(next.workerHealth);
    }
  }

  async function handleRefreshQueue() {
    if (refreshing || submitting) return;
    const epoch = ++queueEpochRef.current;
    setRefreshing(true);
    setRefreshError(null);
    try {
      const refreshed = await fetchReconciliationQueue();
      if (epoch !== queueEpochRef.current) return;
      if (!refreshed.ok) {
        setRefreshError(refreshed.error);
        return;
      }
      applyQueueSnapshot(reconcileRefreshedQueue(refreshed.data, null, pendingReceipts));
      router.refresh();
    } finally {
      setRefreshing(false);
    }
  }

  async function refreshQueueFromServer(pendingOp: {
    operationId: string;
    resolution: ResolveReconciliationResponse;
    fallbackItem: ReconciliationItem;
  }) {
    const epoch = ++queueEpochRef.current;
    const refreshed = await fetchReconciliationQueue();
    if (epoch !== queueEpochRef.current || !refreshed.ok) return;
    applyQueueSnapshot(reconcileRefreshedQueue(refreshed.data, pendingOp, pendingReceipts));
  }

  async function handleSubmitResolution(e: FormEvent) {
    e.preventDefault();
    if (!activeItem || submitting) return;
    const built = buildResolutionPayload(activeItem, { resolution: effectiveResolution, providerReferenceId, reason });
    if (!built.ok) {
      setDialogError(built.error);
      return;
    }

    setSubmitting(true);
    setDialogError(null);
    try {
      const result = await resolveReconciliationOperation(
        activeItem.operationId,
        built.body,
        built.idempotencyKey,
        activeItem.kind,
      );

      if (result.kind === "pending") {
        setDialogError("Needs approval from an owner. Nothing has changed yet.");
        return;
      }
      if (result.kind !== "ok") {
        setDialogError(result.message);
        return;
      }

      queueEpochRef.current += 1;
      if (isResolutionFullyResolved(result.data, activeItem.kind)) {
        const nextItems = itemsRef.current.filter((it) => it.operationId !== activeItem.operationId);
        itemsRef.current = nextItems;
        setItems(nextItems);
        setCounts((prev) =>
          nextCursor
            ? decrementReconciliationCounts(prev, activeItem)
            : recomputeReconciliationCounts(nextItems),
        );
        setReceipts((prev) => [result.data, ...prev.filter((r) => r.operationId !== result.data.operationId)]);
        setActiveItem(null);
        router.refresh();
      } else {
        const updatedItem = applyPendingResolutionToItem(activeItem, result.data);
        const nextItems = itemsRef.current.map((it) => (it.operationId === activeItem.operationId ? updatedItem : it));
        itemsRef.current = nextItems;
        setItems(nextItems);
        setCounts((prev) =>
          nextCursor
            ? transitionReconciliationCounts(prev, activeItem, updatedItem)
            : recomputeReconciliationCounts(nextItems),
        );
        setReceipts((prev) => [result.data, ...prev.filter((r) => r.operationId !== result.data.operationId)]);
        setActiveItem(null);
        await refreshQueueFromServer({
          operationId: activeItem.operationId,
          resolution: result.data,
          fallbackItem: updatedItem,
        });
        router.refresh();
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-5">
      <div
        className={`grid gap-3 sm:grid-cols-2 ${showAwaitingOrderStat ? "lg:grid-cols-5" : "lg:grid-cols-4"}`}
        data-testid="reconciliation-counts"
      >
        <StatCard label="Total open" value={formatInt(counts.total)} />
        <StatCard label="Needs manual resolution" value={formatInt(counts.needsManualResolution)} />
        <StatCard label="Reconciling" value={formatInt(counts.reconciling)} />
        <StatCard label="Outcome unknown" value={formatInt(counts.unknown)} />
        {showAwaitingOrderStat && (
          <StatCard
            label="Provider confirmed · awaiting order"
            value={formatInt(awaitingOrderCount)}
            hint="Paid at provider, local order pending"
          />
        )}
      </div>

      {workerHealth && (
        <section
          aria-label="Reconciliation worker health"
          data-testid="reconciliation-worker-health"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-lg)] border border-line bg-surface px-4 py-3 text-xs"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-fg">Reconciliation worker</span>
            {workerHealth.status && (
              <StatusBadge label={workerHealth.status} tone={workerHealthTone(workerHealth.status)} />
            )}
          </div>
          <dl className="flex flex-wrap items-center gap-x-5 gap-y-1 text-muted">
            <div className="flex items-center gap-1.5">
              <dt>Backlog:</dt>
              <dd data-testid="reconciliation-worker-backlog" className="font-semibold tabular-nums text-fg">
                {typeof workerHealth.backlogCount === "number" ? formatInt(workerHealth.backlogCount) : "-"}
              </dd>
            </div>
            <div className="flex items-center gap-1.5">
              <dt>Oldest unresolved:</dt>
              <dd data-testid="reconciliation-worker-oldest" className="font-medium text-fg">
                {workerHealth.oldestUnresolvedAt
                  ? formatDateTime(workerHealth.oldestUnresolvedAt, timeZone)
                  : workerHealth.oldestUnresolvedAt === null
                    ? "None"
                    : "-"}
              </dd>
            </div>
            {workerHealth.lastSuccessAt !== undefined && (
              <div className="flex items-center gap-1.5">
                <dt>Last sweep:</dt>
                <dd data-testid="reconciliation-worker-last-sweep" className="font-medium text-fg">
                  {workerHealth.lastSuccessAt ? formatDateTime(workerHealth.lastSuccessAt, timeZone) : "-"}
                </dd>
              </div>
            )}
          </dl>
        </section>
      )}

      {pendingReceipts.length > 0 && (
        <section
          role="status"
          aria-label="Pending settlement resolutions"
          data-testid="reconciliation-pending-receipts"
          className="banner banner-warn space-y-2"
        >
          <p className="text-xs font-semibold text-fg">Resolution recorded — operation still open</p>
          <ul className="space-y-1.5 text-xs text-fg">
            {pendingReceipts.map((r, idx) => {
              const statusMeta = RESOLUTION_STATUS_META[r.resolutionStatus];
              return (
                <li key={`${r.operationId}-${r.resolvedAt ?? idx}`} className="space-y-1">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <code className="font-mono">{r.operationId}</code>
                    {r.provider && <span>{providerLabel(r.provider)}</span>}
                    <StatusBadge label={statusMeta.label} tone={statusMeta.tone} />
                    <span>Action: {r.resolution}</span>
                    <span>State: {r.state}</span>
                    {r.providerStatus && (
                      <span data-testid={`reconciliation-receipt-provider-status-${r.operationId}`}>
                        Provider status: <code className="font-mono">{r.providerStatus}</code>
                      </span>
                    )}
                    {r.nextDueAt && (
                      <span data-testid={`reconciliation-receipt-next-due-${r.operationId}`}>
                        Next check: {formatDateTime(r.nextDueAt, timeZone)}
                      </span>
                    )}
                    {r.providerReferenceId && (
                      <span>Ref: <code className="font-mono">{r.providerReferenceId}</code></span>
                    )}
                    {(r.resolvedBy || r.resolvedAt) && (
                      <span className="text-muted">
                        {r.resolvedBy ? `by ${r.resolvedBy}` : ""}
                        {r.resolvedBy && r.resolvedAt ? " · " : ""}
                        {r.resolvedAt ? formatDateTime(r.resolvedAt, timeZone) : ""}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-muted">{statusMeta.message}</p>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {settledReceipts.length > 0 && (
        <section
          aria-label="Recorded resolutions"
          data-testid="reconciliation-resolved-receipts"
          className="banner banner-ok space-y-2"
        >
          <p className="text-xs font-semibold text-fg">Resolved</p>
          <ul className="space-y-1.5 text-xs text-fg">
            {settledReceipts.map((r, idx) => (
              <li key={`${r.operationId}-${r.resolvedAt ?? idx}`} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <code className="font-mono">{r.operationId}</code>
                {r.provider && <span>{providerLabel(r.provider)}</span>}
                <StatusBadge label="Resolved" tone="success" />
                <span>Action: {r.resolution}</span>
                <span>State: {r.state}</span>
                {r.providerStatus && (
                  <span>Provider status: <code className="font-mono">{r.providerStatus}</code></span>
                )}
                {r.providerReferenceId && (
                  <span>Ref: <code className="font-mono">{r.providerReferenceId}</code></span>
                )}
                {(r.resolvedBy || r.resolvedAt) && (
                  <span className="text-muted">
                    {r.resolvedBy ? `by ${r.resolvedBy}` : ""}
                    {r.resolvedBy && r.resolvedAt ? " · " : ""}
                    {r.resolvedAt ? formatDateTime(r.resolvedAt, timeZone) : ""}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section aria-label="Filter reconciliation queue" className="rounded-[var(--radius-lg)] border border-line bg-surface p-3.5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          {refreshError ? (
            <span role="alert" data-testid="reconciliation-refresh-error" className="text-xs text-danger">
              {refreshError}
            </span>
          ) : (
            <span className="text-xs text-muted">Filter or refresh unresolved payment operations</span>
          )}
          <button
            type="button"
            data-testid="reconciliation-refresh"
            disabled={refreshing || submitting}
            onClick={() => void handleRefreshQueue()}
            className={BUTTON_SECONDARY}
          >
            {refreshing ? "Refreshing…" : "Refresh queue"}
          </button>
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label htmlFor="recon-provider" className="mb-1 block text-xs font-medium text-muted">Provider</label>
            <NativeSelect
              id="recon-provider"
              value={filters.provider}
              onChange={(e) => setFilters((prev) => ({ ...prev, provider: e.target.value as "all" | ReconciliationProvider }))}
              className={INPUT}
            >
              <option value="all">All providers</option>
              {(Object.entries(PROVIDER_LABELS) as [ReconciliationProvider, string][]).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </NativeSelect>
          </div>
          <div>
            <label htmlFor="recon-state" className="mb-1 block text-xs font-medium text-muted">State</label>
            <NativeSelect
              id="recon-state"
              value={filters.state}
              onChange={(e) => setFilters((prev) => ({ ...prev, state: e.target.value as "all" | ReconciliationState }))}
              className={INPUT}
            >
              <option value="all">All states</option>
              <option value="needs_manual_resolution">Needs manual resolution</option>
              <option value="unsettled_confirmed">Provider confirmed · awaiting order</option>
              <option value="unknown">Outcome unknown</option>
              <option value="reconciling">Reconciling</option>
              <option value="settled">Locally settled</option>
            </NativeSelect>
          </div>
          <div>
            <label htmlFor="recon-kind" className="mb-1 block text-xs font-medium text-muted">Operation type</label>
            <NativeSelect
              id="recon-kind"
              value={filters.kind}
              onChange={(e) => setFilters((prev) => ({ ...prev, kind: e.target.value as "all" | ReconciliationKind }))}
              className={INPUT}
            >
              <option value="all">All types</option>
              {(Object.entries(KIND_LABELS) as [ReconciliationKind, string][]).map(([value, label]) => (
                <option key={value} value={value}>{label}</option>
              ))}
            </NativeSelect>
          </div>
          <div>
            <label htmlFor="recon-query" className="mb-1 block text-xs font-medium text-muted">Search</label>
            <input
              id="recon-query"
              type="search"
              placeholder="Order #, operation ID, reason…"
              value={filters.query}
              onChange={(e) => setFilters((prev) => ({ ...prev, query: e.target.value }))}
              className={INPUT}
            />
          </div>
        </div>
      </section>

      {filteredItems.length === 0 ? (
        <EmptyState
          title={items.length === 0 ? "No unresolved payment operations" : "No operations match these filters"}
          description={
            items.length === 0
              ? "PayPal, Braintree, and Stripe payments that need reconciliation or manual resolution appear here."
              : "Clear or widen your provider, state, or search filters to view other items."
          }
        />
      ) : (
        <section className="overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
          <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-line bg-surface-strong text-xs font-medium text-muted">
                  <th className="px-4 py-2.5">Operation</th>
                  <th className="px-4 py-2.5">Order / Settlement</th>
                  <th className="px-4 py-2.5 text-right">Amount</th>
                  <th className="px-4 py-2.5">State</th>
                  <th className="min-w-56 px-4 py-2.5">Reason &amp; candidates</th>
                  <th className="px-4 py-2.5">Updated</th>
                  <th className="px-4 py-2.5 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {filteredItems.map((item) => {
                  const stateInfo = STATE_META[item.state] ?? { label: item.state, tone: "neutral" as const };
                  const stage = settlementStageOf(item);
                  const stageInfo = SETTLEMENT_STAGE_META[stage];
                  const resolutionMeta = item.resolutionStatus ? RESOLUTION_STATUS_META[item.resolutionStatus] : null;
                  const showExtraConfirmedBadge =
                    stage === "provider_confirmed_awaiting_order" && item.state !== "unsettled_confirmed";
                  return (
                    <tr key={item.operationId} data-testid={`reconciliation-row-${item.operationId}`} className="align-top hover:bg-hover">
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-fg">{providerLabel(item.provider)}</span>
                          <StatusBadge label={kindLabel(item.kind)} tone="neutral" />
                        </div>
                        <p className="mt-1 font-mono text-xs text-muted">{item.operationId}</p>
                        {item.providerOperationId && (
                          <p className="font-mono text-xs text-dim">Provider: {item.providerOperationId}</p>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-xs">
                        {item.orderId ? (
                          <div className="space-y-1">
                            <Link href={`/orders/${item.orderId}`} className="block font-medium text-fg underline underline-offset-4">
                              {item.orderNumber !== null ? `Order #${item.orderNumber}` : item.orderId}
                            </Link>
                            {stage === "locally_settled" ? (
                              <StatusBadge label="Locally settled order" tone="success" />
                            ) : resolutionMeta && item.resolutionStatus !== "resolved" ? (
                              <StatusBadge label={resolutionMeta.label} tone={resolutionMeta.tone} />
                            ) : (
                              <StatusBadge label={stageInfo.shortLabel} tone={stageInfo.tone} />
                            )}
                          </div>
                        ) : stage === "provider_confirmed_awaiting_order" ? (
                          <span className="font-medium text-warning">Awaiting local order</span>
                        ) : (
                          <span className="text-muted">No order</span>
                        )}
                        {item.checkoutId && (
                          <p className="mt-1 font-mono text-xs text-muted">{item.checkoutId}</p>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-right font-medium tabular-nums text-fg">
                        {formatReconciliationAmount(item.amountMinor, item.currency)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3" data-testid={`reconciliation-stage-${item.operationId}`}>
                        <div className="flex flex-col items-start gap-1">
                          <StatusBadge label={stateInfo.label} tone={stateInfo.tone} />
                          {resolutionMeta && item.resolutionStatus !== "resolved" && (
                            <StatusBadge label={resolutionMeta.label} tone={resolutionMeta.tone} />
                          )}
                          {showExtraConfirmedBadge && !resolutionMeta && (
                            <StatusBadge label={stageInfo.label} tone={stageInfo.tone} />
                          )}
                          <span className="text-xs text-muted">{stageInfo.shortLabel}</span>
                          {item.providerStatus && (
                            <span className="text-xs text-muted">
                              Provider: <code className="font-mono text-fg">{item.providerStatus}</code>
                            </span>
                          )}
                          {item.nextDueAt && (
                            <span className="text-xs text-muted">
                              Next check: {formatDateTime(item.nextDueAt, timeZone)}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-xs">
                        <p className="text-fg">{item.reason}</p>
                        {item.candidates.length > 0 && (
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                            <StatusBadge
                              label={`${item.candidates.length} ${item.candidates.length === 1 ? "candidate" : "candidates"}`}
                              tone="info"
                            />
                            <span className="font-mono text-muted">
                              {item.candidates.map((c) => c.id).join(", ")}
                            </span>
                          </div>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-xs text-muted">
                        {formatDateTime(item.updatedAt, timeZone)}
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-right">
                        <button
                          type="button"
                          data-testid={`resolve-open-${item.operationId}`}
                          className={BUTTON_SECONDARY}
                          onClick={() => openResolveDialog(item)}
                        >
                          Resolve
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {nextCursor && (
        <div
          data-testid="reconciliation-pagination"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-lg)] border border-line bg-surface px-4 py-3 text-xs"
        >
          <span className="text-muted tabular-nums">
            {filteredItems.length === items.length
              ? `Showing ${formatInt(items.length)} of ${formatInt(Math.max(counts.total, items.length))} operations`
              : `Showing ${formatInt(filteredItems.length)} matching (${formatInt(items.length)} loaded of ${formatInt(Math.max(counts.total, items.length))} operations)`}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {loadMoreError && (
              <span role="alert" data-testid="reconciliation-load-more-error" className="text-danger">
                {loadMoreError}
              </span>
            )}
            <button
              type="button"
              data-testid="reconciliation-load-more"
              disabled={loadingMore || refreshing || submitting}
              onClick={() => void handleLoadMore()}
              className={BUTTON_SECONDARY}
            >
              {loadingMore ? "Loading…" : "Load more"}
            </button>
          </div>
        </div>
      )}

      <Dialog open={activeItem !== null} onOpenChange={(open) => { if (!open) closeResolveDialog(); }}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>Resolve payment operation</DialogTitle>
            <DialogDescription>
              {activeItem
                ? `${providerLabel(activeItem.provider)} ${kindLabel(activeItem.kind).toLowerCase()} · ${formatReconciliationAmount(activeItem.amountMinor, activeItem.currency)}`
                : "Record an audited resolution."}
            </DialogDescription>
          </DialogHeader>
          {activeItem && (
            <form onSubmit={handleSubmitResolution} className="space-y-4">
              <div className="space-y-4 px-4 pt-3">
                <div className="space-y-1 rounded-[var(--radius-md)] border border-line bg-bg p-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <code className="font-mono text-fg">{activeItem.operationId}</code>
                    <StatusBadge
                      label={(STATE_META[activeItem.state] ?? { label: activeItem.state, tone: "neutral" as const }).label}
                      tone={(STATE_META[activeItem.state] ?? { label: activeItem.state, tone: "neutral" as const }).tone}
                    />
                  </div>
                  <p className="text-fg">{activeItem.reason}</p>
                  <p className="text-muted">{SETTLEMENT_STAGE_META[settlementStageOf(activeItem)].description}</p>
                  {activeItem.providerOperationId && (
                    <p className="text-muted">Provider reference: <code className="font-mono text-fg">{activeItem.providerOperationId}</code></p>
                  )}
                </div>

                {dialogError && (
                  <div role="alert" data-testid="reconciliation-dialog-error" className="banner banner-err text-xs">
                    {dialogError}
                  </div>
                )}

                <fieldset className="space-y-2">
                  <legend className="text-xs font-medium text-fg">Resolution action</legend>
                  {activeResolutionOptions.length === 0 ? (
                    <p className="text-xs text-muted">
                      No manual resolution actions are supported for this operation.
                    </p>
                  ) : (
                    activeResolutionOptions.map((opt) => (
                      <label key={opt.value} className="flex cursor-pointer items-start gap-2.5 rounded-[var(--radius-sm)] border border-line p-2.5 hover:bg-hover">
                        <input
                          type="radio"
                          name="resolution"
                          value={opt.value}
                          checked={effectiveResolution === opt.value}
                          onChange={() => {
                            setResolution(opt.value);
                            setDialogError(null);
                            if (opt.value === "bind_candidate" && activeItem.candidates.length === 1) {
                              setProviderReferenceId(activeItem.candidates[0]?.id ?? "");
                            }
                          }}
                          className="mt-0.5 size-4"
                        />
                        <span>
                          <span className="block text-xs font-medium text-fg">{opt.label}</span>
                          <span className="block text-xs text-muted">{opt.description}</span>
                        </span>
                      </label>
                    ))
                  )}
                </fieldset>

                {effectiveResolution === "bind_candidate" && activeItem.candidates.length > 0 && (
                  <fieldset className="space-y-2" data-testid="reconciliation-candidates">
                    <legend className="text-xs font-medium text-fg">Select matching provider candidate</legend>
                    {activeItem.candidates.map((candidate) => (
                      <label
                        key={candidate.id}
                        className="flex cursor-pointer items-start gap-2.5 rounded-[var(--radius-sm)] border border-line bg-bg p-2.5 text-xs hover:bg-hover"
                      >
                        <input
                          type="radio"
                          name="candidate"
                          value={candidate.id}
                          checked={providerReferenceId === candidate.id}
                          onChange={() => {
                            setProviderReferenceId(candidate.id);
                            setDialogError(null);
                          }}
                          className="mt-0.5 size-4"
                        />
                        <span className="min-w-0 flex-1 space-y-0.5">
                          <span className="flex flex-wrap items-center justify-between gap-2">
                            <code className="font-mono font-medium text-fg">{candidate.id}</code>
                            <span className="font-medium tabular-nums text-fg">
                              {formatReconciliationAmount(candidate.amountMinor, candidate.currency)}
                            </span>
                          </span>
                          <span className="flex flex-wrap items-center gap-2 text-muted">
                            <span>Status: {candidate.status}</span>
                            {candidate.createdAt && (
                              <>
                                <span>·</span>
                                <span>{formatDateTime(candidate.createdAt, timeZone)}</span>
                              </>
                            )}
                            {candidate.correlationTag && (
                              <>
                                <span>·</span>
                                <span className="font-mono">{candidate.correlationTag}</span>
                              </>
                            )}
                          </span>
                        </span>
                      </label>
                    ))}
                  </fieldset>
                )}

                {(effectiveResolution !== "bind_candidate" || activeItem.candidates.length === 0) && (
                  <div>
                    <label htmlFor="recon-provider-ref" className="mb-1 block text-xs font-medium text-fg">
                      {effectiveResolution === "bind_candidate" ? "Provider reference ID (required)" : "Provider reference ID (optional)"}
                    </label>
                    <input
                      id="recon-provider-ref"
                      type="text"
                      value={providerReferenceId}
                      onChange={(e) => {
                        setProviderReferenceId(e.target.value);
                        setDialogError(null);
                      }}
                      placeholder={
                        effectiveResolution === "bind_candidate"
                          ? "e.g. bt_ref_1234 or PAYPAL-REF-987"
                          : "e.g. bt_tx_1234 or PAYPAL-CAP-987"
                      }
                      className={`${INPUT} font-mono text-xs`}
                    />
                  </div>
                )}

                <div>
                  <label htmlFor="recon-reason" className="mb-1 block text-xs font-medium text-fg">
                    Audit reason (required)
                  </label>
                  <textarea
                    id="recon-reason"
                    rows={3}
                    required
                    value={reason}
                    onChange={(e) => {
                      setReason(e.target.value);
                      setDialogError(null);
                    }}
                    placeholder="Document how you verified this payment or refund in the provider dashboard."
                    className={INPUT}
                  />
                </div>

                {previewDraft?.ok && (
                  <p className="text-xs text-muted">
                    Idempotency key: <code className="font-mono text-fg" data-testid="reconciliation-idempotency-key">{previewDraft.idempotencyKey}</code>
                  </p>
                )}
              </div>

              <DialogFooter>
                <button type="button" disabled={submitting} onClick={closeResolveDialog} className={BUTTON_SECONDARY}>
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting || !previewDraft?.ok}
                  data-testid="reconciliation-submit"
                  className={BUTTON_PRIMARY}
                >
                  {submitting ? "Recording…" : "Confirm resolution"}
                </button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
