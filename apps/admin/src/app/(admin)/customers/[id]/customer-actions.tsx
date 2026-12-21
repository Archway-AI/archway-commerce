"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Pencil, X } from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { useRecordVersion } from "../../../../components/record-version.tsx";
import { Card } from "../../../../components/ui.tsx";
import { Badge } from "../../../../components/ui/badge.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { ConfirmDialog } from "../../../../components/ui/dialog.tsx";
import { Input, Textarea } from "../../../../components/ui/input.tsx";
import { relativeDate } from "../../../../lib/customer-form-helpers.ts";
import { useNow } from "../customer-ui.tsx";
import type { PrivacyRequestRecord } from "../customer-data.ts";

/** Editable Tags card on Customer detail (PATCH /customers/:id, cm.customer.update). */
export function CustomerTagsCard({
  customerId,
  initialTags,
  initialVersion,
}: {
  customerId: string;
  initialTags: readonly string[];
  initialVersion: number;
}) {
  const router = useRouter();
  const [tags, setTags] = useState<string[]>([...initialTags]);
  const [draft, setDraft] = useState("");
  const [version, setVersion] = useRecordVersion(initialVersion);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  async function saveTags(next: string[]) {
    setFeedback(null);
    setBusy(true);
    try {
      const res = await callAdminApi<{ version?: number }>(`/customers/${customerId}`, {
        method: "PATCH",
        body: { tags: next, expectedVersion: version },
      });
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (res.status === 409) setFeedback({ kind: "error", message: "This customer changed since you opened it. Reload and try again." });
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "Could not update tags." });
      else {
        setTags(next);
        setVersion(res.data?.version ?? version + 1);
        setFeedback({ kind: "ok", message: "Customer tags updated." });
        router.refresh();
      }
    } finally {
      setBusy(false);
    }
  }

  function addDraft(e: FormEvent) {
    e.preventDefault();
    const incoming = draft.split(",").map((t) => t.trim()).filter(Boolean);
    setDraft("");
    if (incoming.length === 0) return;
    const merged = [...tags];
    for (const t of incoming) {
      if (!merged.some((x) => x.toLowerCase() === t.toLowerCase())) merged.push(t);
    }
    void saveTags(merged);
  }

  return (
    <section className="rounded-[var(--radius-lg)] border border-line bg-surface p-4" data-testid="customer-tags-card">
      <h2 className="mb-2 text-sm font-semibold text-fg">Tags</h2>
      <form onSubmit={addDraft} className="flex gap-1.5">
        <Input
          aria-label="Add customer tag"
          value={draft}
          disabled={busy}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Add tags..."
          className="h-7 text-xs"
        />
        <Button type="submit" variant="secondary" size="sm" disabled={busy || !draft.trim()} data-archway-action="cm.customer.update">
          Add
        </Button>
      </form>
      {tags.length > 0 ? (
        <ul className="mt-2 flex flex-wrap gap-1.5">
          {tags.map((t) => (
            <li key={t}>
              <Badge variant="neutral" className="pr-1">
                <span>{t}</span>
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`Remove customer tag ${t}`}
                  onClick={() => void saveTags(tags.filter((x) => x !== t))}
                  className="rounded-full p-0.5 hover:bg-hover cursor-pointer"
                >
                  <X className="size-3" aria-hidden />
                </button>
              </Badge>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-[13px] text-muted">No tags</p>
      )}
      {feedback && <div className="mt-2"><GovernedFeedback feedback={feedback} /></div>}
    </section>
  );
}

/** Editable Notes card on Customer detail (PATCH /customers/:id, cm.customer.update). */
export function CustomerNotesCard({
  customerId,
  initialNote,
  initialVersion,
}: {
  customerId: string;
  initialNote: string | null;
  initialVersion: number;
}) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [note, setNote] = useState(initialNote ?? "");
  const [savedNote, setSavedNote] = useState(initialNote ?? "");
  const [version, setVersion] = useRecordVersion(initialVersion);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  async function save(e: FormEvent) {
    e.preventDefault();
    setFeedback(null);
    setBusy(true);
    try {
      const res = await callAdminApi<{ version?: number }>(`/customers/${customerId}`, {
        method: "PATCH",
        body: { note: note.trim() || null, expectedVersion: version },
      });
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (res.status === 409) setFeedback({ kind: "error", message: "This customer changed since you opened it. Reload and try again." });
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "Could not save note." });
      else {
        setSavedNote(note.trim());
        setVersion(res.data?.version ?? version + 1);
        setEditing(false);
        setFeedback({ kind: "ok", message: "Customer note saved." });
        router.refresh();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-[var(--radius-lg)] border border-line bg-surface p-4" data-testid="customer-notes-card">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-fg">Notes</h2>
        {!editing && (
          <button
            type="button"
            aria-label="Edit customer notes"
            onClick={() => setEditing(true)}
            className="inline-flex size-6 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg cursor-pointer"
          >
            <Pencil className="size-3.5" aria-hidden />
          </button>
        )}
      </div>
      {editing ? (
        <form onSubmit={save} className="space-y-2">
          <Textarea
            aria-label="Customer note"
            rows={3}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Add a note about this customer..."
          />
          <div className="flex justify-end gap-1.5">
            <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => { setNote(savedNote); setEditing(false); }}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={busy} data-archway-action="cm.customer.update">
              {busy ? "Saving..." : "Save"}
            </Button>
          </div>
        </form>
      ) : savedNote ? (
        <p className="whitespace-pre-wrap text-[13px] text-fg">{savedNote}</p>
      ) : (
        <p className="text-[13px] text-muted">No notes about this customer</p>
      )}
      {feedback && <div className="mt-2"><GovernedFeedback feedback={feedback} /></div>}
    </section>
  );
}

