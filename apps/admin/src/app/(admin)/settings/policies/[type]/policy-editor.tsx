"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { EditorPanel } from "../../../../../components/editor-panel.tsx";
import { SaveNotice, saveSettings, type SaveOutcome } from "../../../../../components/settings-kit.tsx";
import { Button } from "../../../../../components/ui/button.tsx";
import { RichTextEditor } from "../../../../../components/ui/rich-text-editor.tsx";
import type { PolicyType } from "../../../../../lib/settings-form.ts";
import type { PolicyListResponse } from "../../../../../lib/settings-types.ts";

export function PolicyEditor({
  type,
  title,
  initialBody,
  back = "/settings/policies",
}: {
  type: PolicyType;
  title: string;
  initialBody: string;
  back?: string;
}) {
  const router = useRouter();
  const [savedBody, setSavedBody] = useState(initialBody);
  const [body, setBody] = useState(initialBody);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<SaveOutcome | null>(null);
  const [overwriteConflict, setOverwriteConflict] = useState<string | null>(null);

  const [formatting, setFormatting] = useState(false);
  const dirty = body !== savedBody;
  const published = savedBody.trim() !== "";
  const fieldId = `policy-${type.toLowerCase()}`;

  async function commitSave(force = false) {
    setBusy(true);
    setOutcome(null);
    setOverwriteConflict(null);
    try {
      // Overwrite protection: confirm no other tab or staff member changed this policy since opening.
      if (!force) {
        const latestRes = await fetch("/api/admin/policies", { cache: "no-store" }).catch(() => null);
        const latestData = latestRes?.ok ? await latestRes.json().catch(() => null) as PolicyListResponse | null : null;
        if (!Array.isArray(latestData?.policies)) {
          setOutcome({ kind: "error", message: "Could not check the latest policy. Nothing was sent. Try saving again.", fields: {} });
          return;
        }
        {
          const serverBody = latestData.policies.find((p) => p.type === type)?.bodyHtml ?? "";
          if (serverBody !== savedBody) {
            setOverwriteConflict(serverBody);
            return;
          }
        }
      }
      const result = await saveSettings("/policies", "PUT", { type, body });
      setOutcome(result);
      if (result.kind === "saved") {
        setSavedBody(body);
        router.refresh();
      }
    } finally {
      setBusy(false);
    }
  }

  function discard() {
    setBody(savedBody);
    setOutcome(null);
    setOverwriteConflict(null);
  }

  function reloadLatest() {
    if (overwriteConflict !== null) {
      setSavedBody(overwriteConflict);
      setBody(overwriteConflict);
      setOverwriteConflict(null);
      setOutcome(null);
    }
    router.refresh();
  }

  return (
    <EditorPanel back={back} title={overwriteConflict !== null ? title : "Written policies"} dirty={dirty} busy={busy} footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          {dirty ? (
            <Button type="button" variant="secondary" disabled={busy} onClick={discard}>
              Cancel
            </Button>
          ) : (
            <Link
              href={back}
              className="inline-flex min-h-8 items-center justify-center rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 py-1 text-sm font-medium text-fg hover:bg-hover"
            >
              Cancel
            </Link>
          )}
          <Button
            type="button"
            variant="default"
            disabled={!dirty || busy}
            data-archway-action="cm.policy.set"
            onClick={() => void commitSave(overwriteConflict !== null)}
          >
            {busy ? "Saving…" : overwriteConflict !== null ? "Overwrite and save" : "Save"}
          </Button>
        </div>
      }>
      <SaveNotice outcome={outcome} onReload={reloadLatest} />
      {overwriteConflict !== null ? (
        <div
          role="alert"
          data-testid="policy-overwrite-warning"
          className="grid grid-cols-[auto_1fr] gap-3 text-sm text-fg before:mt-1.5 before:size-2 before:rounded-full before:bg-warning"
        >
          <div className="min-w-0 flex-1">
            <p className="font-medium">This policy changed while you were editing.</p>
            <p className="text-sm">Reload the latest published policy or overwrite it with your draft.</p>
          </div>
          <div className="col-start-2 flex shrink-0 flex-wrap gap-2">
            <Button type="button" className="w-full" variant="secondary" disabled={busy} onClick={reloadLatest}>
              Reload latest
            </Button>

          </div>
        </div>
      ) : null}

      <span role="status" className="sr-only" data-testid="policy-publish-status">
        {dirty ? "Unsaved changes" : published ? "Published" : "No policy set"}
      </span>
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[13px] font-medium">{title}</span>
          <button type="button" className="text-xs text-muted hover:underline" aria-expanded={formatting}
            onClick={() => setFormatting(!formatting)}>Formatting</button>
        </div>
        <div className={`[&_[contenteditable]]:text-sm ${formatting ? "" : "[&_[role=toolbar]]:hidden"}`}>
          <RichTextEditor
            key={savedBody}
            id={fieldId}
            ariaLabel={`${title} text`}
            preserveSource
            placeholder="Write your policy…"
            value={body}
            onChange={(html, empty) => setBody(empty ? "" : html)}
          />
        </div>
        <p className="text-[13px] text-muted">Saving updates the store footer and checkout.</p>
        {published && !body.trim() && <p className="text-sm">Saving an empty policy removes it from your store.</p>}
      </div>
    </EditorPanel>
  );
}
