"use client";

import type { ReactNode } from "react";
import { btn } from "./styles.ts";

/** Show Discard and Save for unsaved edits. Use `children` for extra controls such as a reason picker. */
export function ContextualSaveBar({
  message,
  note,
  onDiscard,
  onSave,
  busy,
  saveLabel = "Save",
  children,
}: {
  message: string;
  note?: string | undefined;
  onDiscard: () => void;
  onSave: () => void;
  busy: boolean;
  saveLabel?: string;
  children?: ReactNode;
}) {
  return (
    <div
      role="region"
      aria-label="Unsaved changes"
      data-testid="save-bar"
      className="sticky top-0 z-30 -mx-1 flex flex-wrap items-center gap-3 rounded-[var(--radius-md)] bg-fg px-4 py-2.5 text-bg shadow-lg"
    >
      <div className="mr-auto min-w-0">
        <p className="text-sm font-medium">{message}</p>
        {note ? (
          <p data-testid="save-bar-note" className="text-xs opacity-85">
            {note}
          </p>
        ) : null}
      </div>
      {children}
      <button type="button" onClick={onDiscard} disabled={busy} className={`${btn.secondary} !bg-transparent !text-bg !border-bg/40 hover:!bg-bg/10`}>
        Discard
      </button>
      <button type="button" onClick={onSave} disabled={busy} className="inline-flex items-center rounded-[var(--radius-sm)] bg-bg px-3 min-h-8 py-1 text-sm font-medium text-fg hover:opacity-90 disabled:opacity-50">
        {busy ? "Saving…" : saveLabel}
      </button>
    </div>
  );
}
