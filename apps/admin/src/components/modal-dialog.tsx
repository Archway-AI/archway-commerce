"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";
import { dialogOpener } from "../lib/dialog-opener.ts";

/**
 * A modal dialog on the browser's own <dialog>: it traps focus, closes on Escape and gives focus back to the button that opened it.
 * The element stays mounted so the browser can restore focus; only `open` changes.
 */
export function ModalDialog({
  open,
  onClose,
  title,
  children,
  size = "default",
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  /** `wide` fits a table (an activity log): up to 64rem, never wider than the window less 2rem. */
  size?: "default" | "wide";
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  /** Where focus goes back to. A dialog opened from a menu item is opened by the menu's button: the item is gone once the menu closes. */
  const opener = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      opener.current = dialogOpener();
      el.showModal();
    }
    if (!open && el.open) {
      el.close();
      if (opener.current?.isConnected) opener.current.focus();
    }
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className={`m-auto ${size === "wide" ? "max-h-[calc(100vh-4rem)] w-[min(64rem,calc(100vw-2rem))] overflow-y-auto" : "w-[min(30rem,calc(100vw-2rem))]"} rounded-[var(--radius-lg)] border border-line bg-surface p-0 text-fg backdrop:bg-dialog-scrim`}
    >
      {open && (
        <div className="[--aui-dialog-pad:1.25rem] p-[var(--aui-dialog-pad)]">
          <h2 id={titleId} className="text-lg leading-6 font-semibold text-fg">
            {title}
          </h2>
          <div className="mt-3">{children}</div>
        </div>
      )}
    </dialog>
  );
}
