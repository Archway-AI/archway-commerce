"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import type { InvWriteResult } from "../../lib/inv/client.ts";

/** What a screen shows after a governed write, in plain language. No request ids, no policy codes. */
export type Notice =
  | { kind: "pending"; requestId: string }
  | { kind: "conflict"; message: string; onReload?: () => void }
  | { kind: "error"; message: string }
  | { kind: "ok"; message: string };

export function noticeFrom<T>(result: InvWriteResult<T>): Notice | null {
  switch (result.kind) {
    case "pending":
      return { kind: "pending", requestId: result.requestId };
    case "conflict":
      return { kind: "conflict", message: result.message };
    case "error":
      return { kind: "error", message: result.message };
    default:
      return null;
  }
}

export function NoticeBanner({ notice }: { notice: Notice | null }) {
  const router = useRouter();
  if (!notice) return null;
  if (notice.kind === "pending") {
    return (
      <div role="status" className="banner banner-warn">
        <p className="font-medium text-fg">Needs approval from an owner</p>
        <p className="mt-0.5 text-xs text-muted">Nothing has changed yet. Your change will be applied once an owner approves it.</p>
        {notice.requestId ? (
          <Link href={`/approvals/${notice.requestId}`} className="mt-1.5 inline-block text-xs font-medium text-fg underline underline-offset-4">
            View the approval request
          </Link>
        ) : null}
      </div>
    );
  }
  if (notice.kind === "conflict") {
    return (
      <div role="alert" className="banner banner-warn">
        <p className="font-medium text-fg">{notice.message}</p>
        <button type="button" onClick={notice.onReload ?? (() => router.refresh())} className="mt-1.5 text-xs font-medium text-fg underline underline-offset-4">
          Reload
        </button>
      </div>
    );
  }
  if (notice.kind === "ok") {
    return (
      <div role="status" className="banner banner-ok">
        <p className="font-medium text-fg">{notice.message}</p>
      </div>
    );
  }
  return (
    <div role="alert" className="banner banner-err">
      <p className="font-medium">{notice.message}</p>
    </div>
  );
}
