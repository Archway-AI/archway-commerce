"use client";

import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { DataTable, type Column } from "../../../../components/inv-ui/data-table.tsx";
import { FormDialog } from "../../../../components/inv-ui/form-dialog.tsx";
import { NoticeBanner, type Notice } from "../../../../components/inv-ui/notices.tsx";
import { StatusBadge } from "../../../../components/inv-ui/status-badge.tsx";
import { btn } from "../../../../components/inv-ui/styles.ts";
import {
  summarizeBulkInvOutcome,
  transferBulkEligibility,
} from "../../../../lib/inv/bulk-actions.ts";
import { invWrite, type InvWriteResult } from "../../../../lib/inv/client.ts";
import { TRANSFER_STATUS } from "../../../../lib/inv/labels.ts";
import type { TransferStatus } from "../../../../lib/inv/types.ts";

export type TransferTableRow = {
  id: string;
  name: string;
  referenceName: string | null;
  status: TransferStatus;
  version: number;
  dateLabel: string;
  originName: string;
  destinationName: string;
  itemsLabel: string;
};

type BulkActionKind = "ship" | "cancel" | "delete";

export function TransfersTable({
  rows,
  hasAnyTransfers,
}: {
  rows: readonly TransferTableRow[];
  hasAnyTransfers: boolean;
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
    () => transferBulkEligibility(rows, activeSelection),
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
      kind === "ship"
        ? eligibility.shippable
        : kind === "cancel"
          ? eligibility.cancelable
          : eligibility.deletable;
    if (targets.length === 0) return;

    setBusy(true);
    setNotice(null);
    const results: { label: string; result: InvWriteResult<unknown> }[] = [];
    try {
      for (const transfer of targets) {
        const result =
          kind === "ship"
            ? await invWrite(`/inventory/transfers/${transfer.id}/ship`, {
                method: "POST",
                body: { expectedVersion: transfer.version },
              })
            : kind === "cancel"
              ? await invWrite(`/inventory/transfers/${transfer.id}/cancel`, {
                  method: "POST",
                  body: { expectedVersion: transfer.version },
                })
              : await invWrite(`/inventory/transfers/${transfer.id}`, {
                  method: "DELETE",
                  body: { expectedVersion: transfer.version },
                });
        results.push({ label: transfer.name, result });
      }
      const verbPast =
        kind === "ship" ? "Marked in transit" : kind === "cancel" ? "Canceled" : "Deleted";
      setNotice(summarizeBulkInvOutcome("transfer", "transfers", verbPast, results));
      setConfirmKind(null);
      setSelectedIds(new Set());
      setShowSelectedOnly(false);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  const columns: Column<TransferTableRow>[] = [
    {
      key: "select",
      width: "2.5rem",
      header: (
        <SharedCheckbox

          aria-label="Select all transfers"
          checked={someSelected ? "indeterminate" : allSelected}
          onCheckedChange={toggleAll}
          disabled={rows.length === 0 || busy}
          className="size-4 rounded border-line-strong align-middle pointer-fine:opacity-0 hover:opacity-100 focus-visible:opacity-100 aria-checked:opacity-100"
        />
      ),
      cell: (t) => (
        <SharedCheckbox
          aria-label={`Select ${t.name}`}
          checked={activeSelection.has(t.id)}
          onCheckedChange={() => toggleOne(t.id)}
          disabled={busy}
          className="size-4 rounded border-line-strong align-middle"
        />
      ),
    },
    {
      key: "transfer",
      header: "Transfer",
      cell: (t) => (
        <div>
          <Link href={`/inventory/transfers/${t.id}`} className="font-medium text-fg hover:underline">
            {t.name}
          </Link>
          {t.referenceName ? <p className="text-xs text-muted">{t.referenceName}</p> : null}
          <p className="text-xs text-muted sm:hidden">{t.dateLabel}</p>
          <p className="text-xs text-muted md:hidden">From {t.originName}</p>
          <p className="text-xs text-muted sm:hidden">To {t.destinationName}</p>
        </div>
      ),
    },
    {
      key: "date",
      header: "Date created",
      cell: (t) => <span className="whitespace-nowrap text-muted">{t.dateLabel}</span>,
      className: "hidden text-[13px] sm:table-cell",
    },
    { key: "origin", header: "Origin", cell: (t) => t.originName, className: "hidden md:table-cell" },
    { key: "destination", header: "Destination", className: "hidden sm:table-cell", cell: (t) => t.destinationName },
    {
      key: "status",
      header: "Status",
      className: "text-[13px]",
      cell: (t) => <StatusBadge label={TRANSFER_STATUS[t.status].label} tone={TRANSFER_STATUS[t.status].tone} />,
    },
    {
      key: "items",
      header: "Items",
      align: "right",
      cell: (t) => t.itemsLabel,
    },
  ];

  const confirmTargetCount =
    confirmKind === "cancel"
      ? eligibility.cancelable.length
      : confirmKind === "delete"
        ? eligibility.deletable.length
        : 0;

  return (
    <div>
      {activeSelection.size > 0 && (
        <div
          role="region"
          aria-label="Selected transfers actions"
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
            {eligibility.shippable.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void runBulk("ship")}
                className={btn.secondary}
              >
                {busy ? "Working…" : `Mark in transit (${eligibility.shippable.length})`}
              </button>
            )}
            {eligibility.cancelable.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmKind("cancel")}
                className={btn.secondary}
              >
                Cancel ({eligibility.cancelable.length})
              </button>
            )}
            {eligibility.deletable.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmKind("delete")}
                className={btn.danger}
              >
                Delete ({eligibility.deletable.length})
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
        label="Transfers"
        columns={columns}
        rows={visibleRows}
        rowKey={(t) => t.id}
        empty={
          !hasAnyTransfers ? (
            <div className="space-y-2">
              <p className="text-sm font-semibold text-fg">Move inventory between your locations</p>
              <p className="text-sm text-muted">
                Create a transfer to send stock from one location to another and track it until it arrives.
              </p>
              <Link href="/inventory/transfers/new" className={`${btn.primary} mt-2`}>
                Create transfer
              </Link>
            </div>
          ) : (
            <p className="text-sm text-muted">No transfers match this view.</p>
          )
        }
      />

      <FormDialog
        open={confirmKind === "cancel"}
        title={`Cancel ${confirmTargetCount} ${confirmTargetCount === 1 ? "transfer" : "transfers"}?`}
        onClose={() => { if (!busy) setConfirmKind(null); }}
        onSubmit={() => void runBulk("cancel")}
        submitLabel={confirmTargetCount === 1 ? "Cancel transfer" : "Cancel transfers"}
        cancelLabel={confirmTargetCount === 1 ? "Keep transfer" : "Keep transfers"}
        filled
        destructive
        busy={busy}
      >
        <p className="text-sm text-muted">
          <span className="block break-words">{eligibility.cancelable.map(t => `Stop transfer ${t.name} from ${t.originName} to ${t.destinationName}.`).join(" ")}</span>
          Units that have not been received on in-transit transfers will return to their origin location. Draft
          transfers will be marked canceled. This can&apos;t be undone.
        </p>
      </FormDialog>

      <FormDialog
        open={confirmKind === "delete"}
        title={`Delete ${confirmTargetCount} ${confirmTargetCount === 1 ? "transfer" : "transfers"}`}
        onClose={() => { if (!busy) setConfirmKind(null); }}
        onSubmit={() => void runBulk("delete")}
        submitLabel="Delete transfers"
        destructive
        busy={busy}
      >
        <p className="text-sm text-muted">
          Selected draft and canceled transfers will be removed from your list. This can&apos;t be undone.
        </p>
      </FormDialog>
    </div>
  );
}
