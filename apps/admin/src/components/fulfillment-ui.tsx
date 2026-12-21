"use client";

import { useEffect, useRef, type ReactNode } from "react";

export const inputClass = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg disabled:opacity-50";
/** A quantity box: narrow, unlike inputClass which fills its row. */
export const quantityClass = "w-20 rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-right text-sm text-fg disabled:opacity-50";
export const primaryButton =
  "rounded-[var(--radius-sm)] bg-primary px-3.5 min-h-8 py-1 text-sm font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50";
export const secondaryButton =
  "rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-sm font-medium text-fg hover:bg-hover disabled:opacity-50";
export const dangerButton =
  "rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 py-1 text-sm font-medium text-[var(--ds-danger)] hover:bg-hover disabled:opacity-50";

export function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: ReactNode }) {
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-xs font-medium text-fg">
        {label} {hint && <span className="font-normal text-muted">({hint})</span>}
      </label>
      {children}
    </div>
  );
}

/** A modal on the browser's own <dialog>: focus is trapped, Escape closes it, and the page behind is inert. */
export function Modal({ open, title, onClose, children }: { open: boolean; title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      aria-label={title}
      className="m-auto w-[min(32rem,calc(100vw-2rem))] rounded-[var(--radius-lg)] border border-line bg-surface p-0 text-fg backdrop:bg-black/40"
    >
      {open && (
        <div>
          <div className="flex items-center justify-between border-b border-line px-4 py-3">
            <h2 className="text-sm font-semibold">{title}</h2>
            <button type="button" onClick={onClose} aria-label="Close" className="text-muted hover:text-fg">
              ×
            </button>
          </div>
          <div className="space-y-3 p-4">{children}</div>
        </div>
      )}
    </dialog>
  );
}
