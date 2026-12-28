"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { InventoryActionsMenu } from "../../../../../components/inv-ui/inventory-actions-menu.tsx";
import { FormDialog } from "../../../../../components/inv-ui/form-dialog.tsx";
import { NoticeBanner, noticeFrom, type Notice } from "../../../../../components/inv-ui/notices.tsx";
import { ProductCell } from "../../../../../components/inv-ui/product-thumb.tsx";
import { btn, input } from "../../../../../components/inv-ui/styles.ts";
import { useInvWrite } from "../../../../../components/inv-ui/use-invwrite.ts";
import { invWrite } from "../../../../../lib/inv/client.ts";
import { receiptProblem, actionsFor, type PurchaseOrder } from "../../../../../lib/inv/po-types.ts";

export type ReceiveLine = { lineId: string; title: string; variant: string | null; sku: string | null; imageUrl: string | null; remaining: number };

type Dialog = null | "close" | "delete";

/** Show the next purchase order step beside Edit and group the remaining choices under More actions. */
export function PurchaseOrderActions({ purchaseOrder: po, destinationName }: { purchaseOrder: PurchaseOrder; destinationName: string }) {
  const router = useRouter();
  const { run, busy, notice } = useInvWrite();
  const [dialog, setDialog] = useState<Dialog>(null);
  const can = actionsFor(po.status);

  async function order() {
    await run(`/purchase-orders/${po.id}/order`, { method: "POST", body: { expectedVersion: po.version } }, "Purchase order marked as ordered.");
  }

  async function close() {
    const res = await run(`/purchase-orders/${po.id}/close`, { method: "POST", body: { expectedVersion: po.version } }, "Purchase order closed.");
    if (res.kind !== "error") setDialog(null);
  }

  async function remove() {
    const res = await run(`/purchase-orders/${po.id}`, { method: "DELETE", body: { expectedVersion: po.version } });
    if (res.kind === "ok") router.push("/inventory/purchase-orders");
    else setDialog(null);
  }

  return (
    <div className="flex flex-col items-end gap-2">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <InventoryActionsMenu
          actions={[
            ...(can.close ? [{ label: "Close purchase order", onSelect: () => setDialog("close") }] : []),
            ...(can.remove ? [{ label: "Delete draft", onSelect: () => setDialog("delete"), destructive: true }] : []),
          ]}
        />
        {can.edit && (
          <Link href={`/inventory/purchase-orders/${po.id}/edit`} className={btn.secondary}>
            Edit
          </Link>
        )}
        {can.order && (
          <button type="button" onClick={order} disabled={busy} className={btn.secondary}>
            {busy ? "Working…" : "Mark as ordered"}
          </button>
        )}
      </div>
      {dialog === null && notice && (
        <div className="w-full max-w-md text-left">
          <NoticeBanner notice={notice} />
        </div>
      )}

      <FormDialog
        open={dialog === "close"}
        title={`Close ${po.name}`}
        onClose={() => setDialog(null)}
        onSubmit={close}
        submitLabel="Close purchase order"
        busy={busy}
        banner={<NoticeBanner notice={dialog === "close" ? notice : null} />}
      >
        <p className="text-sm text-muted">
          Units that have not arrived stop counting as incoming at {destinationName}. Units you already received stay in stock. This can&apos;t be undone.
        </p>
      </FormDialog>

      <FormDialog
        open={dialog === "delete"}
        title={`Delete ${po.name}`}
        onClose={() => setDialog(null)}
        onSubmit={remove}
        submitLabel="Delete draft"
        destructive
        busy={busy}
        banner={<NoticeBanner notice={dialog === "delete" ? notice : null} />}
      >
        <p className="text-sm text-muted">This draft will be removed from your list. No stock is affected. This can&apos;t be undone.</p>
      </FormDialog>
    </div>
  );
}

/** Receive items from the items card. A partial receipt leaves the rest on order; rejected units leave the order and never reach stock. */
export function ReceiveItemsButton({ purchaseOrder, destinationName, receiveLines }: { purchaseOrder: PurchaseOrder; destinationName: string; receiveLines: ReceiveLine[] }) {
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(0);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setOpened((n) => n + 1);
          setOpen(true);
        }}
        className={btn.primary}
      >
        Receive items
      </button>
      <ReceiveDialog key={opened} open={open} purchaseOrder={purchaseOrder} destinationName={destinationName} lines={receiveLines} onClose={() => setOpen(false)} />
    </>
  );
}

