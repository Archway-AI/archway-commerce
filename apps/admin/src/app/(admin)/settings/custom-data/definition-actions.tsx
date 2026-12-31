"use client";

import { Pin } from "lucide-react";
import { useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../../components/ui/dialog.tsx";
import { NoticeBanner, dangerButton, secondaryButton } from "../../../../components/settings-screen.tsx";
import { useSettingsWrite } from "../../../../components/use-settings-write.ts";

/** The pin in the last column of the list: filled when the definition is pinned, and a click pins or unpins it. */
export function DefinitionRowActions({ id, version, name, pinned }: { id: string; version: number; name: string; pinned: boolean }) {
  const { run, busy, notice } = useSettingsWrite();
  const label = `${pinned ? "Unpin" : "Pin"} ${name}`;
  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        disabled={busy}
        aria-label={label}
        title={pinned ? "Unpin this field" : "Add this field to the end of the pinned list"}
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
export function DeleteDefinition({ path, version, name, after, warning, details, onConfirmingChange }: { onConfirmingChange?: (open: boolean) => void; path: string; version: number; name: string; after: string; warning: string; details?: React.ReactNode }) {
  const { run, busy, notice } = useSettingsWrite();
  const [confirming, setOpen] = useState(false);
  function setConfirming(open: boolean) {
    setOpen(open);
    onConfirmingChange?.(open);
  }
  async function remove() {
    const result = await run(path, { method: "DELETE", body: { expectedVersion: version } });
    if (result.kind === "ok") window.location.assign(after);
  }
  return (
    <Dialog open={confirming} onOpenChange={open => { if (!busy) setConfirming(open); }}>
      <button type="button" aria-label="Delete definition" onClick={() => setConfirming(true)} className={details ? secondaryButton : dangerButton}>{details ? "Delete" : "Delete definition"}</button>
      <DialogContent role="alertdialog" showClose={false} onKeyDownCapture={event => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
        // The enclosing phone panel can consume Escape before the confirmation sees it.
        event.preventDefault();
        if (!busy) setConfirming(false);
      }}>
        <DialogHeader className="pr-0">
          <DialogTitle>Delete {name}?</DialogTitle>
          <DialogDescription>This deletes the field definition. Review any stored values before confirming. {warning}</DialogDescription>
          {details}
        </DialogHeader>
        <NoticeBanner notice={notice} />
        <DialogFooter>
          <button type="button" disabled={busy} onClick={() => setConfirming(false)} className={secondaryButton}>Cancel</button>
          <button type="button" disabled={busy} onClick={remove} className="rounded-md bg-danger px-3 py-2 text-sm font-medium text-white disabled:opacity-50">{busy ? "Deleting…" : "Delete definition"}</button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
