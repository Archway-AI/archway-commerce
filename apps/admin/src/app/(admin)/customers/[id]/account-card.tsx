"use client";

// The customer's online account: whether they have one, and a way to send them an invitation to set it up.

import { useRouter } from "next/navigation";
import { useState, useTransition, type FormEvent } from "react";
import { Card } from "../../../../components/ui.tsx";
import { GovernedFeedback, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { accountStatus, mapApiErrors, relativeDate } from "../../../../lib/customer-form-helpers.ts";
import { Badge, Dialog, DialogActions, ErrorList, TextAreaField, TextField, adminWrite, btnPrimary, btnSecondary, useNow } from "../customer-ui.tsx";

const NO_SENDER = "The invitation was recorded, but no email sender is set up, so no email was sent.";

export function AccountCard({
  storeName,
  customerId,
  state,
  accountInvitedAt,
  email,
  timeZone,
}: {
  storeName?: string;
  customerId: string;
  state: "DISABLED" | "INVITED" | "ENABLED" | "DECLINED";
  accountInvitedAt: string | null;
  email: string;
  timeZone?: string | undefined;
}) {
  const router = useRouter();
  const now = useNow();
  const [open, setOpen] = useState(false);
  const [subject, setSubject] = useState("");
  const [message, setMessage] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [sending, setSending] = useState(false);
  const [refreshing, refresh] = useTransition();

  const status = accountStatus(state);
  const invited = state === "INVITED" && accountInvitedAt && now ? relativeDate(accountInvitedAt, now, timeZone) : "";

  function close() {
    setOpen(false);
    setErrors([]);
  }

  async function send(e: FormEvent) {
    e.preventDefault();
    if (sending) return;
    setErrors([]);
    setSending(true);
    const trimmedSubject = subject.trim();
    const trimmedMessage = message.trim();
    const body = trimmedSubject || trimmedMessage ? { email: { ...(trimmedSubject ? { subject: trimmedSubject } : {}), ...(trimmedMessage ? { customMessage: trimmedMessage } : {}) } } : {};
    const outcome = await adminWrite(`/customers/${customerId}/send-invite`, "POST", body);
    setSending(false);

    if (outcome.kind === "ok") {
      const invite = outcome.data?.invite as { emailStatus?: string; emailQueued?: boolean } | undefined;
      if (invite?.emailStatus === "queued" && invite.emailQueued) {
        setFeedback({ kind: "ok", message: `Invitation queued for ${email}.` });
      } else if (invite?.emailStatus === "not_configured") {
        setFeedback({ kind: "error", message: NO_SENDER });
      } else {
        setFeedback({ kind: "unknown", message: "Email delivery could not be confirmed. Check the invitation before sending another." });
      }
      setSubject("");
      setMessage("");
      close();
      refresh(() => router.refresh());
    } else if (outcome.kind === "pending") {
      setFeedback({ kind: "pending", ...outcome.pending });
      close();
    } else if (outcome.kind === "error" && (!outcome.status || outcome.status >= 500)) {
      setErrors(["The invitation may already be queued. Check before sending another."]);
    } else if (outcome.kind === "conflict") {
      setErrors(["This customer changed since you opened it. Reload the page and try again."]);
    } else {
      const text = mapApiErrors(outcome, []).general;
      // A customer who enabled their account meanwhile cannot be invited: say so and bring the page up to date.
      if (outcome.status === 409) refresh(() => router.refresh());
      setErrors(text.length ? text : ["We couldn't send the invitation. Try again."]);
    }
  }

  return (
    <Card title="Customer account">
      <div className="space-y-3">
        <GovernedFeedback feedback={feedback} />
        <div className="flex flex-wrap items-center gap-2">
          <Badge label={status.label} tone={status.tone} />
          {invited && <span className="text-xs text-muted">Invited {invited}</span>}
        </div>
        <p className="text-sm text-muted">{status.text}</p>
        {state !== "ENABLED" && (
          <button type="button" className={btnSecondary} disabled={refreshing} onClick={() => setOpen(true)}>
            {state === "INVITED" ? "Resend account invite" : "Send account invite"}
          </button>
        )}
      </div>

      {open && (
        <Dialog title="Send account invite" onClose={close}>
          <form onSubmit={send} className="space-y-4">
            <p className="text-sm">Send an invitation for the {storeName ? `${storeName} ` : ""}customer account.</p>
            <label className="block text-sm">To
              <input className="mt-1 w-full rounded border border-line bg-surface p-2" readOnly value={email ?? ""} />
            </label>
            <ErrorList messages={errors} />
            <TextField label="Subject (optional)" value={subject} onChange={setSubject} maxLength={200} hint="Leave empty to use the standard subject." autoComplete="off" />
            <TextAreaField label="Message (optional)" value={message} onChange={setMessage} maxLength={5000} rows={5} hint="Added to the invitation email." />
            <DialogActions>
              <button type="button" className={btnSecondary} onClick={close}>
                Cancel
              </button>
              <button type="submit" className={btnPrimary} disabled={sending}>
                {sending ? "Sending…" : "Send invite"}
              </button>
            </DialogActions>
          </form>
        </Dialog>
      )}
    </Card>
  );
}
