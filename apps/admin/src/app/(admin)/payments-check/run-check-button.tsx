"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { BUTTON_PRIMARY } from "../../../components/page.tsx";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { runMessage } from "../../../lib/payments-check.ts";

/** The owner's "Run check now": the governed action cm.reconcile.run. */
export function RunCheckButton() {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  async function run() {
    setBusy(true);
    setFeedback(null);
    const res = await callAdminApi<{ run?: { status?: string; open?: number } }>("/payments-check/run", { method: "POST", body: {}, idempotencyKey: crypto.randomUUID() });
    setBusy(false);
    if (res.pending) setFeedback({ kind: "pending", requestId: res.pending.requestId, reason: res.pending.reason, ...(res.pending.level === undefined ? {} : { level: res.pending.level }) });
    else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "The check could not run." });
    else {
      setFeedback({ kind: "ok", message: runMessage(res.data) });
      start(() => router.refresh());
    }
  }

  return (
    <div className="flex flex-col items-end gap-2">
      <button type="button" onClick={run} disabled={busy || pending} data-archway-action="cm.reconcile.run" className={BUTTON_PRIMARY}>
        {busy ? "Checking..." : "Run check now"}
      </button>
      <GovernedFeedback feedback={feedback} />
    </div>
  );
}
