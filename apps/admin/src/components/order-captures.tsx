"use client";

import { useState } from "react";
import { unknownText } from "../lib/action-outcome.ts";
import { sharedStore } from "../lib/held-request.ts";
import type { StoreSelectedItem } from "../lib/index-selection.ts";
import { callAdminApi, GovernedFeedback, type ActionFeedback } from "./governed-notice.tsx";
import { useGovernedAction } from "./use-governed-action.ts";
import { Button } from "./ui/button.tsx";
import { ConfirmDialog } from "./ui/dialog.tsx";

const prefix = (id: string) => `ui-capture-${id}`;
const name = (item: StoreSelectedItem) => `Order #${item.linkValue ?? item.id}`;

export async function captureOrder(id: string, key: string) {
  const reply = await callAdminApi<{ order?: { id: string } }>(`/orders/${encodeURIComponent(id)}/capture`, {
    method: "POST", body: {}, idempotencyKey: key,
  });
  if (reply.ok && !reply.pending && reply.data?.order?.id !== id) throw new Error("Unconfirmed payment");
  return reply;
}

export function useOrderCaptures(items: StoreSelectedItem[]) {
  const [results, setResults] = useState<{ item: StoreSelectedItem; result: ActionFeedback }[]>([]);
  const [discard, setDiscard] = useState(false);
  const watched = [...new Map([...items, ...results.map(r => r.item)].map(item => [item.id, item])).values()];
  const action = useGovernedAction(watched.map(item => ({
    keyPrefix: prefix(item.id), subject: `the capture for ${name(item)}`,
  })));

  async function capture(selected: StoreSelectedItem[]) {
    const next: typeof results = [];
    for (const item of selected) {
      const result = await action.run({
        keyPrefix: prefix(item.id), subject: "the capture", noun: "order", ok: null, feedback: false,
        call: key => captureOrder(item.id, key),
      });
      const outcome = result?.outcome;
      const feedback: ActionFeedback = outcome?.kind === "done" ? { kind: "ok", message: "Payment captured." }
        : outcome?.kind === "pending" ? { kind: "pending", ...outcome.pending }
        : outcome?.kind === "unknown" ? { kind: "unknown", message: unknownText("the capture", outcome.why, outcome.detail) }
        : { kind: "error", message: outcome?.kind === "refused" ? outcome.message : "Check the order before trying again." };
      next.push({ item, result: feedback });
    }
    setResults(previous => [...previous.filter(old => !next.some(row => row.item.id === old.item.id)), ...next]);
    return next.filter(row => row.result.kind === "unknown").map(row => row.item.id);
  }

  const uncertain = results.filter(row => row.result.kind === "unknown").map(row => row.item);
  const affected = uncertain.map(item => item.linkValue ?? item.id).join(", ");
  const warning = uncertain.length ? `Capture could not be confirmed. Check ${uncertain.length === 1 ? "order" : "orders"} ${affected} before starting over.` : null;
  const startOver = action.startOver && warning
    ? <Button type="button" variant="outline" disabled={action.busy} onClick={() => setDiscard(true)}>Start over</Button>
    : null;
  const notice = <>
    {action.feedback && (!warning || action.feedback.kind !== "unknown") && <GovernedFeedback feedback={action.feedback} onStartOver={!startOver && action.startOver ? () => setDiscard(true) : null} />}
    {discard && <ConfirmDialog open onOpenChange={setDiscard} title="Start over?"
      description="The payment may already have been captured. Check the order before discarding the saved request. A new request could charge the customer again."
      confirmLabel="Start over" danger busy={action.busy} onConfirm={() => {
        action.startOver?.();
        setResults(previous => previous.filter(row => row.result.kind !== "unknown" || sharedStore.get(prefix(row.item.id))?.locked));
        setDiscard(false);
      }} />}
    {results.length > 0 && <ul aria-label="Capture results" className="space-y-1 py-2 text-xs" aria-live="polite">
      {results.map(({ item, result }) => <li key={item.id} className="flex flex-wrap items-center gap-2">
        <strong>{name(item)}</strong>
        {result.kind === "ok" ? <span> {result.message}</span> : <GovernedFeedback feedback={result} />}
      </li>)}
    </ul>}
  </>;
  return { capture, notice, uncertain, warning, startOver };
}
