"use client";

import { CopyCheckoutUrlButton } from "./copy-checkout-url.tsx";
import { TitleSlot } from "../../../../components/frame-page.tsx";
import { LeaveGuard } from "../../../../components/save-bar.tsx";
import { useRouter } from "next/navigation";
import { useState } from "react";
import Link from "next/link";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_QUIET, BUTTON_SECONDARY } from "../../../../components/page.tsx";

export function AbandonedOpsCard({
  checkoutId,
  cartRecoveryUrl,
  initialNote,
  initialArchived,
  orderNumber,
  principalRole,
  principalKind,
}: {
  checkoutId: string;
  cartRecoveryUrl?: string | null | undefined;
  initialNote: string | null;
  initialArchived: boolean;
  orderNumber: number | null;
  principalRole: string;
  principalKind: string;
}) {
  const router = useRouter();
  const [note, setNote] = useState(initialNote ?? "");
  const [savedNote, setSavedNote] = useState(initialNote ?? "");
  const [archived, setArchived] = useState(initialArchived);
  const [busy, setBusy] = useState<"note" | "archive" | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  const canWrite = principalKind !== "agent" && (principalRole === "owner" || principalRole === "staff");
  const dirty = note.trim() !== savedNote.trim();

  async function saveNote(nextValue: string | null) {
    if (!canWrite || busy) return;
    setBusy("note");
    setFeedback(null);
    try {
      const res = await callAdminApi<{ staffNote: string | null }>(
        `/abandoned-checkouts/${encodeURIComponent(checkoutId)}/note`,
        {
          method: "PATCH",
          body: { staffNote: nextValue },
          idempotencyKey: `ui-abandoned-note-${checkoutId}-${crypto.randomUUID()}`,
        },
      );
      if (res.pending) {
        setFeedback({ kind: "pending", ...res.pending });
      } else if (!res.ok) {
        setFeedback({ kind: "error", message: res.error ?? "Could not save note." });
      } else {
        const persisted = res.data?.staffNote ?? "";
        setNote(persisted);
        setSavedNote(persisted);
        setFeedback({ kind: "ok", message: persisted ? "Staff note saved." : "Staff note cleared." });
        router.refresh();
      }
    } finally {
      setBusy(null);
    }
  }

  async function toggleArchive() {
    if (!canWrite || busy) return;
    const nextArchived = !archived;
    setBusy("archive");
    setFeedback(null);
    try {
      const res = await callAdminApi<{ updated: number; archived: boolean; ids: string[] }>(
        "/abandoned-checkouts/bulk-archive",
        {
          method: "POST",
          body: { ids: [checkoutId], archived: nextArchived },
          idempotencyKey: `ui-abandoned-archive-${checkoutId}-${crypto.randomUUID()}`,
        },
      );
      if (res.pending) {
        setFeedback({ kind: "pending", ...res.pending });
      } else if (!res.ok) {
        setFeedback({ kind: "error", message: res.error ?? "Could not update archive status." });
      } else if (res.data?.updated !== 1 || res.data.ids?.[0] !== checkoutId || res.data.archived !== nextArchived) {
        setFeedback({ kind: "error", message: "The archive change was not confirmed. Reload this checkout to check its status." });
      } else {
        setArchived(res.data.archived);
        setFeedback({
          kind: "ok",
          message: nextArchived ? "Checkout archived." : "Checkout restored from archive.",
        });
        router.refresh();
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <section
      className="space-y-3 rounded-[var(--radius-lg)] border border-line bg-surface p-4"
      aria-labelledby="abandoned-staff-note-heading"
    >
      <div className="-mx-4 -mt-4 flex items-center justify-between gap-2 border-b border-line px-4 py-3">
        <h2 id="abandoned-staff-note-heading" className="text-sm font-medium text-fg">
          Staff note
        </h2>
        <LeaveGuard dirty={dirty} />
        <TitleSlot>
        {cartRecoveryUrl && <CopyCheckoutUrlButton url={cartRecoveryUrl} />}
        <button
          type="button"
          onClick={() => void toggleArchive()}
          disabled={!canWrite || busy !== null}
          className={BUTTON_SECONDARY}
          data-testid="abandoned-archive-toggle"
        >
          {archived ? (
            <>

              {busy === "archive" ? "Restoring…" : "Unarchive"}
            </>
          ) : (
            <>

              {busy === "archive" ? "Archiving…" : "Archive"}
            </>
          )}
        </button>
        {orderNumber !== null
          ? <Link className={BUTTON_SECONDARY} href={`/orders/${orderNumber}`}>Open order</Link>
          : principalRole !== "agent" && (archived
            ? <button type="button" disabled className={BUTTON_SECONDARY}>Create checkout link</button>
            : <Link className={BUTTON_PRIMARY} href="/checkout-links/new" data-archway-action="checkout_links.create">Create checkout link</Link>)}
        </TitleSlot>
      </div>

      <div>
        <label htmlFor="abandoned-staff-note" className="mb-1 block text-[13px] font-medium text-fg">
          Internal note
        </label>
        <textarea
          id="abandoned-staff-note"
          rows={2}
          maxLength={2000}
          value={note}
          disabled={!canWrite || busy !== null}
          placeholder="Add follow-up context for staff…"
          onChange={(e) => setNote(e.target.value)}
          className="w-full rounded-[var(--radius-sm)] border border-line bg-surface px-2.5 py-2 text-sm text-fg placeholder:text-muted focus:border-fg focus:outline-none disabled:opacity-60"
        />
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] text-muted">{note.length}/2000</span>
          <div className="order-first flex flex-row-reverse items-center gap-2">
            {savedNote && (
              <button
                type="button"
                disabled={!canWrite || busy !== null}
                onClick={() => void saveNote(null)}
                className={BUTTON_QUIET}
              >
                Clear
              </button>
            )}
            <button
              type="button"
              disabled={!canWrite || busy !== null || !dirty}
              onClick={() => void saveNote(note.trim() || null)}
              className={BUTTON_SECONDARY}
              data-testid="abandoned-note-save"
            >
              {busy === "note" ? "Saving…" : "Save note"}
            </button>
          </div>
        </div>
      </div>

      {!canWrite && (
        <p className="text-xs text-muted">Only an owner or staff member can edit notes or archive checkouts.</p>
      )}

      {feedback && <GovernedFeedback feedback={feedback} />}
    </section>
  );
}
