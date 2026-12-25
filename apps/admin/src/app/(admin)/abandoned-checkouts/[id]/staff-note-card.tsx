"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Archive, ArchiveRestore } from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";

export function AbandonedOpsCard({
  checkoutId,
  initialNote,
  initialArchived,
  principalRole,
  principalKind,
}: {
  checkoutId: string;
  initialNote: string | null;
  initialArchived: boolean;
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
      const res = await callAdminApi<{ updated: number; archived: boolean }>(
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
      } else {
        setArchived(nextArchived);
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
      <div className="flex items-center justify-between gap-2">
        <h2 id="abandoned-staff-note-heading" className="text-[13px] font-semibold text-fg">
          Staff note &amp; status
        </h2>
        <button
          type="button"
          onClick={() => void toggleArchive()}
          disabled={!canWrite || busy !== null}
          className={BUTTON_SECONDARY}
          data-testid="abandoned-archive-toggle"
        >
          {archived ? (
            <>
              <ArchiveRestore className="mr-1.5 size-3.5" aria-hidden />
              {busy === "archive" ? "Restoring…" : "Unarchive"}
            </>
          ) : (
            <>
              <Archive className="mr-1.5 size-3.5" aria-hidden />
              {busy === "archive" ? "Archiving…" : "Archive"}
            </>
          )}
        </button>
      </div>

      <div>
        <label htmlFor="abandoned-staff-note" className="mb-1 block text-xs font-medium text-muted">
          Internal note
        </label>
        <textarea
          id="abandoned-staff-note"
          rows={3}
          maxLength={2000}
          value={note}
          disabled={!canWrite || busy !== null}
          placeholder="Add follow-up context for staff…"
          onChange={(e) => setNote(e.target.value)}
          className="w-full rounded-[var(--radius-sm)] border border-line bg-surface px-2.5 py-2 text-sm text-fg placeholder:text-muted focus:border-fg focus:outline-none disabled:opacity-60"
        />
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] text-muted">{note.length}/2000</span>
          <div className="flex items-center gap-2">
            {savedNote && (
              <button
                type="button"
                disabled={!canWrite || busy !== null}
                onClick={() => void saveNote(null)}
                className={BUTTON_SECONDARY}
              >
                Clear
              </button>
            )}
            <button
              type="button"
              disabled={!canWrite || busy !== null || !dirty}
              onClick={() => void saveNote(note.trim() || null)}
              className={BUTTON_PRIMARY}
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
