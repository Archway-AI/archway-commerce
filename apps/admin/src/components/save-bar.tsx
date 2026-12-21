"use client";

import { useEffect } from "react";
import { BUTTON_SECONDARY } from "./page.tsx";

/**
 * Keep Discard and Save visible while the form has unsaved edits.
 * Confirm navigation with the browser's unload prompt or an in-app dialog for link clicks.
 */
export function SaveBar({
  dirty,
  saving = false,
  onSave,
  onDiscard,
  action,
  note,
  gutter = "page",
}: {
  dirty: boolean;
  saving?: boolean | undefined;
  onSave: () => void;
  onDiscard: () => void;
  /** Governed action name for the analytics layer. */
  action: string;
  /** Optional clarification of which sections this Save/Discard bar applies to. */
  note?: string | undefined;
  gutter?: "page" | "settings" | "inset";
}) {
  useEffect(() => {
    if (!dirty) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    const onClick = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.("a[href]");
      if (!a || a.getAttribute("target") === "_blank" || e.defaultPrevented) return;
      const href = a.getAttribute("href") ?? "";
      if (href.startsWith("#")) return;
      if (!window.confirm("Leave this page? Changes you made are not saved.")) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("beforeunload", onUnload);
    document.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [dirty]);

  if (!dirty) return null;
  const spacing = gutter === "inset" ? "rounded-[var(--radius-sm)] px-3" : gutter === "settings" ? "-mx-3 px-3 md:-mx-5 md:px-5" : "-mx-4 px-4 sm:-mx-6 sm:px-6";
  return (
    <div role="region" aria-label="Unsaved changes" data-testid="save-bar"
      className={`sticky top-0 z-30 mb-4 flex flex-wrap items-center justify-between gap-3 bg-primary py-2 text-on-primary ${spacing}`}>
      <span className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
        <span className="text-sm font-medium">Unsaved changes</span>
        {note && <span className="text-xs opacity-85" data-testid="save-bar-note">{note}</span>}
      </span>
      <span className="flex items-center gap-2">
        <button type="button" onClick={onDiscard} disabled={saving} className={BUTTON_SECONDARY}>Discard</button>
        <button type="button" onClick={onSave} disabled={saving} data-archway-action={action}
          className="inline-flex items-center rounded-[var(--radius-sm)] bg-on-primary px-3 min-h-8 py-1 text-sm font-medium text-primary disabled:opacity-50">{saving ? "Saving…" : "Save"}</button>
      </span>
    </div>
  );
}
