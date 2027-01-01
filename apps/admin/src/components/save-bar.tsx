"use client";

import { useEffect, useRef, useState } from "react";
import { ConfirmDialog } from "./ui/dialog.tsx";
import { BUTTON_SECONDARY } from "./page.tsx";

/**
 * Keep Discard and Save visible while the form has unsaved edits.
 * Confirm navigation with the browser's unload prompt or an in-app dialog for link clicks.
 */
export function SaveBar({
  dirty,
  saving = false,
  saveDisabled = false,
  onSave,
  onDiscard,
  action,
  note,
  gutter = "page",
}: {
  dirty: boolean;
  saving?: boolean | undefined;
  saveDisabled?: boolean | undefined;
  onSave: () => void;
  onDiscard: () => void;
  /** Governed action name for the analytics layer. */
  action: string;
  /** Optional clarification of which sections this Save/Discard bar applies to. */
  note?: string | undefined;
  gutter?: "page" | "settings" | "inset";
}) {
  if (!dirty) return null;
  const spacing = gutter === "inset" ? "rounded-[var(--radius-sm)] px-3" : gutter === "settings" ? "-mx-3 px-3 md:-mx-5 md:px-5" : "-mx-4 px-4 sm:-mx-6 sm:px-6";
  return (
    <div role="region" aria-label="Unsaved changes" data-testid="save-bar"
      className={`sticky top-0 z-30 mb-4 flex flex-wrap items-center justify-between gap-3 bg-primary py-2 text-on-primary ${spacing}`}>
      <LeaveConfirmation />
      <span className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
        <span className="text-sm font-medium">Unsaved changes</span>
        {note && <span className="text-xs opacity-85" data-testid="save-bar-note">{note}</span>}
      </span>
      <span className="flex items-center gap-2">
        <button type="button" onClick={onDiscard} disabled={saving} className={BUTTON_SECONDARY}>Discard</button>
        <button type="button" onClick={onSave} disabled={saving || saveDisabled} data-archway-action={action}
          className="inline-flex items-center rounded-[var(--radius-sm)] bg-on-primary px-3 min-h-8 py-1 text-sm font-medium text-primary disabled:opacity-50">{saving ? "Saving…" : "Save"}</button>
      </span>
    </div>
  );
}

function LeaveConfirmation() {
  const [pending, setPending] = useState<HTMLAnchorElement | null>(null);
  const approved = useRef<HTMLAnchorElement | null>(null);
  const clearTimer = useRef<number | null>(null);

  useEffect(() => {
    const onUnload = (event: BeforeUnloadEvent) => {
      if (approved.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      if (!link || link === approved.current || link.target === "_blank" || link.hasAttribute("download")) return;
      if (link.origin !== location.origin || link.getAttribute("href")?.startsWith("#")) return;
      event.preventDefault();
      event.stopPropagation();
      setPending(link);
    };
    window.addEventListener("beforeunload", onUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      document.removeEventListener("click", onClick, true);
      if (clearTimer.current !== null) window.clearTimeout(clearTimer.current);
    };
  }, []);

  return (
    <ConfirmDialog
      open={pending !== null}
      onOpenChange={() => setPending(null)}
      title="Leave this page?"
      description="Changes you made are not saved."
      confirmLabel="Leave page"
      danger
      onConfirm={() => {
        const target = pending;
        setPending(null);
        // Replay the original link so its routing and click handlers still run.
        approved.current = target;
        try {
          target?.click();
        } finally {
          if (clearTimer.current !== null) window.clearTimeout(clearTimer.current);
          clearTimer.current = window.setTimeout(() => {
            clearTimer.current = null;
            approved.current = null;
          }, 0);
        }
      }}
    />
  );
}
