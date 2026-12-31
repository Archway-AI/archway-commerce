"use client";

import { SidePanel } from "@archwayai/ui/ui";
import { useState } from "react";
import { GovernedFeedback, callAdminApi } from "../../../../components/governed-notice.tsx";
import { CopyButton } from "../../../../components/shown-once.tsx";
import { ConfirmDialog } from "../../../../components/ui/dialog.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { useGovernedAction } from "../../../../components/use-governed-action.ts";
import { interpretApprovalExecution, type ApprovalActionResponse } from "../../../../lib/approval-execution.ts";
import { lockedBody } from "../../../../lib/held-request.ts";

export function ReissueCode({ id, version, ending, balance, approvedRequestId }: { id: string; ending: string | null | undefined; balance: string; version: number; approvedRequestId: string | null }) {
  const [confirming, setConfirming] = useState(false);
  const [panel, setPanel] = useState(false);
  const [code, setCode] = useState<string | null>(null);
  const keyPrefix = approvedRequestId ? `ui-finish-reissue-${approvedRequestId}` : `ui-reissue-code-${id}`;
  const { busy, feedback, setFeedback, run, startOver } = useGovernedAction([{ keyPrefix, subject: "the code reissue" }]);

  async function reissue() {
    const body = lockedBody<{ expectedVersion: number }>(keyPrefix) ?? { expectedVersion: version };
    const result = await run({
      keyPrefix, fingerprint: approvedRequestId ?? JSON.stringify(body), subject: "the code reissue", noun: "gift card",
      call: (key) => approvedRequestId
        ? callAdminApi(`/approvals/${approvedRequestId}/execute`, { method: "POST", idempotencyKey: key })
        : callAdminApi(`/gift-cards/${id}/reissue-code`, { method: "POST", body, idempotencyKey: key }),
      ok: "Gift card code reissued.", rereadOnRefusal: true,
    });
    if (result?.outcome.kind !== "done") return;
    const answer = result.answer?.data;
    const execution = approvedRequestId ? answer as ApprovalActionResponse | null : null;
    const data = (approvedRequestId ? execution?.result?.body : answer) as { giftCardCode?: string } | null;
    if (data?.giftCardCode) {
      setCode(data.giftCardCode);
      setPanel(true);
    } else if (execution?.approval && execution.approval.status !== "executed") {
      const view = interpretApprovalExecution("execute", { ok: true, error: null, data: execution });
      setFeedback(view.feedback);
    } else {
      setFeedback({ kind: "error", message: "The response contains no code. Reissue the code again if you need a new one." });
    }
  }

  const acknowledge = (
    <Button type="button" variant="outline" onClick={() => { setCode(null); setPanel(false); setFeedback(null); }}>I have copied it</Button>
  );
  const reveal = code && (
    <div className="space-y-2 text-sm" data-testid="shown-once">
      <p className="text-[13px] font-medium">Gift card code</p>
      <span data-testid="reissued-gift-card-code" className="block select-all break-all rounded border border-line-strong px-3 py-2">{code}</span>
      <p role="status" className="text-[13px] text-dim">This code is shown once.</p>
    </div>
  );
  return (
    <div id="reissue-code" className="space-y-3">
      {(!code || panel) && <>
          <p className="text-[13px] text-muted">The old code stops working for new uses, including in carts that already applied it. The customer can spend the remaining balance with the new code. Checkouts that already reserved gift card funds can still complete.</p>
          <Button type="button" variant="outline" disabled={busy || Boolean(code)} data-archway-action="cm.giftcard.reissue_code" onClick={() => setConfirming(true)}>{approvedRequestId ? "Finish code reissue" : "Reissue code"}</Button>
      </>}
      {code ? (
        panel ? (
          <SidePanel title="New gift card code" recordKey={id} onClose={() => setPanel(false)} footer={<div className="flex flex-wrap items-center gap-2">{acknowledge}<CopyButton value={code} label="Copy code" primary /></div>}>
            {reveal}
          </SidePanel>
        ) : <>{reveal}<CopyButton value={code} label="Copy code" />{acknowledge}</>
      ) : (
        <>
          <ConfirmDialog size="wide" open={confirming} onOpenChange={setConfirming} busy={busy}
            title="Replace the gift card code?"
            description="The old code stops working for new uses, including in carts. Checkouts that already reserved funds can still complete. Copy the new code when it appears. You will only see it once."
            confirmLabel={approvedRequestId ? "Finish code reissue" : "Reissue code"}
            onConfirm={() => { setConfirming(false); void reissue(); }}>
            <dl className="space-y-3 px-4 py-3 text-sm">
              <div className="flex justify-between gap-3"><dt className="text-muted">Card</dt><dd>{ending ? `Ending ${ending}` : "Not known"}</dd></div>
              <div className="flex justify-between gap-3"><dt className="text-muted">Remaining balance</dt><dd>{balance === "—" ? "Not known" : balance}</dd></div>
            </dl>
          </ConfirmDialog>
          <GovernedFeedback feedback={feedback} onStartOver={startOver} />
        </>
      )}
    </div>
  );
}
