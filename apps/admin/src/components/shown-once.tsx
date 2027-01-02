"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { BUTTON_SECONDARY } from "./page.tsx";

export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      // Without the clipboard API (an http page), select the text so the person can copy it by hand.
      const probe = document.createElement("textarea");
      probe.value = value;
      document.body.append(probe);
      probe.select();
      document.execCommand("copy");
      probe.remove();
    }
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setCopied(false);
    }, 2000);
  }
  return (
    <button type="button" onClick={copy} className={BUTTON_SECONDARY} aria-label={`${label} to clipboard`}>
      {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
      {copied ? "Copied" : label}
    </button>
  );
}

/** A value that exists only in this response (a replacement gift card code, key, token or client secret): shown with a copy button and a warning. */
export function ShownOnce({
  label,
  value,
  warning,
  codeTestId,
  copyLabel = "Copy",
}: {
  label: string;
  value: string;
  warning: string;
  codeTestId?: string;
  copyLabel?: string;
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
        <CopyButton value={value} label={copyLabel} />
      </div>
    </div>
  );
}
