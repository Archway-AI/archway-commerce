"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, Eye, History, RotateCcw, Send } from "lucide-react";
import { callAdminApi } from "../../../../../components/governed-notice.tsx";
import { ConfirmDialog } from "../../../../../components/ui/dialog.tsx";
import { unknownOutcomeMessage } from "../../../../../lib/settings-write.ts";
import { Page } from "../../../../../components/page.tsx";
import { Card, StatusBadge } from "../../../../../components/ui.tsx";
import type {
  NotificationCopy,
  NotificationCopyField,
  NotificationDetailResponse,
  NotificationPreviewResponse,
  NotificationTestEmailResponse,
  NotificationVersion,
  NotificationView,
} from "../../../../../lib/engine-types.ts";
import {
  formatRelativeDate,
  hasUnsavedChanges,
  liquidTagForVariable,
} from "../../../../../lib/notifications.ts";

// Structured copy as the inputs hold it: "" is the default wording.
type CopyDraft = Record<NotificationCopyField, string>;
const COPY_LABELS: Record<NotificationCopyField, { label: string; help: string; max: number }> = {
  heading: { label: "Heading", help: "Plain text.", max: 150 },
  introText: { label: "Opening line", help: "Plain text. You may use {{ name }}, {{ customer.first_name }} and {{ shop.name }}.", max: 1000 },
  ctaLabel: { label: "Button label", help: "Plain text.", max: 60 },
  footerText: { label: "Closing line", help: "Plain text, added at the end of the email.", max: 500 },
};
// One empty list for every render, so the preview callback that depends on it stays the same.
const NO_COPY_FIELDS: NotificationCopyField[] = [];
const copyDraft = (copy: NotificationCopy | undefined): CopyDraft => ({
  heading: copy?.heading ?? "", introText: copy?.introText ?? "", ctaLabel: copy?.ctaLabel ?? "", footerText: copy?.footerText ?? "",
});

type Feedback =
  | { kind: "ok"; message: string }
  | { kind: "pending"; requestId: string }
  | { kind: "conflict"; message: string }
  | { kind: "error"; message: string };

