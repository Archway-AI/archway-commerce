"use client";

import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { DataTable, type Column } from "../../../../components/inv-ui/data-table.tsx";
import { FormDialog } from "../../../../components/inv-ui/form-dialog.tsx";
import { Money } from "../../../../components/inv-ui/money.tsx";
import { NoticeBanner, type Notice } from "../../../../components/inv-ui/notices.tsx";
import { StatusBadge } from "../../../../components/inv-ui/status-badge.tsx";
import { btn } from "../../../../components/inv-ui/styles.ts";
import {
  purchaseOrderBulkEligibility,
  summarizeBulkInvOutcome,
} from "../../../../lib/inv/bulk-actions.ts";
import { invWrite, type InvWriteResult } from "../../../../lib/inv/client.ts";
import { PO_STATUS, type PurchaseOrderStatus } from "../../../../lib/inv/po-types.ts";

export type PurchaseOrderTableRow = {
  id: string;
  name: string;
  referenceNumber: string | null;
  supplierName: string;
  destinationName: string;
  status: PurchaseOrderStatus;
  version: number;
  receivedQuantity: number;
  outstanding: number | null;
  totalQuantity: number;
  expectedLabel: string;
  totalAmount: string;
  currencyCode: string;
};

type BulkActionKind = "order" | "close" | "delete";

