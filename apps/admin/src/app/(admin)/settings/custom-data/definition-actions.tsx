"use client";

import { Pin } from "lucide-react";
import { useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../../components/ui/dialog.tsx";
import { NoticeBanner, dangerButton, secondaryButton } from "../../../../components/settings-screen.tsx";
import { useSettingsWrite } from "../../../../components/use-settings-write.ts";

/** The pin in the last column of the list: filled when the definition is pinned, and a click pins or unpins it. */
export function DefinitionRowActions({ id, version, name, pinned, canPin }: { id: string; version: number; name: string; pinned: boolean; canPin: boolean }) {
  const { run, busy, notice } = useSettingsWrite();
  if (!canPin) return null; // the shop has no resource page to pin to
  const label = `${pinned ? "Unpin" : "Pin"} ${name}`;
  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        disabled={busy}
        aria-label={label}
        title={pinned ? "Pinned: shown first. Click to unpin." : "Pin to show this field first"}
        onClick={() => run(`/metafield-definitions/${id}/${pinned ? "unpin" : "pin"}`, { body: { expectedVersion: version } })}
        className="inline-flex size-8 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg disabled:opacity-50"
      >
        <Pin className={`size-4 ${pinned ? "fill-current text-fg" : ""}`} aria-hidden />
      </button>
      {notice && <div className="w-64 text-left"><NoticeBanner notice={notice} /></div>}
    </div>
  );
}

/** A delete with a confirm step, because deleting a definition also hides its values. */
export function DeleteDefinition({ path, version, name, after, warning }: { path: string; version: number; name: string; after: string; warning: string }) {
  const { run, busy, notice } = useSettingsWrite();
  const [confirming, setConfirming] = useState(false);
  async function remove() {
    const result = await run(path, { method: "DELETE", body: { expectedVersion: version } });
    if (result.kind === "ok") window.location.assign(after);
  }
  return (
    <Dialog open={confirming} onOpenChange={open => { if (!busy) setConfirming(open); }}>
      <button type="button" onClick={() => setConfirming(true)} className={dangerButton}>Delete definition</button>
      <DialogContent role="alertdialog" showClose={false}>
        <DialogHeader>
          <DialogTitle>Delete {name}?</DialogTitle>
          <DialogDescription>{warning}</DialogDescription>
        </DialogHeader>
        <NoticeBanner notice={notice} />
        <DialogFooter>
          <button type="button" disabled={busy} onClick={() => setConfirming(false)} className={secondaryButton}>Cancel</button>
          <button type="button" disabled={busy} onClick={remove} className={dangerButton}>{busy ? "Deleting…" : "Delete"}</button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
