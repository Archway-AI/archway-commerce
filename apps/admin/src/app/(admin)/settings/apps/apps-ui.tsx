"use client";

// Small client pieces the Apps screens share: one request helper that turns the engine's answers into plain notices, the notice itself,
// a confirm dialog, and the two ways a secret is shown (once after a change, or on request for an owner).
import { useState, type ReactNode } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../../components/ui/dialog.tsx";
import { Eye, EyeOff } from "lucide-react";
import { callAdminApi } from "../../../../components/governed-notice.tsx";
import { CopyButton, ShownOnce } from "../../../../components/shown-once.tsx";
import { plainError } from "../../../../lib/apps.ts";
import { unknownOutcomeMessage } from "../../../../lib/settings-write.ts";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";

// ---- requests and notices -------------------------------------------------------------------------------------------------

export type Notice =
  | { kind: "ok"; message: string }
  | { kind: "error"; message: string }
  | { kind: "pending" }
  | { kind: "conflict" };

export type AppRequestResult<T> = { ok: true; data: T } | { ok: false; notice: Notice };

/** One call to the admin API. A write that waits for approval, a stale version and a failure each come back as a notice. */
export async function appRequest<T>(path: string, options: { method?: string; body?: unknown } = {}): Promise<AppRequestResult<T>> {
  let res: Awaited<ReturnType<typeof callAdminApi<T>>>;
  try {
    res = await callAdminApi<T>(path, options);
  } catch {
    // A write whose answer is lost may have been applied, so it never says it failed. A read has nothing to apply.
    const isWrite = (options.method ?? "GET").toUpperCase() !== "GET";
    return { ok: false, notice: { kind: "error", message: isWrite ? unknownOutcomeMessage(false) : "The admin could not be reached. Check your connection and try again." } };
  }
  if (res.pending) return { ok: false, notice: { kind: "pending" } };
  if (!res.ok || res.data === null) {
    if (res.status === 409 && /changed since/i.test(res.error ?? "")) return { ok: false, notice: { kind: "conflict" } };
    return { ok: false, notice: { kind: "error", message: plainError(res.status, res.error) } };
  }
  return { ok: true, data: res.data };
}

export function NoticeBanner({ notice }: { notice: Notice | null }) {
  if (!notice) return null;
  if (notice.kind === "ok") {
    return (
      <div role="status" className="banner banner-ok">
        <p className="font-medium text-fg">{notice.message}</p>
      </div>
    );
  }
  if (notice.kind === "pending") {
    return (
      <div role="status" className="banner banner-warn">
        <p className="font-medium text-fg">Needs approval from an owner</p>
        <p className="mt-0.5 text-xs text-muted">Nothing has changed yet. An owner can approve this under Approvals.</p>
      </div>
    );
  }
  if (notice.kind === "conflict") {
    return (
      <div role="alert" className="banner banner-warn flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium text-fg">This item changed since you opened it.</p>
        {/* A full reload, so a form that holds the old values starts again from what is saved. */}
        <button type="button" className={BUTTON_SECONDARY} onClick={() => window.location.reload()}>
          Reload
        </button>
      </div>
    );
  }
  return (
    <div role="alert" className="banner banner-err">
      <p className="font-medium">{notice.message}</p>
    </div>
  );
}

// ---- confirm dialog -------------------------------------------------------------------------------------------------------

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  busy,
  destructive = false,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  busy: boolean;
  destructive?: boolean;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={next => { if (!busy) onOpenChange(next); }}>
      <DialogContent role="alertdialog" showClose={false} onPointerDownOutside={event => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription asChild><div>{description}</div></DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <button type="button" onClick={() => onOpenChange(false)} className={BUTTON_SECONDARY} disabled={busy}>Cancel</button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className={destructive ? "inline-flex items-center rounded-[var(--radius-sm)] bg-danger px-3.5 min-h-8 py-1 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50" : BUTTON_PRIMARY}
          >
            {busy ? "Working…" : confirmLabel}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---- secrets --------------------------------------------------------------------------------------------------------------

export { CopyButton, ShownOnce };

/** The client secret. The owner can read it again, so it stays hidden until asked for and is fetched at that moment. */
export function ClientSecretReveal({ appId, refreshKey }: { appId: string; refreshKey: number }) {
  const [state, setState] = useState<{ forKey: number; value: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  // A rotated secret makes the revealed one stale, so it is hidden again until the owner asks.
  const value = state && state.forKey === refreshKey ? state.value : null;

  async function reveal() {
    setBusy(true);
    setNotice(null);
    const res = await appRequest<{ clientSecret: string }>(`/apps/${encodeURIComponent(appId)}/secret`);
    setBusy(false);
    if (!res.ok) return setNotice(res.notice);
    setState({ forKey: refreshKey, value: res.data.clientSecret });
  }

  return (
    <div className="space-y-2">
      <NoticeBanner notice={notice} />
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 break-all rounded-[var(--radius-md)] border border-line-strong bg-bg px-3 py-2 font-mono text-xs text-fg" data-testid="client-secret">
          {value ?? "••••••••••••••••••••••••••••••••"}
        </code>
        {value ? (
          <>
            <CopyButton value={value} />
            <button type="button" className={BUTTON_SECONDARY} onClick={() => setState(null)}>
              <EyeOff className="size-3.5" aria-hidden />
              Hide
            </button>
          </>
        ) : (
          <button type="button" className={BUTTON_SECONDARY} onClick={reveal} disabled={busy}>
            <Eye className="size-3.5" aria-hidden />
            {busy ? "Loading…" : "Reveal"}
          </button>
        )}
      </div>
    </div>
  );
}

