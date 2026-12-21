"use client";

// Shared settings controls include the section info icon, the summary row (label, value and chevron) that opens an
// editor, and the dialog that editor lives in. The section card and the page frame are in settings-screen.tsx; the save bar is save-bar.tsx.
import { ChevronRight, Info } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "./page.tsx";

/** The (i) beside a section title. A click opens the help, so it works by touch too. */
export function InfoTip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger aria-label={`About ${label}`} className="inline-flex size-6 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg">
        <Info className="size-3.5" aria-hidden />
      </PopoverTrigger>
      <PopoverContent className="max-w-xs text-xs">{children}</PopoverContent>
    </Popover>
  );
}

/** Separate summary rows with a divider. */
export function SummaryList({ children, label }: { children: ReactNode; label?: string | undefined }) {
  return <ul aria-label={label} className="divide-y divide-line overflow-hidden rounded-[var(--radius-md)] border border-line">{children}</ul>;
}

type RowTarget = { href: string; onClick?: undefined } | { onClick: () => void; href?: undefined } | { href?: undefined; onClick?: undefined };

/**
 * One summary row: a label, the current value under it (or at the right), and a chevron when it opens something. With neither href nor
 * onClick it is a plain row that shows a value, with no chevron, so a row never looks clickable when it is not.
 */
export function SummaryRow({ label, value, aside, icon, ...target }: { label: string; value?: ReactNode; aside?: ReactNode; icon?: ReactNode } & RowTarget) {
  const body = (
    <>
      {icon ? <span className="shrink-0 text-muted">{icon}</span> : null}
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-fg">{label}</span>
        {value !== undefined && value !== null && value !== "" ? <span className="block break-words text-xs text-muted">{value}</span> : null}
      </span>
      {aside ? <span className="shrink-0 text-sm text-muted">{aside}</span> : null}
      {target.href || target.onClick ? <ChevronRight className="size-4 shrink-0 text-muted" aria-hidden /> : null}
    </>
  );
  const cls = "flex min-h-12 w-full items-center gap-3 px-3 py-2.5 text-left";
  if (target.href) return <li><Link href={target.href} className={`${cls} hover:bg-hover`}>{body}</Link></li>;
  if (target.onClick) return <li><button type="button" onClick={target.onClick} className={`${cls} hover:bg-hover`}>{body}</button></li>;
  return <li className={cls}>{body}</li>;
}

/**
 * The editor a summary row opens. Cancel closes it and leaves the values as they were; Done keeps the edits in the page form, so the page's one
 * save bar saves them with the other fields.
 */
export function EditDialog({
  open, title, description, onCancel, onDone, children, wide,
}: {
  open: boolean; title: string; description?: string | undefined; onCancel: () => void; onDone: () => void; children: ReactNode; wide?: boolean | undefined;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onCancel(); }}>
      <DialogContent className={wide ? "max-w-2xl" : "max-w-lg"} {...(description ? {} : { "aria-describedby": undefined })}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description ? <DialogDescription>{description}</DialogDescription> : null}
        </DialogHeader>
        <div className="space-y-4 px-4 py-4">{children}</div>
        <DialogFooter>
          <button type="button" onClick={onCancel} className={BUTTON_SECONDARY}>Cancel</button>
          <button type="button" onClick={onDone} className={BUTTON_PRIMARY}>Done</button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Display a read-only placeholder for a section the engine does not support yet. */
export function NotAvailableRow({ label, reason }: { label: string; reason: string }) {
  return <SummaryRow label={label} value={reason} aside={<span className="text-xs">Not available yet</span>} />;
}
