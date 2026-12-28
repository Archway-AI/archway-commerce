"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { settingsAnswer } from "../lib/settings-write.ts";
import { APPROVER_HINT } from "../lib/format.ts";

export type ActionFeedback =
  | { kind: "ok"; message: string }
  | { kind: "pending"; requestId: string; reason: string; level?: number | undefined; notSent?: string }
  | { kind: "error"; message: string }
  /** The engine may or may not have done it (lost answer, 5xx, still running). See lib/action-outcome.ts. */
  | { kind: "unknown"; message: string }
  /** The record changed since the page was read; Reload re-reads it. */
  | { kind: "stale"; message: string };

function StaleNotice({ message }: { message: string }) {
  const router = useRouter();
  const [reloading, startReload] = useTransition();
  const [clicked, setClicked] = useState(false);
  // The notice stays until the new page has arrived: a click before then would be sent with the old version and refused again.
  if (clicked && !reloading) return <div role="status" className="banner banner-warn"><p className="font-medium text-fg">Reloaded with the latest. You can try again.</p></div>;
  return (
    <div role="alert" className="banner banner-err flex items-center justify-between gap-3">
      <p className="font-medium">{message}</p>
      <button type="button" disabled={reloading} onClick={() => { setClicked(true); startReload(() => router.refresh()); }} className="rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2.5 py-1 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50">{reloading ? "Reloading…" : "Reload"}</button>
    </div>
  );
}

/** `onStartOver`: the way out of an unknown outcome that sending again can never settle (use-governed-action.ts). Only an unknown outcome shows it. */
export function GovernedFeedback({ feedback, onStartOver, approvalTitle }: { approvalTitle?: string; feedback: ActionFeedback | null; onStartOver?: (() => void) | null }) {
  if (!feedback) return null;

  if (feedback.kind === "pending") {
    return (
      <div role="status" className="banner banner-warn">
        <p className="font-medium text-fg">{feedback.notSent ?? approvalTitle ?? "Needs approval from an owner"}</p>
        {!feedback.notSent && <p className="mt-0.5 text-xs text-muted" data-testid="approver-hint">{APPROVER_HINT}</p>}
        <Link href={`/approvals/${feedback.requestId}`} className="mt-2 inline-block text-xs font-medium text-fg underline underline-offset-4">
          View approval request
        </Link>
      </div>
    );
  }

  if (feedback.kind === "stale") return <StaleNotice message={feedback.message} />;

  if (feedback.kind === "unknown") {
    return (
      <div role="status" className="banner banner-warn" data-testid="outcome-unknown">
        <p className="font-medium text-fg">{feedback.message}</p>
        {onStartOver && (
          <button type="button" data-testid="start-over" onClick={onStartOver} className="mt-2 rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2.5 py-1 text-xs font-medium text-fg hover:bg-hover">Start over</button>
        )}
      </div>
    );
  }

  if (feedback.kind === "ok") {
    return (
      <div role="status" className="banner banner-ok">
        <p className="font-medium text-fg">{feedback.message}</p>
      </div>
    );
  }

  return (
    <div role="alert" className="banner banner-err">
      <p className="font-medium">{feedback.message}</p>
    </div>
  );
}

export async function callAdminApi<T = Record<string, unknown>>(
  path: string,
  options: { method?: string; body?: unknown; signal?: AbortSignal; idempotencyKey?: string; settingsWrite?: boolean } = {},
): Promise<{
  ok: boolean;
  status: number;
  data: T | null;
  pending: { requestId: string; reason: string; level?: number } | null;
  error: string | null;
  /** The governance request this call made or replayed (the engine's `x-governance-request` header), when it named one. */
  requestId: string | null;
}> {
  const normalized = path.startsWith("/") ? path : `/${path}`;
  const headers: Record<string, string> = {};
  const multipart = options.body instanceof FormData ? options.body : null;
  if (!multipart && options.body !== undefined) headers["content-type"] = "application/json";
  if (options.idempotencyKey) headers["idempotency-key"] = options.idempotencyKey;

  const res = await fetch(`/api/admin${normalized}`, {
    method: options.method ?? "GET",
    ...(options.signal ? { signal: options.signal } : {}),
    headers,
    ...(options.body !== undefined ? { body: multipart ?? JSON.stringify(options.body) } : {}),
  });

  const data = (options.settingsWrite ? await settingsAnswer(res) : await res.json().catch(() => null)) as (Record<string, unknown> & T) | null;
  const requestId = res.headers.get("x-governance-request");
  if (res.status === 202 && data && data.status === "pending_approval") {
    return {
      ok: true,
      status: 202,
      data,
      pending: {
        requestId: String(data.requestId ?? ""),
        reason: String(data.reason ?? "Waiting for approval"),
        ...(typeof data.level === "number" ? { level: data.level } : {}),
      },
      error: null,
      requestId,
    };
  }
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      data,
      pending: null,
      error: (typeof data?.error === "string" ? data.error : null) ?? `Request failed (${res.status})`,
      requestId,
    };
  }
  return { ok: true, status: res.status, data, pending: null, error: null, requestId };
}
