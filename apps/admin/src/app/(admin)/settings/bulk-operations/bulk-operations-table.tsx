"use client";

import { CardHeader, CardTitle, DialogFooter, Disclosure } from "@archwayai/ui/ui";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { ModalDialog } from "../../../../components/modal-dialog.tsx";
import { EditorPanel } from "../../../../components/editor-panel.tsx";
import { EmptyState, StatusBadge } from "../../../../components/ui.tsx";
import { cancelPath, statusTone, type BulkOperationRow } from "../../../../lib/bulk-operations.ts";
import { failureMessage } from "../../../../lib/customer-depth-helpers.ts";

const plainButton = "rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50";
const dangerButton = "rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-xs font-medium text-danger hover:bg-hover disabled:opacity-50";

/** The shop's bulk runs, with Cancel on the ones that have not finished. Canceling is a governed action: it may be held for an approver. */
export function BulkOperationsTable({ rows }: { rows: readonly BulkOperationRow[] }) {
  const router = useRouter();
  const [confirming, setConfirming] = useState<BulkOperationRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  async function download(row: BulkOperationRow) {
    setBusy(true);
    setFeedback(null);
    try {
      const response = await callAdminApi<{ bulkOperation: { id: string; url: string | null; partialDataUrl: string | null } }>(`/bulk-operations/${encodeURIComponent(row.id)}`);
      const operation = response.data?.bulkOperation;
      const link = operation?.url ?? operation?.partialDataUrl;
      if (!response.ok || operation?.id !== row.id || !link || !link.startsWith("https://")) {
        setFeedback({ kind: "error", message: "No download available. Only the key that started the run can download its available output." });
        return;
      }
      const anchor = document.createElement("a");
      anchor.href = link;
      anchor.referrerPolicy = "no-referrer";
      anchor.download = "result.jsonl";
      anchor.click();
    } catch {
      setFeedback({ kind: "error", message: "Could not read the result. Try again." });
    } finally {
      setBusy(false);
    }
  }

  async function cancel(row: BulkOperationRow) {
    setBusy(true);
    let res: Awaited<ReturnType<typeof callAdminApi>>;
    try {
      res = await callAdminApi(cancelPath(row.id), { method: "POST", body: {}, idempotencyKey: crypto.randomUUID() });
    } catch {
      setBusy(false);
      setConfirming(null);
      router.refresh();
      setFeedback({ kind: "unknown", message: "The answer was lost, so the run may or may not be canceling. Reload to see its status." });
      return;
    }
    setBusy(false);
    setConfirming(null);
    if (res.pending) {
      setFeedback({ kind: "pending", requestId: res.pending.requestId, reason: res.pending.reason, ...(res.pending.level !== undefined ? { level: res.pending.level } : {}) });
      return;
    }
    if (res.status >= 500 || !res.data) {
      router.refresh();
      setFeedback({ kind: "unknown", message: "Cancellation unconfirmed. Check the refreshed status before trying again." });
      return;
    }
    if (!res.ok) {
      setFeedback({ kind: "error", message: failureMessage(res.data, res.error, "The run could not be canceled.") });
      return;
    }
    setFeedback({ kind: "ok", message: "Cancellation requested. Check the refreshed status." });
    router.refresh();
  }

  if (rows.length === 0) {
    return <EmptyState title="No bulk operations yet" description="When an app, staff member, or agent runs a bulk query or mutation on this store, it shows here." />;
  }

  return (
    <EditorPanel title="Bulk export results" back="/settings/apps" busy={busy} footer={<button type="button" disabled={busy} className={plainButton} onClick={() => router.push("/settings/apps")}>Done</button>}>
      <GovernedFeedback feedback={feedback} />
      <ul className="space-y-4">
        {rows.map(r => (
          <li key={r.id} className="rounded-lg border border-line text-sm">
            <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
              <CardTitle>{r.type === "mutation" ? "Bulk update" : /\{\s*products\b/.test(r.query) ? "Product export" : /\{\s*inventoryItems\b/.test(r.query) ? "Inventory export" : "Data export"}</CardTitle>
              {(r.status === "completed" || r.status === "failed") && <button type="button" className={plainButton} disabled={busy} onClick={() => void download(r)}>{r.status === "completed" ? "Download" : "Check partial result"}</button>}
              {r.cancelable && <button type="button" className={plainButton} disabled={busy} onClick={() => setConfirming(r)}>Cancel run</button>}
            </CardHeader>
            <dl className="grid grid-cols-[auto_1fr] gap-2 p-4 [&_dt]:text-muted [&_dd]:text-right">
              <dt>Started</dt><dd>{r.started === "—" ? "Not known" : r.started}</dd>
              <dt>Status</dt><dd><StatusBadge label={r.status} tone={statusTone(r.status)} /></dd>
              {r.status === "failed" && <><dt>Reason</dt><dd className="wrap-anywhere">{r.errorCode === "TIMEOUT" ? "The run timed out." : r.errorCode || "Not known"}</dd></>}
              {!r.cancelable && r.status !== "canceling" && <><dt>Rows</dt><dd>{r.rows === "—" ? "Not known" : r.rows}</dd></>}
            </dl>
          </li>
        ))}
      </ul>
      <Disclosure summary="For developers">
        {rows.map(r => <div key={r.id} className="space-y-2 border-t border-line py-3 text-xs">
          <p>Created {r.created} · Completed {r.completed} · {r.fileSize}</p>
          <p>Objects (all / root) · {r.objects}</p>
          {r.errorCode && <p className="break-all text-danger">{r.errorCode}</p>}
          <pre className="whitespace-pre-wrap break-words">{r.query}</pre>
        </div>)}
      </Disclosure>
      <ModalDialog open={confirming !== null} onClose={() => { if (!busy) setConfirming(null); }} title="Cancel this run?">
        <p className="text-sm text-muted">The run stops before it finishes. This can&apos;t be undone.</p>
        <DialogFooter>
          <button type="button" className={plainButton} disabled={busy} onClick={() => setConfirming(null)}>Keep running</button>
          <button type="button" className={dangerButton} disabled={busy || confirming === null} onClick={() => { if (confirming) void cancel(confirming); }}>{busy ? "Canceling…" : "Cancel run"}</button>
        </DialogFooter>
      </ModalDialog>
    </EditorPanel>
  );
}
