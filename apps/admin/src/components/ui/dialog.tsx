"use client";

import * as React from "react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { DialogHeader as SharedDialogHeader, DialogFooter as SharedDialogFooter } from "@archwayai/ui/ui";
import { X } from "lucide-react";
import { cn } from "../../lib/cn.ts";
import { Button } from "./button.tsx";
import { dialogOpener } from "../../lib/dialog-opener.ts";

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogPortal = DialogPrimitive.Portal;
export const DialogClose = DialogPrimitive.Close;

export function DialogOverlay({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn("fixed inset-0 z-50 bg-dialog-scrim", className)}
      {...props}
    />
  );
}

export function DialogContent({
  className,
  children,
  showClose = true,
  onOpenAutoFocus,
  onCloseAutoFocus,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & { showClose?: boolean }) {
  // Radix gives focus back to a Dialog.Trigger. Most dialogs here open from state with no Trigger, so focus would fall to the page:
  // give it back to whatever opened the dialog instead.
  // The opener is read as the dialog opens (Radix fires onOpenAutoFocus before it moves focus in): this wrapper stays mounted while closed.
  const opener = React.useRef<HTMLElement | null>(null);
  const noteOpener = (event: Event) => {
    opener.current = dialogOpener();
    onOpenAutoFocus?.(event);
  };
  const returnFocus = (event: Event) => {
    onCloseAutoFocus?.(event);
    const to = opener.current;
    if (event.defaultPrevented || !to?.isConnected) return;
    event.preventDefault();
    to.focus();
  };
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        onOpenAutoFocus={noteOpener}
        onCloseAutoFocus={returnFocus}
        className={cn(
          "fixed left-1/2 top-1/2 z-50 w-[calc(100%-2rem)] max-w-[30rem] p-0 wrap-anywhere [&_table]:wrap-normal -translate-x-1/2 -translate-y-1/2 rounded-[var(--radius-lg)] border border-line bg-surface text-fg shadow-xl outline-none max-h-[85vh] overflow-y-auto",
          className,
        )}
        {...props}
      >
        {children}
        {showClose && (
          <DialogPrimitive.Close
            aria-label="Close"
            className="absolute right-1.5 top-1.5 inline-flex size-11 sm:right-3 sm:top-3.5 sm:size-7 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-focus cursor-pointer"
          >
            <X className="size-4" aria-hidden />
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  );
}

export function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return <SharedDialogHeader className={cn("gap-2 px-4 pt-4 pb-0 pr-14 sm:pr-12", className)} {...props} />;
}

export function DialogTitle({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return <DialogPrimitive.Title data-slot="dialog-title" className={cn("text-lg leading-6 font-semibold text-fg", className)} {...props} />;
}

export function DialogDescription({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return <DialogPrimitive.Description data-slot="dialog-description" className={cn("text-sm text-muted", className)} {...props} />;
}

export function DialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  // Commerce forms pad their own bodies. Reset the shared bleed unless a nested footer cancels its form's padding.
  return (
    <SharedDialogFooter
      className={cn(
        "mx-0 mt-0 mb-0 px-4 [[data-slot=dialog-header]+&]:mt-4",
        "max-sm:[&>:is(button,a)]:min-h-11 max-sm:[&>:is(button,a)]:max-w-full max-sm:[&>:is(button,a)]:whitespace-normal",
        className,
      )}
      {...props}
    />
  );
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  danger = false,
  busy = false,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel: string;
  danger?: boolean | undefined;
  busy?: boolean | undefined;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent
        className="max-w-sm"
        showClose={!busy}
        onEscapeKeyDown={(e) => { if (busy) e.preventDefault(); }}
        onInteractOutside={(e) => { if (busy) e.preventDefault(); }}
      >
        <DialogHeader className="sm:pl-6 sm:pt-6">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogFooter className="sm:px-6">
          <Button type="button" variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" variant={danger ? "destructive" : "default"} disabled={busy} onClick={onConfirm}>
            {busy ? "Working..." : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
