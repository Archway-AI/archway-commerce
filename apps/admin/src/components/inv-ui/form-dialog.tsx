"use client";

import { X } from "lucide-react";
import { useEffect, useId, useRef, type FormEvent, type ReactNode } from "react";
import { btn } from "./styles.ts";

/** A modal form on the native <dialog>: focus trap, Escape and backdrop come from the browser. Closing never submits. */
export function FormDialog({
  open,
  title,
  onClose,
  onSubmit,
  submitLabel,
  busy = false,
  destructive = false,
  banner,
  children,
  wide = false,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  onSubmit: () => void | Promise<void>;
  submitLabel: string;
  busy?: boolean;
  destructive?: boolean;
  banner?: ReactNode;
  children: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  function submit(e: FormEvent) {
    e.preventDefault();
    void onSubmit();
  }

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
      className={`m-auto w-[calc(100vw-2rem)] ${wide ? "max-w-2xl" : "max-w-md"} rounded-[var(--radius-lg)] border border-line-strong bg-surface p-0 text-fg shadow-xl backdrop:bg-black/40`}
    >
      <form onSubmit={submit} className="flex max-h-[85vh] flex-col">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <h2 id={titleId} className="text-sm font-semibold">
            {title}
          </h2>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-[var(--radius-sm)] p-1 text-muted hover:bg-hover hover:text-fg">
            <X className="size-4" aria-hidden />
          </button>
        </div>
        <div className="space-y-3 overflow-y-auto px-4 py-4">
          {banner}
          {children}
        </div>
        <div className="flex justify-end gap-2 border-t border-line px-4 py-3">
          <button type="button" onClick={onClose} className={btn.secondary}>
            Cancel
          </button>
          <button type="submit" disabled={busy} className={destructive ? btn.danger : btn.primary}>
            {busy ? "Working…" : submitLabel}
          </button>
        </div>
      </form>
    </dialog>
  );
}
