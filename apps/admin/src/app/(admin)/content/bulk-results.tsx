import { useLayoutEffect, useState } from "react";
import Link from "next/link";
import { classify, type Answer, type Outcome } from "../../../lib/action-outcome.ts";
import { fileNameFromUrl, type AdminFileItem } from "../../../lib/files-editor.ts";

type Item = { id: string; label: string };
type Result = Item & { outcome: Outcome | { kind: "skipped" } };
export type BulkResult = {
  action: "Delete files" | "Delete entries" | "Set active" | "Set draft";
  rows: Result[];
  interrupted: boolean;
};

export function selectedFiles(files: readonly AdminFileItem[], selectedIds: readonly string[]): Item[] {
  const byId = new Map(files.map((file) => [file.id, file]));
  const labels = new Set<string>();
  const duplicates = new Set<string>();
  const rows = selectedIds.map((id) => {
    const file = byId.get(id);
    if (!file) return { id, label: id };
    const name = fileNameFromUrl(file.url.split(/[?#]/)[0] ?? "") || id;
    const label = `${name} (${file.mimeType || file.kind})`;
    if (labels.has(label)) duplicates.add(label);
    labels.add(label);
    return { id, label };
  });
  return rows.map((row) => duplicates.has(row.label) ? { ...row, label: `${row.label} · ${row.id}` } : row);
}

export function fileDeleteDescription(items: readonly Item[]) {
  return `This removes file records from your library. Some files may still be in use. ${items.map((item) => item.label).join(", ")}`;
}

// A layout cleanup runs as the keyed manager leaves, before the next response
// can start another request. A later setup must never revive an older batch.
export function createBulkScope() {
  let active: symbol | null = null;
  return {
    mount() {
      const token = Symbol();
      active = token;
      return () => {
        if (active === token) active = null;
      };
    },
    async run<T extends Item>(
      action: BulkResult["action"],
      items: readonly T[],
      send: (item: T) => Promise<Answer>,
      finish: (result: BulkResult) => void,
    ) {
      const token = active;
      if (token === null) return;
      const current = () => token === active;
      const result = await collectResults(action, items, send, current);
      if (current()) finish(result);
    },
  };
}

export function useBulkScope() {
  const [scope] = useState(createBulkScope);
  useLayoutEffect(scope.mount, [scope]);
  return scope;
}

export async function collectResults<T extends Item>(
  action: BulkResult["action"],
  items: readonly T[],
  send: (item: T) => Promise<Answer>,
  current: () => boolean = () => true,
): Promise<BulkResult> {
  const rows: Result[] = [];
  let interrupted = false;
  for (const item of items) {
    const { id, label } = item;
    if (interrupted || !current()) {
      interrupted = true;
      rows.push({ id, label, outcome: { kind: "skipped" } });
      continue;
    }
    let answer: Answer;
    try {
      answer = await send(item);
    } catch {
      interrupted = true;
      rows.push({ id, label, outcome: classify(null) });
      continue;
    }
    // An accepted request without a recognized pending response does not confirm completion.
    const outcome = answer.status === 202 && !answer.pending ? classify(null) : classify(answer);
    if (outcome.kind === "pending") {
      const requestId = (answer.data as { requestId?: unknown } | null)?.requestId;
      if (typeof requestId !== "string" || requestId !== outcome.pending.requestId) {
        outcome.pending = { ...outcome.pending, requestId: "" };
      }
    }
    rows.push({ id, label, outcome });
  }
  return { action, rows, interrupted };
}

const labels = {
  done: "Completed",
  pending: "Awaiting owner approval",
  refused: "Failed",
  stale: "Changed since last load",
  unknown: "Unconfirmed",
  skipped: "Not attempted",
} as const;

export function BulkResults({ result }: { result: BulkResult | null }) {
  if (!result || !result.rows.length) return null;
  const counts = { done: 0, pending: 0, refused: 0, stale: 0, unknown: 0, skipped: 0 };
  for (const row of result.rows) counts[row.outcome.kind]++;
  const failed = counts.refused + counts.stale > 0;
  const tone = failed ? "banner-err" : counts.pending || counts.unknown ? "banner-warn" : "banner-ok";
  return (
    <section className={`banner ${tone}`} aria-label="Last bulk action">
      <div role={failed ? "alert" : "status"}>
        <p className="font-medium text-fg">Last action · {result.action}</p>
        <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
          {Object.entries(counts).map(([kind, count]) => count > 0 && (
            <span key={kind}>{labels[kind as keyof typeof labels]} {count}</span>
          ))}
        </p>
        {(counts.unknown > 0 || counts.stale > 0) && <p>Reload and check the affected items before trying again.</p>}
      </div>
      <ul className="mt-2 max-h-60 divide-y divide-line overflow-auto text-sm">
        {result.rows.map(({ id, label, outcome }) => {
          const requestId = outcome.kind === "pending" ? outcome.pending.requestId : "";
          return (
            <li key={id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-1 [overflow-wrap:anywhere]">
              <span className="font-medium text-fg">{label}</span>
              <span>{labels[outcome.kind]}</span>
              {outcome.kind === "refused" && <span>{outcome.message}</span>}
              {/^[A-Za-z0-9_-]+$/.test(requestId) && (
                <Link href={`/approvals/${requestId}`} prefetch={false} className="font-medium text-fg underline underline-offset-4">
                  View approval request<span className="sr-only"> for {label}</span>
                </Link>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