export function NotificationEditor({
  initialDetail,
  initialPreview,
}: {
  initialDetail: NotificationDetailResponse;
  initialPreview: NotificationPreviewResponse | null;
}) {
  const router = useRouter();
  const [saved, setSaved] = useState<NotificationView>(initialDetail.notification);
  const [versions, setVersions] = useState<NotificationVersion[]>(initialDetail.versions);
  const [opsNotices, setOpsNotices] = useState(initialDetail.opsNotices);
  const [staffTestAddress] = useState<string | null>(initialDetail.staffTestAddress);

  const [subject, setSubject] = useState(initialDetail.notification.subject);
  const [body, setBody] = useState(initialDetail.notification.body);
  const [enabled, setEnabled] = useState(initialDetail.notification.enabled);
  const [copy, setCopy] = useState<CopyDraft>(copyDraft(initialDetail.notification.copy));

  const [sample, setSample] = useState({ subject, body, copy: JSON.stringify(copy), preview: initialPreview });
  const preview = sample.subject === subject && sample.body === body && sample.copy === JSON.stringify(copy) ? sample.preview : undefined;
  const [previewMode, setPreviewMode] = useState<"html" | "text">("html");
  const [previewBusy, setPreviewBusy] = useState(false);
  const previewRequest = useRef(0);

  const [busy, setBusy] = useState<"save" | "revert" | "test" | null>(null);
  const [confirmRevert, setConfirmRevert] = useState(false);
  const [versionToLoad, setVersionToLoad] = useState<NotificationVersion | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  const bodyRef = useRef<HTMLTextAreaElement | null>(null);
  const copyFields = saved.copyFields ?? NO_COPY_FIELDS;
  const copyDirty = JSON.stringify(copy) !== JSON.stringify(copyDraft(saved.copy));
  const dirty = hasUnsavedChanges(saved, { subject, body, enabled }) || copyDirty;
  // The body is sent only when the shop may change it (custom email content is off, so the engine refuses a body).
  const editable = saved.bodyEditable;
  // The copy pieces this email has; an empty one is null (the default wording).
  const copyBody = useCallback((draft: CopyDraft) => Object.fromEntries(copyFields.map((f) => [f, draft[f].trim() || null])), [copyFields]);
  const draftOf = (draftSubject: string, draftBody: string) => ({ ...(editable ? { subject: draftSubject, body: draftBody } : { subject: draftSubject }), ...copyBody(copy) });

  const refreshPreview = useCallback(
    async (draftSubject: string, draftBody: string, draftCopy: CopyDraft) => {
      const request = ++previewRequest.current;
      setPreviewBusy(true);
      const res = await callAdminApi<NotificationPreviewResponse>(
        `/notifications/${encodeURIComponent(saved.handle)}/preview`,
        { method: "POST", body: { ...(editable ? { subject: draftSubject, body: draftBody } : { subject: draftSubject }), ...copyBody(draftCopy) } },
      ).catch(() => null);
      if (request !== previewRequest.current) return;
      setSample({ subject: draftSubject, body: draftBody, copy: JSON.stringify(draftCopy), preview: res?.ok ? res.data : null });
      setPreviewBusy(false);
    },
    [saved.handle, editable, copyBody],
  );

  // Debounced live preview as merchant edits the subject, the body or the copy.
  useEffect(() => {
    const timer = setTimeout(() => {
      void refreshPreview(subject, body, copy);
    }, 350);
    return () => clearTimeout(timer);
  }, [subject, body, copy, refreshPreview]);

  async function reloadLatest() {
    const res = await callAdminApi<NotificationDetailResponse>(
      `/notifications/${encodeURIComponent(saved.handle)}`,
    ).catch(() => null);
    if (res?.ok && res.data) {
      setFeedback(current => current?.kind === "conflict" ? null : current);
      setSaved(res.data.notification);
      setVersions(res.data.versions);
      setOpsNotices(res.data.opsNotices);
      setSubject(res.data.notification.subject);
      setBody(res.data.notification.body);
      setEnabled(res.data.notification.enabled);
      setCopy(copyDraft(res.data.notification.copy));
    } else {
      setFeedback({ kind: "error", message: "Could not load the latest template. Reload the page to check your changes." });
    }
    router.refresh();
  }

  function handleDiscard() {
    setSubject(saved.subject);
    setBody(saved.body);
    setEnabled(saved.enabled);
    setCopy(copyDraft(saved.copy));
    setFeedback(null);
  }

  async function handleSave() {
    setFeedback(null);
    setBusy("save");
    try {
      const payload: Record<string, unknown> = { ...draftOf(subject, body), expectedVersion: saved.version };
      if (saved.canDisable) payload.enabled = enabled;

      const res = await callAdminApi<{ notification: NotificationView }>(
        `/notifications/${encodeURIComponent(saved.handle)}`,
        { method: "PATCH", body: payload },
      );

      if (res.pending) {
        setFeedback({ kind: "pending", requestId: res.pending.requestId });
      } else if (res.status === 409) {
        setFeedback({ kind: "conflict", message: "This item changed since you opened it" });
      } else if (!res.ok) {
        setFeedback({ kind: "error", message: res.error ?? "Changes could not be saved." });
      } else if (res.data?.notification) {
        setSaved(res.data.notification);
        setSubject(res.data.notification.subject);
        setBody(res.data.notification.body);
        setEnabled(res.data.notification.enabled);
        setCopy(copyDraft(res.data.notification.copy));
        setFeedback({ kind: "ok", message: "Notification template saved." });
        await reloadLatest();
      }
    } catch {
      setFeedback({ kind: "error", message: unknownOutcomeMessage(false) });
    } finally {
      setBusy(null);
    }
  }

  async function handleRevert() {
    setConfirmRevert(false);
    setFeedback(null);
    setBusy("revert");
    try {
      const res = await callAdminApi<{ notification: NotificationView }>(
        `/notifications/${encodeURIComponent(saved.handle)}/revert`,
        { method: "POST", body: { expectedVersion: saved.version } },
      );

      if (res.pending) {
        setFeedback({ kind: "pending", requestId: res.pending.requestId });
      } else if (res.status === 409) {
        setFeedback({ kind: "conflict", message: "This item changed since you opened it" });
      } else if (!res.ok) {
        setFeedback({ kind: "error", message: res.error ?? "Could not revert notification." });
      } else if (res.data?.notification) {
        setSaved(res.data.notification);
        setSubject(res.data.notification.subject);
        setBody(res.data.notification.body);
        setEnabled(res.data.notification.enabled);
        setCopy(copyDraft(res.data.notification.copy));
        setFeedback({ kind: "ok", message: "Reverted to the default template." });
        await reloadLatest();
      }
    } catch {
      setFeedback({ kind: "error", message: unknownOutcomeMessage(false) });
    } finally {
      setBusy(null);
    }
  }

  async function handleSendTestEmail() {
    setFeedback(null);
    setBusy("test");
    try {
      const res = await callAdminApi<NotificationTestEmailResponse>(
        `/notifications/${encodeURIComponent(saved.handle)}/test-email`,
        { method: "POST", body: draftOf(subject, body) },
      );
      if (res.pending) {
        setFeedback({ kind: "pending", requestId: res.pending.requestId });
      } else if (!res.ok || !res.data) {
        setFeedback({ kind: "error", message: res.error ?? "Test email could not be sent." });
      } else {
        setFeedback({ kind: "ok", message: `Test email sent to ${res.data.to}.` });
      }
    } catch {
      setFeedback({ kind: "error", message: "Could not confirm delivery. Check your inbox before trying again." });
    } finally {
      setBusy(null);
    }
  }

  function insertVariable(name: string) {
    const snippet = liquidTagForVariable(name);
    const el = bodyRef.current;
    if (!el) {
      setBody((prev) => `${prev}${snippet}`);
      return;
    }
    const start = el.selectionStart ?? body.length;
    const end = el.selectionEnd ?? body.length;
    const next = `${body.slice(0, start)}${snippet}${body.slice(end)}`;
    setBody(next);
    requestAnimationFrame(() => {
      el.focus();
      const cursor = start + snippet.length;
      el.setSelectionRange(cursor, cursor);
    });
  }

  function loadVersionIntoDraft(v: NotificationVersion) {
    const next = {
      subject: v.subject ?? saved.defaultSubject,
      body: editable ? v.body ?? saved.defaultBody : body,
      enabled: saved.canDisable ? v.enabled : enabled,
    };
    const nextCopy = copyDraft(v.copy);
    const changed = hasUnsavedChanges(saved, next) || JSON.stringify(nextCopy) !== JSON.stringify(copyDraft(saved.copy));
    setSubject(next.subject);
    if (editable) setBody(next.body);
    if (saved.canDisable) setEnabled(next.enabled);
    setCopy(nextCopy);
    setFeedback({
      kind: "ok",
      message: changed ? "Loaded past version into the editor. Save to apply it." : "The editor matches the saved template.",
    });
  }

  const renderedPreview = preview?.ok ? preview : preview?.fallback ?? null;

  return (
    <div className="space-y-5">
      {/* Save or discard pending notification edits. */}
      {dirty && (
        <div
          role="region"
          aria-label="Unsaved changes"
          className="sticky top-2 z-20 flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-lg)] border border-line-strong bg-surface px-4 py-2.5 shadow-sm"
        >
          <p className="text-sm font-medium text-fg">Unsaved changes</p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleDiscard}
              disabled={busy !== null}
              className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50"
            >
              Discard
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={busy !== null}
              className="rounded-[var(--radius-sm)] bg-primary px-3.5 min-h-8 py-1 text-xs font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
            >
              {busy === "save" ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      )}

      {/* Link back to Notifications and place badges beside the title before the actions. */}
      <Page
        title={saved.title}
        breadcrumb={[{ href: "/settings/notifications/templates", label: "Email templates" }]}
        subtitle={saved.description}
        badges={<>
          {saved.customized && <StatusBadge label="Customized" tone="info" />}
          {!saved.enabled && <StatusBadge label="Disabled" tone="neutral" />}
        </>}
        secondary={[
        <div key="actions" className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void refreshPreview(subject, body, copy)}
            disabled={previewBusy}
            className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50"
          >
            <Eye className="size-3.5" aria-hidden="true" />
            {previewBusy ? "Previewing…" : "Preview"}
          </button>
          <button
            type="button"
            onClick={handleSendTestEmail}
            disabled={busy !== null || !staffTestAddress}
            title={staffTestAddress ? `Send a sample email to ${staffTestAddress}` : "Send test email"}
            className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-xs font-medium text-fg hover:bg-hover disabled:opacity-50"
          >
            <Send className="size-3.5" aria-hidden="true" />
            {busy === "test" ? "Sending…" : "Send test email"}
          </button>
          {(saved.customized || saved.customBodyKept) && (
            <button
              type="button"
              onClick={() => setConfirmRevert(true)}
              disabled={busy !== null}
              className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-danger/40 bg-surface px-3 min-h-8 py-1 text-xs font-medium text-danger hover:bg-danger/10 disabled:opacity-50"
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
              Revert to default
            </button>
          )}
        </div>,
        ]}
      />

      <ConfirmDialog
        open={confirmRevert}
        onOpenChange={setConfirmRevert}
        title="Revert to default template?"
        description={`Your custom subject${saved.customBodyKept || editable ? " and body" : ""} for ${saved.title} will be replaced with the store default. Previous versions stay in your version history.`}
        confirmLabel="Revert to default"
        danger
        busy={busy !== null}
        onConfirm={handleRevert}
      />
      {versionToLoad && versions.includes(versionToLoad) && (
        <ConfirmDialog
          open
          onOpenChange={(open) => { if (!open) setVersionToLoad(null); }}
          title="Replace unsaved changes?"
          description={`Loading version ${versionToLoad.version} of ${saved.title} will discard your unsaved edits. The saved template will stay unchanged until you save.`}
          confirmLabel="Replace unsaved edits"
          danger
          busy={busy !== null}
          onConfirm={() => {
            if (busy !== null) return;
            setVersionToLoad(null);
            loadVersionIntoDraft(versionToLoad);
          }}
        />
      )}

      {/* Feedback banners (plain language) */}
      {feedback?.kind === "ok" && (
        <div role="status" className="banner banner-ok">
          <p className="text-sm font-medium text-fg">{feedback.message}</p>
        </div>
      )}
      {feedback?.kind === "pending" && (
        <div role="status" className="banner banner-warn">
          <p className="text-sm font-medium text-fg">Needs approval from an owner</p>
          <p className="mt-0.5 text-xs text-muted">
            Your changes were submitted and will take effect once an owner approves them.
          </p>
          <Link
            href={`/approvals/${feedback.requestId}`}
            className="mt-1.5 inline-block text-xs font-medium text-fg underline underline-offset-4"
          >
            View approval request
          </Link>
        </div>
      )}
      {feedback?.kind === "conflict" && (
        <div role="alert" className="banner banner-warn flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-medium text-fg">{feedback.message}</p>
          <button
            type="button"
            onClick={() => void reloadLatest()}
            className="rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 py-1 text-xs font-medium text-fg hover:bg-hover"
          >
            Reload
          </button>
        </div>
      )}
      {feedback?.kind === "error" && (
        <div role="alert" className="banner banner-err">
          <p className="text-sm font-medium">{feedback.message}</p>
        </div>
      )}

      {/* Warn when a customized template will not pick up future store default updates. */}
      {saved.customized && (
        <div role="status" data-testid="customized-drift-warning" className="banner banner-info flex items-start gap-2.5">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-muted" aria-hidden="true" />
          <div className="text-xs">
            <p className="font-medium text-fg">Customized template</p>
            <p className="mt-0.5 text-muted">
              This template has custom edits and will not automatically receive future default updates. Use Revert to default above to restore the store default.
            </p>
          </div>
        </div>
      )}

      {/* Ops notice banner if delivery recently fell back to default */}
      {opsNotices.length > 0 && (
        <div role="status" className="banner banner-warn flex items-start gap-2.5">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
          <div className="text-xs">
            <p className="font-medium text-fg">
              Delivery fell back to the default template {formatRelativeDate(opsNotices[0]?.createdAt)}
            </p>
            <p className="mt-0.5 text-muted">
              A recent email used the default template because the custom template could not be rendered ({opsNotices[0]?.errorMessage}). {editable ? "Fix the template below or revert to default." : "Fix the subject below or revert to default."}
            </p>
          </div>
        </div>
      )}

      {/* Main editor + live preview split */}
      <div className="grid gap-5 lg:grid-cols-2">
        {/* Left: Template editor */}
        <div className="space-y-4">
          <Card title="Email template">
            <fieldset className="min-w-0 space-y-4" disabled={busy !== null}>
              {saved.canDisable && (
                <div className="flex items-center justify-between gap-3 rounded-[var(--radius-md)] border border-line bg-bg px-3.5 py-2.5">
                  <div>
                    <p className="text-sm font-medium text-fg">Send this notification</p>
                    <p className="text-xs text-muted">
                      Turn off to stop sending {saved.title.toLowerCase()} emails automatically.
                    </p>
                  </div>
                  <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-fg">
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={(e) => setEnabled(e.target.checked)}
                      className="size-4 accent-primary"
                    />
                    {enabled ? "Enabled" : "Disabled"}
                  </label>
                </div>
              )}

              <div>
                <label htmlFor="notification-subject" className="mb-1 block text-xs font-medium text-fg">
                  Email subject
                </label>
                <input
                  id="notification-subject"
                  type="text"
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 font-mono text-sm text-fg"
                />
              </div>

              {copyFields.length > 0 && (
                <div className="space-y-3" data-testid="notification-copy">
                  <p className="text-xs text-muted">Change the wording of the default email. Leave a field empty to keep the default text shown in it.</p>
                  {saved.lockedCopyFields?.includes("introText") ? (
                    <p className="text-xs text-muted">The opening line shows values from the email, such as an amount, so it keeps its default wording.</p>
                  ) : null}
                  {copyFields.map((field) => (
                    <div key={field}>
                      <label htmlFor={`notification-copy-${field}`} className="mb-1 block text-xs font-medium text-fg">{COPY_LABELS[field].label}</label>
                      {field === "introText" || field === "footerText" ? (
                        <textarea id={`notification-copy-${field}`} rows={3} maxLength={COPY_LABELS[field].max} value={copy[field]} placeholder={saved.defaultCopy?.[field] ?? ""} onChange={(e) => setCopy((c) => ({ ...c, [field]: e.target.value }))} className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg" />
                      ) : (
                        <input id={`notification-copy-${field}`} type="text" maxLength={COPY_LABELS[field].max} value={copy[field]} placeholder={saved.defaultCopy?.[field] ?? ""} onChange={(e) => setCopy((c) => ({ ...c, [field]: e.target.value }))} className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg" />
                      )}
                      <p className="mt-1 text-xs text-muted">{COPY_LABELS[field].help}</p>
                    </div>
                  ))}
                </div>
              )}

              <div>
                <label htmlFor="notification-body" className="mb-1 block text-xs font-medium text-fg">
                  Email body (HTML with Liquid)
                </label>
                {!editable && (
                  <p className="mb-1.5 text-xs text-muted" data-testid="notification-body-readonly">
                    Editing the email content is not available yet. This email uses the default template.
                    {saved.customBodyKept ? " A custom body saved earlier is kept but not sent." : ""}
                  </p>
                )}
                <textarea
                  ref={bodyRef}
                  id="notification-body"
                  rows={18}
                  value={body}
                  readOnly={!editable}
                  aria-readonly={!editable}
                  onChange={(e) => { if (editable) setBody(e.target.value); }}
                  spellCheck={false}
                  className={`w-full rounded-[var(--radius-sm)] border border-line-strong p-3 font-mono text-xs leading-relaxed text-fg ${editable ? "bg-bg" : "bg-surface-strong text-muted"}`}
                />
              </div>

              {saved.topic === null && (
                <p className="text-xs text-muted">
                  This notification is not sent automatically yet. You can edit it, preview it and send yourself a test.
                </p>
              )}

              {staffTestAddress ? (
                <p className="text-xs text-muted">
                  Test emails go to <span className="font-medium text-fg">{staffTestAddress}</span>.
                </p>
              ) : (
                <p className="text-xs text-muted">To send a test, use a staff key named with your staff email address.</p>
              )}
            </fieldset>
          </Card>

          {editable && <Card title="Available variables" description="Click a variable to insert it into the email body.">
            <div className="flex flex-wrap gap-1.5">
              {saved.variables.map((v) => (
                <button
                  key={v.name}
                  type="button"
                  disabled={busy !== null}
                  onClick={() => insertVariable(v.name)}
                  title={v.description}
                  className="rounded-[var(--radius-sm)] border border-line bg-bg px-2 py-1 font-mono text-xs text-fg hover:border-line-strong hover:bg-hover"
                >
                  {v.name}
                </button>
              ))}
            </div>
          </Card>}
        </div>

        {/* Right: Live preview against a sample order */}
        <div className="space-y-4">
          <Card
            title="Live preview"
            description="Rendered against a sample order."
            actions={
              <div className="flex items-center gap-1 rounded-[var(--radius-md)] border border-line bg-bg p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setPreviewMode("html")}
                  className={`rounded px-2 py-0.5 font-medium ${
                    previewMode === "html" ? "bg-surface-strong text-fg" : "text-muted hover:text-fg"
                  }`}
                >
                  HTML
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewMode("text")}
                  className={`rounded px-2 py-0.5 font-medium ${
                    previewMode === "text" ? "bg-surface-strong text-fg" : "text-muted hover:text-fg"
                  }`}
                >
                  Plain text
                </button>
              </div>
            }
          >
            <div className="space-y-3">
              {preview && !preview.ok && (
                <div role="alert" className="banner banner-err text-xs">
                  <p className="font-medium">Template error — delivery would fall back to default</p>
                  <p className="mt-0.5">{preview.error}</p>
                </div>
              )}

              {renderedPreview ? (
                <>
                  <div className="rounded-[var(--radius-md)] border border-line bg-bg px-3 py-2 text-xs">
                    <span className="font-medium text-muted">Subject: </span>
                    <span className="font-medium text-fg">{renderedPreview.subject}</span>
                  </div>

                  {previewMode === "html" ? (
                    <iframe
                      title={`${saved.title} email preview`}
                      sandbox=""
                      srcDoc={renderedPreview.html}
                      className="h-[480px] w-full rounded-[var(--radius-md)] border border-line bg-white"
                    />
                  ) : (
                    <pre className="h-[480px] overflow-auto whitespace-pre-wrap rounded-[var(--radius-md)] border border-line bg-bg p-3 font-mono text-xs text-fg">
                      {renderedPreview.text}
                    </pre>
                  )}
                </>
              ) : (
                <p className="py-12 text-center text-xs text-muted">{preview === undefined ? "Updating preview…" : "Preview unavailable."}</p>
              )}
            </div>
          </Card>

          {/* Version history */}
          <Card title="Version history" description="Past edits and reverts for this notification.">
            {versions.length === 0 ? (
              <div className="flex items-center gap-2 text-xs text-muted">
                <History className="size-4" aria-hidden="true" />
                <span>Using the store default template. No edits recorded yet.</span>
              </div>
            ) : (
              <ul className="divide-y divide-line text-xs">
                {versions.map((v) => (
                  <li key={v.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5 first:pt-0 last:pb-0">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <StatusBadge
                          label={v.action === "revert" ? "Reverted to default" : "Edited"}
                          tone={v.action === "revert" ? "neutral" : "info"}
                        />
                        <span className="text-muted">{formatRelativeDate(v.createdAt)}</span>
                      </div>
                      {v.changedBy && <p className="mt-1 text-muted">By {v.changedBy}</p>}
                    </div>
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => dirty ? setVersionToLoad(v) : loadVersionIntoDraft(v)}
                      className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1 text-xs font-medium text-fg hover:bg-hover"
                    >
                      Load into editor
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