function ReceiveDialog({
  open,
  purchaseOrder: po,
  destinationName,
  lines,
  onClose,
}: {
  open: boolean;
  purchaseOrder: PurchaseOrder;
  destinationName: string;
  lines: ReceiveLine[];
  onClose: () => void;
}) {
  const router = useRouter();
  // The parent gives this dialog a new key each time it opens, so the fields start from what is still on order.
  const [accept, setAccept] = useState<Record<string, string>>(() => Object.fromEntries(lines.map((l) => [l.lineId, String(l.remaining)])));
  const [reject, setReject] = useState<Record<string, string>>(() => Object.fromEntries(lines.map((l) => [l.lineId, "0"])));
  const [busy, setBusy] = useState(false);
  const [local, setLocal] = useState<Notice | null>(null);

  const num = (v: string | undefined) => (v === undefined || v === "" ? 0 : Number(v));

  const problem = lines.map(l => receiptProblem(num(accept[l.lineId]), num(reject[l.lineId]), l.remaining, l.title)).find(Boolean);

  async function submit() {
    if (busy || problem) return;
    setLocal(null);
    // One call: a line split into good and rejected units appears twice, once per reason, so the receipt is applied whole or not at all.
    const lineItems = (["ACCEPTED", "REJECTED"] as const).flatMap((reason) =>
      lines.map((l) => ({ purchaseOrderLineItemId: l.lineId, quantity: num((reason === "ACCEPTED" ? accept : reject)[l.lineId]), reason })).filter((x) => x.quantity > 0));
    if (lineItems.length === 0) return setLocal({ kind: "error", message: "Enter how many units arrived." });

    setBusy(true);
    try {
      const res = await invWrite<{ purchaseOrder: PurchaseOrder }>(`/purchase-orders/${po.id}/receive`, { method: "POST", body: { expectedVersion: po.version, lineItems } });
      if (res.kind !== "ok") {
        setLocal(noticeFrom(res));
        return;
      }
      onClose();
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <FormDialog open={open} title="Receive items" onClose={onClose} onSubmit={submit} submitLabel="Receive items" busy={busy} submitDisabled={!!problem} wide banner={<><NoticeBanner notice={local} />{problem && <p role="alert" className="text-danger">{problem}</p>}</>}>
      <p className="text-sm text-muted">Enter how many units arrived at {destinationName}. Accepted units enter stock. Rejected units leave incoming stock without entering available stock. Units you leave out stay on order.</p>
      <div className="relative min-w-0 max-w-full overflow-x-auto rounded-[var(--radius-md)] border border-line px-3 [contain:inline-size]">
        <table aria-label="Units to receive" className="w-full border-collapse text-left text-sm max-sm:block max-sm:[&_tbody]:block">
          <thead>
            <tr className="whitespace-nowrap border-b border-line text-xs text-dim max-sm:sr-only">
              <th className="min-w-40 py-2 pr-3">Product</th>
              <th className="px-2 py-2 text-right">On order</th>
              <th className="whitespace-nowrap px-2 py-2 text-right">Accept</th>
              <th className="py-2 pl-2 text-right">Reject</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {lines.map((l) => (
              <tr key={l.lineId} className="max-sm:grid max-sm:grid-cols-3 max-sm:pb-2">
                <td className="py-2 pr-3 max-sm:col-span-3">
                  <ProductCell url={l.imageUrl} title={l.title} variant={l.variant ?? l.sku} />
                </td>
                <td className="px-2 py-2 text-right tabular-nums"><span className="block text-xs text-muted sm:hidden">On order</span>{l.remaining}</td>
                <td className="px-2 py-2 text-right">
                  <span className="block text-xs text-muted sm:hidden">Accept</span>
                  <input
                    type="number"
                    min={0}
                    max={l.remaining}
                    aria-label={`Accept ${l.title}${l.variant ? `, ${l.variant}` : ""}`}
                    value={accept[l.lineId] ?? ""}
                    onChange={(e) => setAccept((c) => ({ ...c, [l.lineId]: e.target.value }))}
                    className={`${input} w-full! sm:w-16! text-right tabular-nums`}
                  />
                </td>
                <td className="py-2 pl-2 text-right">
                  <span className="block text-xs text-muted sm:hidden">Reject</span>
                  <input
                    type="number"
                    min={0}
                    max={l.remaining}
                    aria-label={`Reject ${l.title}${l.variant ? `, ${l.variant}` : ""}`}
                    value={reject[l.lineId] ?? ""}
                    onChange={(e) => setReject((c) => ({ ...c, [l.lineId]: e.target.value }))}
                    className={`${input} w-full! sm:w-16! text-right tabular-nums`}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </FormDialog>
  );
}