export function PurchaseOrdersTable({
  rows,
  filtered,
}: {
  rows: readonly PurchaseOrderTableRow[];
  filtered: boolean;
}) {
  const router = useRouter();
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [showSelectedOnly, setShowSelectedOnly] = useState(false);
  const [confirmKind, setConfirmKind] = useState<BulkActionKind | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  const rowIds = useMemo(() => new Set(rows.map((r) => r.id)), [rows]);
  const activeSelection = useMemo(() => {
    const next = new Set<string>();
    for (const id of selectedIds) if (rowIds.has(id)) next.add(id);
    return next;
  }, [selectedIds, rowIds]);

  const visibleRows = useMemo(
    () => (showSelectedOnly && activeSelection.size > 0 ? rows.filter((r) => activeSelection.has(r.id)) : rows),
    [rows, showSelectedOnly, activeSelection],
  );

  const allSelected = rows.length > 0 && activeSelection.size === rows.length;
  const someSelected = activeSelection.size > 0 && !allSelected;


  const eligibility = useMemo(
    () => purchaseOrderBulkEligibility(rows, activeSelection),
    [rows, activeSelection],
  );

  function toggleAll() {
    setNotice(null);
    if (allSelected) {
      setSelectedIds(new Set());
      setShowSelectedOnly(false);
    } else {
      setSelectedIds(new Set(rows.map((r) => r.id)));
    }
  }

  function toggleOne(id: string) {
    setNotice(null);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      if (next.size === 0) setShowSelectedOnly(false);
      return next;
    });
  }

  async function runBulk(kind: BulkActionKind) {
    const targets =
      kind === "order"
        ? eligibility.orderable
        : kind === "close"
          ? eligibility.closable
          : eligibility.deletable;
    if (targets.length === 0) return;

    setBusy(true);
    setNotice(null);
    const results: { label: string; result: InvWriteResult<unknown> }[] = [];
    try {
      for (const po of targets) {
        const result =
          kind === "order"
            ? await invWrite(`/purchase-orders/${po.id}/order`, {
                method: "POST",
                body: { expectedVersion: po.version },
              })
            : kind === "close"
              ? await invWrite(`/purchase-orders/${po.id}/close`, {
                  method: "POST",
                  body: { expectedVersion: po.version },
                })
              : await invWrite(`/purchase-orders/${po.id}`, {
                  method: "DELETE",
                  body: { expectedVersion: po.version },
                });
        results.push({ label: po.name, result });
      }
      const verbPast =
        kind === "order" ? "Marked as ordered" : kind === "close" ? "Closed" : "Deleted";
      setNotice(summarizeBulkInvOutcome("purchase order", "purchase orders", verbPast, results));
      setConfirmKind(null);
      setSelectedIds(new Set());
      setShowSelectedOnly(false);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  const columns: Column<PurchaseOrderTableRow>[] = [
    {
      key: "select",
      width: "2.5rem",
      header: (
        <SharedCheckbox

          aria-label="Select all purchase orders"
          checked={someSelected ? "indeterminate" : allSelected}
          onCheckedChange={toggleAll}
          disabled={rows.length === 0 || busy}
          className="size-4 rounded border-line-strong align-middle pointer-fine:opacity-0 hover:opacity-100 focus-visible:opacity-100 aria-checked:opacity-100"
        />
      ),
      cell: (po) => (
        <SharedCheckbox
          aria-label={`Select ${po.name}`}
          checked={activeSelection.has(po.id)}
          onCheckedChange={() => toggleOne(po.id)}
          disabled={busy}
          className="size-4 rounded border-line-strong align-middle"
        />
      ),
    },
    {
      key: "po",
      header: "Purchase order",
      cell: (po) => (
        <div>
          <Link href={`/inventory/purchase-orders/${po.id}`} className="font-medium text-fg hover:underline">
            {po.name}
          </Link>
          {po.referenceNumber ? <p className="text-xs text-muted">{po.referenceNumber}</p> : null}
          <p className="text-xs text-muted sm:hidden">{po.supplierName}</p>
          <p className="text-xs text-muted md:hidden">{po.destinationName}</p>
          <p className="text-xs text-muted lg:hidden">Expected <span className="whitespace-nowrap">{po.expectedLabel}</span></p>
          {po.status !== "DRAFT" && <p className="text-xs sm:hidden">Received {po.receivedQuantity} of {po.totalQuantity}</p>}
        </div>
      ),
    },
    { key: "supplier", header: "Supplier", cell: (po) => po.supplierName, className: "hidden sm:table-cell" },
    { key: "destination", header: "Destination", cell: (po) => po.destinationName, className: "hidden md:table-cell" },
    {
      key: "status",
      header: "Status",
      className: "sm:min-w-32 text-[13px]",
      cell: (po) => <StatusBadge label={PO_STATUS[po.status].label} tone={PO_STATUS[po.status].tone} />,
    },
    {
      key: "received",
      header: "Received",
      cell: (po) =>
        po.status === "DRAFT" ? (
          <span className="text-muted">—</span>
        ) : (
          <span className="inline-flex items-center gap-2 whitespace-nowrap text-[13px]">
            {po.totalQuantity > 0 && <span className="h-1 w-16 overflow-hidden rounded-full bg-surface-strong" aria-hidden>
              <span className="block h-full bg-fg" style={{ width: `${100 * po.receivedQuantity / po.totalQuantity}%` }} />
            </span>}
            {po.receivedQuantity} of {po.totalQuantity}
          </span>
        ),
      className: "hidden sm:table-cell",
    },
    {
      key: "expected",
      header: "Expected arrival",
      cell: (po) => <span className="whitespace-nowrap text-fg">{po.expectedLabel}</span>,
      className: "hidden lg:table-cell",
    },
    {
      key: "total",
      header: "Total",
      align: "right",
      cell: (po) => <Money amount={po.totalAmount} currency={po.currencyCode} />,
    },
  ];

  const confirmTargetCount =
    confirmKind === "close"
      ? eligibility.closable.length
      : confirmKind === "delete"
        ? eligibility.deletable.length
        : 0;

  return (
    <div>
      {activeSelection.size > 0 && (
        <div
          role="region"
          aria-label="Selected purchase orders actions"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface-strong/60 px-3 py-2 text-xs"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold text-fg">{activeSelection.size} selected</span>
            <button
              type="button"
              onClick={() => setShowSelectedOnly((prev) => !prev)}
              aria-pressed={showSelectedOnly}
              className="rounded-[var(--radius-sm)] border border-line bg-surface px-2 py-1 font-medium text-fg hover:bg-hover"
            >
              {showSelectedOnly ? "Show all rows" : "Show selected"}
            </button>
            <button
              type="button"
              onClick={() => {
                setSelectedIds(new Set());
                setShowSelectedOnly(false);
              }}
              className="text-muted underline-offset-2 hover:text-fg hover:underline"
            >
              Clear
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {eligibility.orderable.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void runBulk("order")}
                className={btn.secondary}
              >
                {busy ? "Working…" : `Mark as ordered (${eligibility.orderable.length})`}
              </button>
            )}
            {eligibility.closable.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmKind("close")}
                className={btn.secondary}
              >
                Close ({eligibility.closable.length})
              </button>
            )}
            {eligibility.deletable.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmKind("delete")}
                className={btn.danger}
              >
                Delete drafts ({eligibility.deletable.length})
              </button>
            )}
          </div>
        </div>
      )}

      {notice && (
        <div className="border-b border-line px-3 py-2">
          <NoticeBanner notice={notice} />
        </div>
      )}

      <DataTable
        label="Purchase orders"
        columns={columns}
        rows={visibleRows}
        rowKey={(po) => po.id}
        empty={
          filtered ? (
            <p className="text-sm text-muted">No purchase orders match this view.</p>
          ) : (
            <div className="space-y-2">
              <p className="text-sm font-semibold text-fg">Manage what you order from suppliers</p>
              <p className="text-sm text-muted">
                Create a purchase order to track stock you have ordered, and receive it when it arrives.
              </p>
              <Link href="/inventory/purchase-orders/new" className={`${btn.primary} mt-2`}>
                Create purchase order
              </Link>
            </div>
          )
        }
      />

      <FormDialog
        open={confirmKind === "close"}
        title={confirmTargetCount === 1 ? `Close purchase order ${eligibility.closable[0]?.name}?` : `Close ${confirmTargetCount} purchase orders?`}
        onClose={() => { if (!busy) setConfirmKind(null); }}
        onSubmit={() => void runBulk("close")}
        submitLabel={confirmTargetCount === 1 ? "Close purchase order" : "Close purchase orders"}
        busy={busy}
      >
        <p className="text-sm text-muted">
          {confirmTargetCount > 1 && <span className="block break-words">{eligibility.closable.map(po => po.name).join(", ")}</span>}
          {eligibility.closable.every(po => po.outstanding != null)
            ? `This removes ${eligibility.closable.reduce((sum, po) => sum + po.outstanding!, 0)} outstanding units from incoming stock.`
            : "Units that have not arrived stop counting as incoming stock."} Units already received remain in stock. This
          can&apos;t be undone.
        </p>
      </FormDialog>

      <FormDialog
        open={confirmKind === "delete"}
        title={`Delete ${confirmTargetCount} draft ${confirmTargetCount === 1 ? "purchase order" : "purchase orders"}`}
        onClose={() => { if (!busy) setConfirmKind(null); }}
        onSubmit={() => void runBulk("delete")}
        submitLabel="Delete drafts"
        destructive
        busy={busy}
      >
        <p className="text-sm text-muted">
          Selected draft purchase orders will be removed from your list. No stock is affected. This can&apos;t be
          undone.
        </p>
      </FormDialog>
    </div>
  );
}
