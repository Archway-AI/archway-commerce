"use client";

import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { Disclosure, SidePanel } from "@archwayai/ui/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { SaveBar } from "../../../../../components/save-bar.tsx";
import { useConfirmedWrite } from "../../../../../components/use-confirmed-write.ts";
import { AlertTriangle, History } from "lucide-react";
import { callAdminApi } from "../../../../../components/governed-notice.tsx";
import { ConfirmDialog } from "../../../../../components/ui/dialog.tsx";
import { unknownOutcomeMessage } from "../../../../../lib/settings-write.ts";
import { BUTTON_SECONDARY, Page } from "../../../../../components/page.tsx";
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
const versionDate = (date: string) => new Date(date).toLocaleString("en-GB", {
  day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC",
});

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
  | { kind: "pending"; requestId: string; notSent?: string }
  | { kind: "conflict"; message: string }
  | { kind: "error"; message: string };

export function NotificationEditor({
  initialDetail,
  initialPreview,
}: {
  initialDetail: NotificationDetailResponse;
  initialPreview: NotificationPreviewResponse | null;
}) {
  const write = useConfirmedWrite({ allowNoContent: true });
  const router = useRouter();
  const [saved, setSaved] = useState<NotificationView>(initialDetail.notification);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [requestedVersion, setRequestedVersion] = useState<NotificationVersion | null>(null);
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
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  const subjectRef = useRef<HTMLInputElement>(null);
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

  function applyTemplate(notification: NotificationView) {
    setSaved(notification);
    setSubject(notification.subject);
    setBody(notification.body);
    setEnabled(notification.enabled);
    setCopy(copyDraft(notification.copy));
  }

  async function reloadLatest() {
    const res = await callAdminApi<NotificationDetailResponse>(
      `/notifications/${encodeURIComponent(saved.handle)}`,
    ).catch(() => null);
    if (res?.ok && res.data) {
      setFeedback(current => current?.kind === "conflict" ? null : current);
      applyTemplate(res.data.notification);
      setVersions(res.data.versions);
      setOpsNotices(res.data.opsNotices);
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
      const payload: Record<string, unknown> = { expectedVersion: saved.version };
      if (subject !== saved.subject) payload.subject = subject;
      if (editable && body !== saved.body) payload.body = body;
      const original = copyDraft(saved.copy);
      for (const field of copyFields) if (copy[field] !== original[field]) payload[field] = copy[field].trim() || null;
      if (saved.canDisable && enabled !== saved.enabled) payload.enabled = enabled;

      const res = await write<{ notification: NotificationView }>(
        `/notifications/${encodeURIComponent(saved.handle)}`,
        { method: "PATCH", body: payload },
      );

      if (res.pending) {
        setFeedback({ kind: "pending", ...res.pending });
      } else if (res.status === 409) {
        setFeedback({ kind: "conflict", message: "This item changed since you opened it" });
      } else if (!res.ok) {
        setFeedback({ kind: "error", message: res.error ?? "Changes could not be saved." });
      } else {
        if (res.data?.notification) applyTemplate(res.data.notification);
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
      const res = await write<{ notification: NotificationView }>(
        `/notifications/${encodeURIComponent(saved.handle)}/revert`,
        { method: "POST", body: { expectedVersion: saved.version } },
      );

      if (res.pending) {
        setFeedback({ kind: "pending", ...res.pending });
      } else if (res.status === 409) {
        setFeedback({ kind: "conflict", message: "This item changed since you opened it" });
      } else if (!res.ok) {
        setFeedback({ kind: "error", message: res.error ?? "Could not revert notification." });
      } else {
        if (res.data?.notification) applyTemplate(res.data.notification);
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
      const res = await write<NotificationTestEmailResponse>(
        `/notifications/${encodeURIComponent(saved.handle)}/test-email`,
        { method: "POST", body: draftOf(subject, body) },
      );
      if (res.pending) {
        setFeedback({ kind: "pending", ...res.pending });
      } else if (!res.ok || !res.data) {
        setFeedback({ kind: "error", message: (res.ok || res.status === 0) ? "The email may already have been sent. Check the inbox before retrying the same test." : res.error ?? "Test email could not be sent." });
      } else if (res.data.sent == null) {
        setFeedback({ kind: "error", message: "Could not confirm delivery. Check your inbox before trying again." });
      } else {
        setFeedback(res.data.sent ? { kind: "ok", message: `Test email sent to ${res.data.to}.` } : { kind: "error", message: `The test was not sent to ${res.data.to}.` });
      }
    } catch {
      setFeedback({ kind: "error", message: "Could not confirm delivery. Check your inbox before trying again." });
    } finally {
      setBusy(null);
    }
  }

  function insertVariable(name: string) {
    const snippet = liquidTagForVariable(name);
    const el = editable ? bodyRef.current : subjectRef.current;
    const content = editable ? body : subject;
    const setContent = editable ? setBody : setSubject;
    if (!el) {
      setContent(content + snippet);
      return;
    }
    const start = el.selectionStart ?? content.length;
    const end = el.selectionEnd ?? content.length;
    const next = `${content.slice(0, start)}${snippet}${content.slice(end)}`;
    setContent(next);
    requestAnimationFrame(() => {
      el.focus();
      const cursor = start + snippet.length;
      el.setSelectionRange(cursor, cursor);
    });
  }

  function loadVersionIntoDraft(v: NotificationVersion) {
    setHistoryOpen(false);
    setSubject(v.subject ?? saved.defaultSubject);
    if (editable) setBody(v.body ?? saved.defaultBody);
    if (saved.canDisable) setEnabled(v.enabled);
    setCopy(copyDraft(v.copy));
    setFeedback({ kind: "ok", message: "Loaded past version into the editor. Save to apply it." });
  }

  const mainNames = ["name", "shop.name", "customer.first_name", "total_price"];
  const common = mainNames.flatMap(name => saved.variables.filter(v => v.name === name));
  const extra = saved.variables.filter(v => !mainNames.includes(v.name));
  const variable = (v: NotificationView["variables"][number]) => (
    <button key={v.name} type="button" disabled={busy !== null} onClick={() => insertVariable(v.name)} title={v.description}
      className="rounded bg-surface-strong px-2 py-1 text-xs text-muted hover:text-fg">
      {liquidTagForVariable(v.name)}
    </button>
  );
  const developerFields = (
    <Disclosure summary="For developers" open={editable || undefined} openOnError>
      {extra.length > 0 && <div className="mb-3 flex flex-wrap gap-1.5">{extra.map(variable)}</div>}
      <label htmlFor="notification-body" className="mb-1.5 block text-[13px] font-medium text-fg">
        Email body (HTML with Liquid)
      </label>
      <textarea
        ref={bodyRef}
        id="notification-body"
        rows={editable ? 18 : 3}
        value={body}
        readOnly={!editable}
        aria-readonly={!editable}
        onChange={(e) => { if (editable) setBody(e.target.value); }}
        spellCheck={false}
        className={`w-full rounded-[var(--radius-sm)] border border-line-strong p-3 font-mono text-xs leading-relaxed text-fg ${editable ? "bg-bg" : "bg-surface-strong text-muted"}`}
      />
    </Disclosure>
  );
  const subjectError = preview && !preview.ok && subject.lastIndexOf("{{") > subject.lastIndexOf("}}");
  const renderedPreview = preview?.ok ? preview : preview?.fallback ?? null;

  return (
    <>
      <Page title={saved.title} breadcrumb={[{ href: "/settings/notifications", label: "Notifications" }]}
        badges={!saved.enabled && <StatusBadge label="Disabled" tone="neutral" />} />
      <div className="space-y-5">
      <SaveBar alwaysVisible dirty={dirty} saving={busy === "save"} disabled={busy !== null}
        onSave={handleSave} onDiscard={handleDiscard} action="cm.notification.update" secondary={
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleSendTestEmail}
            disabled={busy !== null || !staffTestAddress}
            title={staffTestAddress ? `Send a sample email to ${staffTestAddress}` : "Send test"}
            className={BUTTON_SECONDARY}
          >
            {busy === "test" ? "Sending…" : "Send test"}
          </button>
          {(saved.customized || saved.customBodyKept) && (
            <button
              type="button"
              onClick={() => setConfirmRevert(true)}
              disabled={busy !== null}
              className={BUTTON_SECONDARY}
            >
              Use defaults
            </button>
          )}
        </div>
        } />

      <ConfirmDialog
        open={confirmRevert}
        onOpenChange={setConfirmRevert}
        title="Restore the default template?"
        description={`Your custom subject${saved.customBodyKept || editable ? " and body" : ""} for ${saved.title} will be replaced with the store default. Previous versions stay in your version history.`}
        confirmLabel="Use defaults"
        danger
        busy={busy !== null}
        onConfirm={handleRevert}
      />

      {/* Feedback banners (plain language) */}
      {feedback?.kind === "ok" && (
        <div role="status" className="banner banner-ok">
          <p className="text-sm font-medium text-fg">{feedback.message}</p>
        </div>
      )}
      {feedback?.kind === "pending" && (
        <div role="status" className="banner banner-warn">
          <p className="text-sm font-medium text-fg">{feedback.notSent ? "Earlier approval request" : "Needs approval from an owner"}</p>
          <p className="mt-0.5 text-xs text-muted">
            {feedback.notSent ?? "Your changes were submitted for approval."}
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
        <div role="alert" className="rounded-lg border border-line bg-surface p-4">
          <p className="text-sm font-medium">{feedback.message}</p>
        </div>
      )}

      {preview && !preview.ok && (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-hover px-4 py-3 text-sm">
          <AlertTriangle className="size-4 text-warning" aria-hidden />
          <strong className="font-medium">Preview uses the default email</strong>
          <span className="text-xs text-muted">{subjectError ? "Close the variable in the subject before saving." : preview.error} Delivery will use the default until the error is fixed.</span>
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
      <div className="grid min-w-0 gap-5 lg:grid-cols-[minmax(0,42fr)_minmax(0,57fr)] [&>*]:min-w-0">
        {/* Left: Template editor */}
        <div className="space-y-3">
          <Card title="Email">
            <fieldset className="min-w-0 space-y-2" disabled={busy !== null}>
              {saved.canDisable && (
                <div className="flex items-center justify-between gap-3 border-b border-line pb-3">
                  <div>
                    <p className="text-sm font-medium text-fg">Send this notification</p>
                    <p className="text-xs text-muted">
                      Turn off to stop sending {saved.title.toLowerCase()} emails automatically.
                    </p>
                  </div>
                  <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-fg">
                    <SharedCheckbox
                      checked={enabled}
                      onCheckedChange={selectedValue => setEnabled(selectedValue === true)}
                      className="size-4 accent-primary"
                    />
                    {enabled ? "Enabled" : "Disabled"}
                  </label>
                </div>
              )}

              <div>
                <label htmlFor="notification-subject" className="mb-1.5 block text-[13px] font-medium text-fg">
                  Email subject
                </label>
                <input
                  ref={subjectRef}
                  id="notification-subject"
                  type="text"
                  aria-invalid={!!subjectError}
                  aria-describedby={subjectError ? "subject-error" : undefined}
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg aria-invalid:border-danger"
                />
                {subjectError && <p id="subject-error" className="mt-1 text-[13px] text-danger">Close the variable.</p>}
              </div>

              {copyFields.length > 0 && (
                <div className="space-y-2" data-testid="notification-copy">
                  {saved.lockedCopyFields?.includes("introText") ? (
                    <p className="text-xs text-muted">The opening line shows values from the email, such as an amount, so it keeps its default wording.</p>
                  ) : null}
                  {copyFields.map((field) => (
                    <div key={field}>
                      <label htmlFor={`notification-copy-${field}`} className="mb-1.5 block text-[13px] font-medium text-fg">{COPY_LABELS[field].label}</label>
                      {field === "introText" || field === "footerText" ? (
                        <textarea id={`notification-copy-${field}`} rows={2} title={COPY_LABELS[field].help} maxLength={COPY_LABELS[field].max} value={copy[field]} placeholder={saved.defaultCopy?.[field] ?? ""} onChange={(e) => setCopy((c) => ({ ...c, [field]: e.target.value }))} className="block w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg" />
                      ) : (
                        <input id={`notification-copy-${field}`} type="text" title={COPY_LABELS[field].help} maxLength={COPY_LABELS[field].max} value={copy[field]} placeholder={saved.defaultCopy?.[field] ?? ""} onChange={(e) => setCopy((c) => ({ ...c, [field]: e.target.value }))} className="block w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg" />
                      )}

                    </div>
                  ))}
                </div>
              )}

              <div className="text-[13px] leading-[18px] text-muted">
                <p role="status" data-testid={saved.customized ? "customized-drift-warning" : undefined}>
                  {saved.customized && "This email no longer follows the default. "}
                  {staffTestAddress ? `Test emails go to ${staffTestAddress}.` : "To send a test, use a staff key named with your staff email address."}
                </p>
                <p>
                  {saved.description.trim().replace(/([^.!?])$/, "$1.")} Changes apply immediately.{" "}
                  {"Default updates won't apply after you edit this email. "}
                  {saved.customized && "Use defaults to restore it."}
                </p>
                <p>
                  {copyFields.length > 0 && "Use plain text or leave blank for defaults. "}
                  {!editable && "The default HTML template is read-only."}
                  {!editable && saved.customBodyKept && " A custom body saved earlier is kept but not sent."}
                </p>
              </div>
              {editable && developerFields}

              {saved.topic === null && (
                <p className="text-xs text-muted">
                  This notification is not sent automatically yet. You can edit it, preview it and send yourself a test.
                </p>
              )}

            </fieldset>
          </Card>

          {common.length > 0 && <Card title="Variables" description="Click one to add it to the email.">
            <div className="flex flex-wrap gap-1.5">{common.map(variable)}</div>
          </Card>}

          {/* Version history */}
          <Card title="Version history" actions={versions.length > 0 &&
            <button type="button" className="rounded p-1 text-muted hover:bg-hover" aria-label="Version history" onClick={() => setHistoryOpen(true)}>
              <History className="size-4" aria-hidden />
            </button>}>
            {versions.length === 0 ? (
              <div className="flex items-center gap-2 text-xs text-muted">
                <History className="size-4" aria-hidden="true" />
                <span>Using the store default template. No edits recorded yet.</span>
              </div>
            ) : (
              <>
              <ul className="divide-y divide-line">
                {versions.map(v => <li key={v.id} className="flex items-center justify-between gap-2 py-2 text-sm first:pt-0 last:pb-0">
                  <div>
                    <p className="font-medium">{v.action === "revert" ? "Reverted to default" : v.changedBy ? `Changed by ${v.changedBy}` : "Edited"}</p>
                    <time className="block text-[13px] text-muted" dateTime={v.createdAt}>{versionDate(v.createdAt)}</time>
                  </div>
                  <button type="button" disabled={busy !== null} className={BUTTON_SECONDARY} onClick={() => dirty ? setRequestedVersion(v) : loadVersionIntoDraft(v)}>Load</button>
                </li>)}
              </ul>
              {historyOpen && <SidePanel title="Version history" recordKey={saved.handle} onClose={() => setHistoryOpen(false)}
                footer={<button type="button" className={BUTTON_SECONDARY} onClick={() => setHistoryOpen(false)}>Done</button>}>
                <ul className="space-y-3 text-[13px]">
                  {versions.map(v => <li key={v.id} className="space-y-3 rounded-[var(--radius-md)] border border-line p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <time dateTime={v.createdAt} className="text-[13px] font-medium text-muted">{versionDate(v.createdAt)}</time>
                      {v.version === saved.version && <span className="text-muted">Current</span>}
                    </div>
                    <p className="break-words text-muted">{v.action === "revert" ? "Reverted to default" : v.changedBy ?? "Edited"}</p>
                    <button type="button" disabled={busy !== null} className={`${BUTTON_SECONDARY} w-full justify-center`}
                      onClick={() => dirty ? setRequestedVersion(v) : loadVersionIntoDraft(v)}>Load this version</button>
                  </li>)}
                </ul>
              </SidePanel>}
              <ConfirmDialog open={!!requestedVersion} onOpenChange={open => { if (!open) setRequestedVersion(null); }}
                title="Replace your unsaved draft?" description="Your current edits will be lost. Save the loaded version to apply it."
                confirmLabel="Replace draft" danger onConfirm={() => {
                  if (requestedVersion) loadVersionIntoDraft(requestedVersion);
                  setRequestedVersion(null);
                }} />
              </>
            )}
          </Card>
          {!editable && developerFields}
        </div>

        {/* Right: Live preview against a sample order */}
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[15px] font-semibold">Preview with an example order</h2>
            <div className="flex items-center gap-1 text-[13px]">
                <button
                  type="button"
                  onClick={() => setPreviewMode("html")}
                  className={`rounded px-2 py-0.5 ${
                    previewMode === "html" ? "bg-surface-strong font-medium text-fg" : "text-muted hover:text-fg"
                  }`}
                >
                  HTML
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewMode("text")}
                  className={`rounded px-2 py-0.5 ${
                    previewMode === "text" ? "bg-surface-strong font-medium text-fg" : "text-muted hover:text-fg"
                  }`}
                >
                  Plain text
                </button>
            </div>
          </div>
          <div className="space-y-3">
              {renderedPreview ? (
                <>
                  <div className="text-sm">
                    <span className="font-medium text-muted">Subject: </span>
                    <span className="font-medium text-fg">{renderedPreview.subject}</span>
                  </div>

                  {previewMode === "html" ? (
                    <iframe
                      title={`${saved.title} email preview`}
                      sandbox=""
                      srcDoc={renderedPreview.html}
                      className={`w-full rounded-[var(--radius-md)] border border-line bg-white ${saved.handle === "order_confirmation" ? "h-[1080px]" : "h-[640px]"}`}
                    />
                  ) : (
                    <pre className="overflow-auto whitespace-pre-wrap rounded-[var(--radius-md)] border border-line bg-bg p-3 font-mono text-xs text-fg">
                      {renderedPreview.text}
                    </pre>
                  )}
                </>
              ) : (
                <div className="space-y-3 py-12 text-center text-sm text-muted">
                  <p>{preview === undefined ? "Updating preview…" : "Preview unavailable."}</p>
                  {preview === null && <button type="button" className={BUTTON_SECONDARY} disabled={previewBusy}
                    onClick={() => void refreshPreview(subject, body, copy)}>Try again</button>}
                </div>
              )}
            </div>
        </div>
      </div>
      </div>
    </>
  );
}
