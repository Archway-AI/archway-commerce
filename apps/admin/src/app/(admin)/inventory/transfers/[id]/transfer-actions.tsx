"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { InventoryActionsMenu } from "../../../../../components/inv-ui/inventory-actions-menu.tsx";
import { FormDialog } from "../../../../../components/inv-ui/form-dialog.tsx";
import { NoticeBanner, noticeFrom, type Notice } from "../../../../../components/inv-ui/notices.tsx";
import { btn, input } from "../../../../../components/inv-ui/styles.ts";
import { useInvWrite } from "../../../../../components/inv-ui/use-invwrite.ts";
import { invWrite } from "../../../../../lib/inv/client.ts";
import type { Transfer } from "../../../../../lib/inv/types.ts";

export type ReceiveLine = { lineId: string; title: string; variant: string | null; sku: string | null; imageUrl: string | null; outstanding: number };

type Dialog = null | "cancel" | "delete" | "receive";

/** Show the next transfer step beside Edit and group the remaining choices under More actions. */
export function TransferActions({ transfer, originName, destinationName, receiveLines }: { transfer: Transfer; originName: string; destinationName: string; receiveLines: ReceiveLine[] }) {
  const router = useRouter();
  const { run, busy, notice, setNotice } = useInvWrite();
  const [dialog, setDialog] = useState<Dialog>(null);

  const draft = transfer.status === "DRAFT";
  const onTheWay = transfer.status === "IN_TRANSIT" || transfer.status === "IN_PROGRESS";
  const canCancel = draft || onTheWay;
  const canDelete = draft || transfer.status === "CANCELED";

  async function ship() {
    await run(`/inventory/transfers/${transfer.id}/ship`, { method: "POST", body: { expectedVersion: transfer.version } }, "Transfer marked as in transit.");
  }

  async function cancel() {
    const res = await run(`/inventory/transfers/${transfer.id}/cancel`, { method: "POST", body: { expectedVersion: transfer.version } }, "Transfer canceled.");
    if (res.kind !== "error") setDialog(null);
  }

  async function remove() {
    const res = await run(`/inventory/transfers/${transfer.id}`, { method: "DELETE", body: { expectedVersion: transfer.version } });
    if (res.kind === "ok") router.push("/inventory/transfers");
    else setDialog(null);
  }

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap items-center justify-end gap-2">
        {draft && (
          <Link href={`/inventory/transfers/${transfer.id}/edit`} className={btn.primary}>
            Edit
          </Link>
        )}
        <InventoryActionsMenu
          actions={[
            ...(draft ? [{ label: "Mark in transit", onSelect: () => void ship(), disabled: busy }] : []),
            ...(canCancel ? [{ label: "Cancel transfer", destructive: true, onSelect: () => setDialog("cancel") }] : []),
            ...(canDelete ? [{ label: "Delete transfer", onSelect: () => setDialog("delete"), destructive: true }] : []),
          ]}
        />
        {onTheWay && (
          <button type="button" onClick={() => setDialog("receive")} className={btn.primary}>
            Receive inventory
          </button>
        )}
      </div>
      {dialog === null && notice && (
        <div className="w-full max-w-md text-left">
          <NoticeBanner notice={notice} />
        </div>
      )}

      <FormDialog
        open={dialog === "cancel"}
        title={`Cancel ${transfer.name}`}
        onClose={() => setDialog(null)}
        onSubmit={cancel}
        submitLabel="Cancel transfer"
        destructive
        busy={busy}
        banner={<NoticeBanner notice={dialog === "cancel" ? notice : null} />}
      >
        <p className="text-sm text-muted">
          {draft ? "No stock has moved, so nothing changes at either location." : `Units that have not been received go back to ${originName}.`} This can&apos;t be undone.
        </p>
      </FormDialog>

      <FormDialog
        open={dialog === "delete"}
        title={`Delete ${transfer.name}`}
        onClose={() => setDialog(null)}
        onSubmit={remove}
        submitLabel="Delete transfer"
        destructive
        busy={busy}
        banner={<NoticeBanner notice={dialog === "delete" ? notice : null} />}
      >
        <p className="text-sm text-muted">This transfer will be removed from your list. This can&apos;t be undone.</p>
      </FormDialog>

      {dialog === "receive" && <ReceiveDialog transfer={transfer} destinationName={destinationName} lines={receiveLines} onClose={() => setDialog(null)} onNotice={setNotice} />}
    </div>
  );
}

/**
 * Receive inventory with a partial receipt: for each line, how many arrived in good condition and how many were rejected.
 * The engine takes one entry per line per call, so accepted units go first and rejected units second, each with the version the last call returned.
 */
