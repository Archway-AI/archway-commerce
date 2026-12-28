"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "./page.tsx";

export function CopyButton({ value, label = "Copy", text = label, iconOnly = false, textLink = false, primary = false }: { value: string; label?: string; text?: string; iconOnly?: boolean; textLink?: boolean; primary?: boolean }) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  async function copy() {
    setCopied(false);
    setFailed(false);
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      // Without the clipboard API (an http page), select the text so the person can copy it by hand.
      const probe = document.createElement("textarea");
      probe.value = value;
      document.body.append(probe);
      probe.select();
      try {
        if (!document.execCommand("copy")) {
          setFailed(true);
          return;
        }
      } catch {
        setFailed(true);
        return;
      } finally {
        probe.remove();
      }
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  }
  return (
    <>
    <button type="button" onClick={copy} className={textLink ? "py-1 text-sm text-fg underline" : iconOnly ? "inline-flex size-7 items-center justify-center rounded-sm text-muted hover:bg-hover" : primary ? BUTTON_PRIMARY : BUTTON_SECONDARY} aria-label={`${label} to clipboard`}>
      {!textLink && (!primary || iconOnly) && (copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />)}
      <span className={iconOnly ? "sr-only" : undefined} aria-live="polite">{copied ? "Copied" : text}</span>
    </button>
    {failed && <label role="alert" className="block w-full text-xs text-danger">Copy manually
      <input readOnly value={value} onFocus={e => e.currentTarget.select()} className="block w-full text-fg" />
    </label>}
    </>
  );
}

/** A value that exists only in this response (a replacement gift card code, key, token or client secret): shown with a copy button and a warning. */
export function ShownOnce({
  label,
  value,
  warning,
  codeTestId,
  copyLabel = "Copy",
  copyInFooter = false,
}: {
  label: string;
  value: string;
  warning: string;
  codeTestId?: string;
  copyLabel?: string;
  copyInFooter?: boolean;
}) {
  return (
    <div className="space-y-2" data-testid="shown-once">
      <div role="status" className="banner banner-warn">
        <p className="font-medium text-fg">{warning}</p>
      </div>
      <p className="text-xs font-medium text-fg">{label}</p>
      <div className="flex flex-wrap items-center gap-2">
        <code
          data-testid={codeTestId}
          className="min-w-0 flex-1 break-all rounded-[var(--radius-md)] border border-line-strong bg-bg px-3 py-2 font-mono text-xs text-fg select-all"
        >
          {value}
        </code>
        {!copyInFooter && <CopyButton value={value} label={copyLabel} />}
      </div>
    </div>
  );
}