function privacyKindLabel(kind: string): string {
  if (kind === "data_request") return "Data export recorded";
  if (kind === "redact") return "Personal data erased";
  return kind.replace(/_/g, " ");
}

/** Privacy requests card: shows recorded requests (or empty state) and the governed export / redact actions. */
export function PrivacyActions({
  customerId,
  principalName,
  requests = [],
  redacted = false,
  canManagePrivacy = false,
  timeZone,
}: {
  customerId: string;
  principalName: string;
  requests?: readonly PrivacyRequestRecord[] | undefined;
  redacted?: boolean | undefined;
  canManagePrivacy?: boolean | undefined;
  timeZone?: string | undefined;
}) {
  const router = useRouter();
  const now = useNow();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [confirmRedact, setConfirmRedact] = useState(false);

  const when = (iso: string) => (now ? relativeDate(iso, now, timeZone) : "");

  async function privacyAction(kind: "data-request" | "redact") {
    setFeedback(null);
    setBusy(kind);
    try {
      const res = await callAdminApi(`/customers/${customerId}/privacy/${kind}`, {
        method: "POST",
        body: { by: principalName, reason: reason.trim() || "Requested via Commerce Admin" },
      });
      setConfirmRedact(false);
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "Privacy request failed." });
      else {
        setReason("");
        setFeedback({ kind: "ok", message: kind === "data-request" ? "Privacy data export recorded." : "Customer personal data redacted." });
        router.refresh();
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card title="Privacy requests">
      {!redacted && canManagePrivacy && (
        <ConfirmDialog
          open={confirmRedact}
          onOpenChange={setConfirmRedact}
          title="Redact customer?"
          description="Redact this customer's personal data? This cannot be undone."
          confirmLabel="Redact customer"
          danger
          busy={busy === "redact"}
          onConfirm={() => void privacyAction("redact")}
        />
      )}
      <div className="space-y-3 text-[13px]">
        <GovernedFeedback feedback={feedback} />
        {requests.length > 0 ? (
          <ul className="divide-y divide-line">
            {requests.map((q) => (
              <li key={q.id} className="py-2 first:pt-0 last:pb-0">
                <p className="font-medium text-fg">{privacyKindLabel(q.kind)}</p>
                <p className="text-xs text-muted">{[q.requestedBy, when(q.requestedAt)].filter(Boolean).join(" · ")}</p>
                {q.reason && <p className="mt-0.5 text-xs text-muted">{q.reason}</p>}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-muted">{redacted ? "Personal data erased." : "No privacy requests"}</p>
        )}
        {!redacted && canManagePrivacy && (
          <div className="space-y-2 border-t border-line pt-3">
            <label htmlFor="privacy-reason" className="block text-xs text-muted">Audit reason</label>
            <Input id="privacy-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ticket or customer request reference" />
            <div className="flex flex-wrap gap-1.5 pt-1">
              <Button data-archway-action="cm.customers.data_request" type="button" variant="secondary" size="sm" disabled={busy !== null} onClick={() => void privacyAction("data-request")}>
                {busy === "data-request" ? "Requesting..." : "Record data request"}
              </Button>
              <Button data-archway-action="cm.customers.redact" type="button" variant="destructive-outline" size="sm" disabled={busy !== null} onClick={() => setConfirmRedact(true)}>
                {busy === "redact" ? "Redacting..." : "Redact customer"}
              </Button>
            </div>
          </div>
        )}
        {!redacted && !canManagePrivacy && (
          <p className="border-t border-line pt-3 text-xs text-muted">Only an owner can record a data request or redact personal data.</p>
        )}
      </div>
    </Card>
  );
}
