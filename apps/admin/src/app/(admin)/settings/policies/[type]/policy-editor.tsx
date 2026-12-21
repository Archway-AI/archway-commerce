"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { SaveBar } from "../../../../../components/save-bar.tsx";
import { Field, SaveNotice, saveSettings, type SaveOutcome } from "../../../../../components/settings-kit.tsx";
import { SectionCard } from "../../../../../components/settings-screen.tsx";
import { Badge } from "../../../../../components/ui/badge.tsx";
import { Button } from "../../../../../components/ui/button.tsx";
import { RichTextEditor } from "../../../../../components/ui/rich-text-editor.tsx";
import type { PolicyType } from "../../../../../lib/settings-form.ts";
import type { PolicyListResponse } from "../../../../../lib/settings-types.ts";

export function PolicyEditor({
  type,
  title,
  initialBody,
  handle,
}: {
  type: PolicyType;
  title: string;
  initialBody: string;
  handle: string | null;
}) {
  const router = useRouter();
  const [savedBody, setSavedBody] = useState(initialBody);
  const [body, setBody] = useState(initialBody);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<SaveOutcome | null>(null);
  const [overwriteConflict, setOverwriteConflict] = useState<string | null>(null);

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
        const latestRes = await fetch("/api/admin/policies", { cache: "no-store" });
        if (latestRes.ok) {
          const latestData = (await latestRes.json()) as PolicyListResponse;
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
    <div className="space-y-4">
      <SaveBar
        dirty={dirty}
        saving={busy}
        onSave={() => void commitSave(false)}
        onDiscard={discard}
        action="cm.policy.set"
        note="Saving publishes this policy directly to your store footer and checkout."
      />
      <SaveNotice outcome={outcome} onReload={reloadLatest} />
      {overwriteConflict !== null ? (
        <div
          role="alert"
          data-testid="policy-overwrite-warning"
          className="flex flex-wrap items-start justify-between gap-3 rounded-[var(--radius-md)] border border-warning/40 bg-warning-soft px-4 py-3 text-sm text-fg"
        >
          <div className="min-w-0 flex-1">
            <p className="font-medium">This policy was updated elsewhere while you were editing.</p>
            <p className="text-xs text-muted">Reload to inspect the latest published version, or save again to replace it with your draft.</p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            <Button type="button" variant="secondary" disabled={busy} onClick={reloadLatest}>
              Reload latest
            </Button>
            <Button type="button" variant="default" disabled={busy} data-archway-action="cm.policy.set" onClick={() => void commitSave(true)}>
              Overwrite and save
            </Button>
          </div>
        </div>
      ) : null}

      <SectionCard
        title="Policy content"
        description="Saved changes publish immediately to your online store footer and checkout."
        actions={
          <Badge data-testid="policy-publish-status" variant={dirty ? "warning" : published ? "success" : "neutral"}>
            {dirty ? "Unsaved changes" : published ? "Published" : "No policy set"}
          </Badge>
        }
      >
        <Field
          id={fieldId}
          label={`${title} text`}
          help={handle ? `Published at /policies/${handle}. Clear the policy text and click Save to unpublish it.` : "Clear the policy text and click Save to remove it from your store."}
        >
          <RichTextEditor
            key={`${type}:${savedBody.length}`}
            id={fieldId}
            ariaLabel={`${title} text`}
            preserveSource
            placeholder="Write your policy…"
            value={body}
            onChange={(html, empty) => setBody(empty ? "" : html)}
          />
        </Field>
        <div className="mt-4 flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
          {dirty ? (
            <Button type="button" variant="secondary" disabled={busy} onClick={discard}>
              Cancel
            </Button>
          ) : (
            <Link
              href="/settings/policies"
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
            onClick={() => void commitSave(false)}
          >
            {busy ? "Saving…" : "Save"}
          </Button>
        </div>
      </SectionCard>
    </div>
  );
}
