"use client";

import { useState } from "react";
import { GovernedFeedback, callAdminApi } from "../../../../components/governed-notice.tsx";
import { ShownOnce } from "../../../../components/shown-once.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { useGovernedAction } from "../../../../components/use-governed-action.ts";
import { interpretApprovalExecution, type ApprovalActionResponse } from "../../../../lib/approval-execution.ts";
import { lockedBody } from "../../../../lib/held-request.ts";

export function ReissueCode({ id, version, approvedRequestId }: { id: string; version: number; approvedRequestId: string | null }) {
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
    } else if (execution?.approval && execution.approval.status !== "executed") {
      const view = interpretApprovalExecution("execute", { ok: true, error: null, data: execution });
      setFeedback(view.feedback);
    } else {
      setFeedback({ kind: "error", message: "The response contains no code. Reissue the code again if you need a new one." });
    }
  }

  return (
    <div id="reissue-code" className="space-y-3">
      {code ? (
        <>
          <ShownOnce label="New gift card code" value={code} warning="Copy this code now. It will not be shown again." codeTestId="reissued-gift-card-code" copyLabel="Copy code" />
          <Button type="button" onClick={() => { setCode(null); setFeedback(null); }}>I have copied it</Button>
        </>
      ) : (
        <>
          <p className="text-sm text-muted">The old code stops working immediately, including in carts that already applied it. Shoppers can use the new code for the remaining balance. Checkouts that already reserved gift card funds can still complete.</p>
          <Button type="button" disabled={busy} data-archway-action="cm.giftcard.reissue_code" onClick={reissue}>{approvedRequestId ? "Finish code reissue" : "Reissue code"}</Button>
          <GovernedFeedback feedback={feedback} onStartOver={startOver} />
        </>
      )}
    </div>
  );
}
