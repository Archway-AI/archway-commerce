"use client";

import { DialogFooter } from "@archwayai/ui/ui";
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
  submitDisabled = false,
  destructive = false,
  filled = false,
  cancelLabel = "Cancel",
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
  submitDisabled?: boolean;
  destructive?: boolean;
  filled?: boolean;
  cancelLabel?: string;
  banner?: ReactNode;
  children: ReactNode;
  wide?: boolean | "medium";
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
      className={`m-auto w-[calc(100vw-2rem)] ${wide === "medium" ? "max-w-[36rem]" : wide ? "max-w-2xl" : "max-w-[30rem]"} rounded-[var(--radius-lg)] border border-line-strong bg-surface p-0 text-fg shadow-xl backdrop:bg-black/40`}
    >
      <form onSubmit={submit} className="flex max-h-[85vh] flex-col">
        <div className="flex items-center justify-between gap-3 px-6 pt-5">
          <h2 id={titleId} className="text-lg font-semibold break-words">
            {title}
          </h2>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-[var(--radius-sm)] p-1 text-muted hover:bg-hover hover:text-fg">
            <X className="size-4" aria-hidden />
          </button>
        </div>
        <div className="space-y-3 overflow-y-auto px-6 pt-2 text-sm">
          {banner}
          {children}
        </div>
        <DialogFooter className="[--aui-dialog-pad:0px] px-4">
          <button type="button" onClick={onClose} className={btn.secondary}>
            {cancelLabel}
          </button>
          <button type="submit" disabled={busy || submitDisabled} className={destructive ? filled ? `${btn.primary} bg-danger! text-white! hover:bg-danger/90!` : btn.danger : btn.primary}>
            {busy ? "Working…" : submitLabel}
          </button>
        </DialogFooter>
      </form>
    </dialog>
  );
}
