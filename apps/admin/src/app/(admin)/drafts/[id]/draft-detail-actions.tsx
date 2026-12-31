"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { ConfirmDialog } from "../../../../components/ui/dialog.tsx";
import { draftFormFromDetail } from "../../../../lib/draft-input.ts";
import type { DraftOrderDetail } from "../../../../lib/engine-types.ts";
import { DraftOrderForm, type CustomerOption, type VariantOption } from "../new/draft-order-form.tsx";

export function DraftDetailActions({
  draft,
  options,
  customers,
  defaultCountry,
}: {
  draft: DraftOrderDetail;
  options: VariantOption[];
  customers: CustomerOption[];
  defaultCountry: string;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  if (draft.status === "completed") return null;

  async function handleDelete() {
    setFeedback(null);
    setDeleting(true);
    try {
      const res = await callAdminApi(
        `/draft-orders/${draft.id}?expectedVersion=${encodeURIComponent(String(draft.version))}`,
        {
          method: "DELETE",
          idempotencyKey: `ui-draft-delete-${draft.id}-${draft.version}`,
        },
      );
      setConfirmDelete(false);
      if (res.pending) {
        setFeedback({ kind: "pending", ...res.pending });
      } else if (!res.ok) {
        if (res.status === 409 && res.error?.toLowerCase().includes("version")) {
          setFeedback({ kind: "stale", message: res.error });
        } else {
          setFeedback({ kind: "error", message: res.error ?? "Could not delete the draft order." });
        }
      } else {
        router.push("/drafts");
        router.refresh();
      }
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="space-y-4">
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete draft ${draft.name}?`}
        description="This permanently removes the open draft order. It has not reserved any inventory."
        confirmLabel="Delete draft"
        danger
        busy={deleting}
        onConfirm={() => void handleDelete()}
      />

      <div className="flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          data-archway-action="cm.draft_order.update"
          aria-expanded={editing}
          disabled={deleting}
          onClick={() => {
            setFeedback(null);
            setEditing((on) => !on);
          }}
          className={BUTTON_SECONDARY}
        >
          {editing ? "Close editor" : "Edit draft"}
        </button>
        <button
          type="button"
          data-archway-action="cm.draft_order.delete"
          aria-haspopup="dialog"
          disabled={deleting}
          onClick={() => setConfirmDelete(true)}
          className={`${BUTTON_SECONDARY} text-danger`}
        >
          {deleting ? "Deleting…" : "Delete draft"}
        </button>
      </div>

      {feedback && <GovernedFeedback feedback={feedback} />}

      {editing && (
        <section
          aria-label="Edit draft order"
          data-testid="draft-edit-form"
          className="rounded-[var(--radius-lg)] border border-line bg-surface p-4"
        >
          <DraftOrderForm
            key={`${draft.id}-v${draft.version}`}
            options={options}
            customers={customers}
            currency={draft.currency}
            defaultCountry={defaultCountry}
            edit={{
              id: draft.id,
              version: draft.version,
              initial: draftFormFromDetail(draft, defaultCountry),
            }}
            onSaved={() => setEditing(false)}
            onCancel={() => setEditing(false)}
          />
        </section>
      )}
    </div>
  );
}