function ReceiveDialog({ transfer, destinationName, lines, onClose, onNotice }: { transfer: Transfer; destinationName: string; lines: ReceiveLine[]; onClose: () => void; onNotice: (n: Notice | null) => void }) {
  const router = useRouter();
  const [accept, setAccept] = useState<Record<string, string>>(() => Object.fromEntries(lines.map((l) => [l.lineId, String(l.outstanding)])));
  const [reject, setReject] = useState<Record<string, string>>(() => Object.fromEntries(lines.map((l) => [l.lineId, "0"])));
  const [busy, setBusy] = useState(false);
  const [local, setLocal] = useState<Notice | null>(null);

  const num = (v: string | undefined) => (v === undefined || v === "" ? 0 : Number(v));

  async function submit() {
    setLocal(null);
    for (const l of lines) {
      const a = num(accept[l.lineId]);
      const r = num(reject[l.lineId]);
      if (!Number.isInteger(a) || !Number.isInteger(r) || a < 0 || r < 0) return setLocal({ kind: "error", message: "Quantities must be whole numbers, zero or more." });
      if (a + r > l.outstanding) return setLocal({ kind: "error", message: `Only ${l.outstanding} of ${l.title} ${l.outstanding === 1 ? "unit is" : "units are"} still on the way.` });
    }
    const groups = (["ACCEPTED", "REJECTED"] as const)
      .map((reason) => ({
        reason,
        lineItems: lines.map((l) => ({ transferLineItemId: l.lineId, quantity: num((reason === "ACCEPTED" ? accept : reject)[l.lineId]), reason })).filter((x) => x.quantity > 0),
      }))
      .filter((g) => g.lineItems.length > 0);
    if (groups.length === 0) return setLocal({ kind: "error", message: "Enter how many units arrived." });

    setBusy(true);
    try {
      let version = transfer.version;
      for (const [i, group] of groups.entries()) {
        const res = await invWrite<{ inventoryTransfer: Transfer }>(`/inventory/transfers/${transfer.id}/receive`, {
          method: "POST",
          body: { expectedVersion: version, lineItems: group.lineItems },
        });
        if (res.kind !== "ok") {
          const next = noticeFrom(res);
          if (i > 0) {
            setAccept(Object.fromEntries(lines.map((line) => [line.lineId, "0"])));
            router.refresh();
          }
          setLocal(i > 0 && (next?.kind === "error" || next?.kind === "conflict")
            ? { ...next, message: "The units in good condition were received. " + next.message }
            : next);
          return;
        }
        version = res.data.inventoryTransfer.version;
      }
      onNotice({ kind: "ok", message: "Inventory received." });
      onClose();
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <FormDialog open title="Receive inventory" onClose={onClose} onSubmit={submit} submitLabel="Receive inventory" busy={busy} wide banner={<NoticeBanner notice={local} />}>
      <p className="text-sm text-muted">Accept adds stock at the destination ({destinationName}). Enter whole numbers from zero up to the units on the way. Units you leave out stay on the way.</p>
      <div className="relative min-w-0 max-w-full overflow-x-auto rounded-[var(--radius-md)] border border-line px-3 [contain:inline-size]">
        <table aria-label="Units to receive" className="w-full border-collapse text-left text-sm max-sm:[&_td]:px-1 max-sm:[&_th]:px-1">
          <thead>
            <tr className="whitespace-nowrap border-b border-line text-xs text-muted [&_th]:font-normal">
              <th className="py-2 pr-3 sm:min-w-40">Product</th>
              <th className="px-2 py-2 text-right max-sm:w-14 max-sm:whitespace-normal">On the way</th>
              <th className="whitespace-nowrap px-2 py-2 text-right">Accept</th>
              <th className="py-2 pl-2 text-right">Reject</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {lines.map((l) => (
              <tr key={l.lineId}>
                <td className="py-2 pr-3 [overflow-wrap:anywhere]">
                  {l.title}{l.variant ? ", " + l.variant : ""}{l.sku && <span className="sr-only">{l.sku}</span>}
                </td>
                <td className="px-2 py-2 text-right tabular-nums">{l.outstanding}</td>
                <td className="px-2 py-2 text-right">
                  <input
                    type="number"
                    min={0}
                    max={l.outstanding}
                    aria-label={`Accept ${l.title}${l.variant ? `, ${l.variant}` : ""}`}
                    value={accept[l.lineId] ?? ""}
                    onChange={(e) => setAccept((c) => ({ ...c, [l.lineId]: e.target.value }))}
                    className={`${input} w-14! sm:w-20! text-right tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none`}
                  />
                </td>
                <td className="py-2 pl-2 text-right">
                  <input
                    type="number"
                    min={0}
                    max={l.outstanding}
                    aria-label={`Reject ${l.title}${l.variant ? `, ${l.variant}` : ""}`}
                    value={reject[l.lineId] ?? ""}
                    onChange={(e) => setReject((c) => ({ ...c, [l.lineId]: e.target.value }))}
                    className={`${input} w-14! sm:w-20! text-right tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none`}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted">Rejected units leave the transfer and are not added to stock at the destination.</p>
    </FormDialog>
  );
}
