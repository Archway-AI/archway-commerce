"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { ModalDialog } from "../../../../components/modal-dialog.tsx";
import { Card, EmptyState, StatusBadge } from "../../../../components/ui.tsx";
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

  async function cancel(row: BulkOperationRow) {
    setBusy(true);
    let res: Awaited<ReturnType<typeof callAdminApi>>;
    try {
      res = await callAdminApi(cancelPath(row.id), { method: "POST", body: {}, idempotencyKey: crypto.randomUUID() });
    } catch {
      setBusy(false);
      setConfirming(null);
      setFeedback({ kind: "unknown", message: "The answer was lost, so the run may or may not be canceling. Reload to see its status." });
      return;
    }
    setBusy(false);
    setConfirming(null);
    if (res.pending) {
      setFeedback({ kind: "pending", requestId: res.pending.requestId, reason: res.pending.reason, ...(res.pending.level !== undefined ? { level: res.pending.level } : {}) });
      return;
    }
    if (!res.ok) {
      setFeedback({ kind: "error", message: failureMessage(res.data, res.error, "The run could not be canceled.") });
      return;
    }
    setFeedback({ kind: "ok", message: "Cancel requested. The run stops shortly." });
    router.refresh();
  }

  if (rows.length === 0) {
    return <EmptyState title="No bulk operations yet" description="When an app, staff member, or agent runs a bulk query or mutation on this store, it shows here." />;
  }

  return (
    <Card title="Runs" description="Each row is one bulk query or mutation. Objects are all objects read or changed, then the root ones.">
      <div className="space-y-4">
        <GovernedFeedback feedback={feedback} />
        <div className="min-w-0 max-w-full overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-line text-xs text-muted">
                <th scope="col" className="py-2 pr-3 font-medium">Type</th>
                <th scope="col" className="py-2 pr-3 font-medium">Status</th>
                <th scope="col" className="py-2 pr-3 text-right font-medium">Objects (all / root)</th>
                <th scope="col" className="py-2 pr-3 text-right font-medium">File size</th>
                <th scope="col" className="py-2 pr-3 font-medium">Created</th>
                <th scope="col" className="py-2 pr-3 font-medium">Completed</th>
                <th scope="col" className="py-2 pr-3 font-medium">Query</th>
                <th scope="col" className="py-2 text-right font-medium"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((r) => (
                <tr key={r.id} className="align-top">
                  <td className="py-2 pr-3 capitalize">{r.type}</td>
                  <td className="py-2 pr-3">
                    <StatusBadge label={r.status} tone={statusTone(r.status)} />
                    {r.errorCode && <p className="mt-1 font-mono text-xs text-danger">{r.errorCode}</p>}
                  </td>
                  <td className="py-2 pr-3 text-right tabular-nums">{r.objects}</td>
                  <td className="py-2 pr-3 text-right tabular-nums text-muted">{r.fileSize}</td>
                  <td className="py-2 pr-3 text-xs text-muted">{r.created}</td>
                  <td className="py-2 pr-3 text-xs text-muted">{r.completed}</td>
                  <td className="max-w-80 py-2 pr-3">
                    {r.query.length > r.queryPreview.length ? (
                      <details>
                        <summary className="cursor-pointer break-words font-mono text-xs text-fg" title={r.query}>{r.queryPreview}</summary>
                        <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-[var(--radius-sm)] border border-line bg-surface p-2 font-mono text-xs text-fg">{r.query}</pre>
                      </details>
                    ) : (
                      <span className="break-words font-mono text-xs text-fg" title={r.query}>{r.queryPreview || "—"}</span>
                    )}
                  </td>
                  <td className="py-2 text-right">
                    {r.cancelable && <button type="button" className={dangerButton} disabled={busy} onClick={() => setConfirming(r)}>Cancel</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <ModalDialog open={confirming !== null} onClose={() => { if (!busy) setConfirming(null); }} title="Cancel this run?">
        <p className="text-sm text-muted">The run stops before it finishes. This can&apos;t be undone.</p>
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className={plainButton} disabled={busy} onClick={() => setConfirming(null)}>Keep running</button>
          <button type="button" className={dangerButton} disabled={busy || confirming === null} onClick={() => { if (confirming) void cancel(confirming); }}>{busy ? "Canceling…" : "Cancel run"}</button>
        </div>
      </ModalDialog>
    </Card>
  );
}
