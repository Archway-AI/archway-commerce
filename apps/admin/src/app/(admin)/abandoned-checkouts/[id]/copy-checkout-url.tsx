"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { BUTTON_QUIET } from "../../../../components/page.tsx";

export function CopyCheckoutUrlButton({
  url,
  compact = false,
}: {
  url: string | null;
  compact?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  if (!url) return null;

  async function copy() {
    if (!url) return;
    await navigator.clipboard?.writeText(url).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  return (
    <button
      type="button"
      onClick={() => void copy()}
      data-testid="copy-checkout-url"
      className={compact ? "inline-flex items-center gap-1 text-xs font-medium text-fg underline underline-offset-4 hover:text-muted" : BUTTON_QUIET}
      title={url}
    >
      {copied ? <Check className="mr-1 size-3.5" aria-hidden /> : <Copy className="mr-1 size-3.5" aria-hidden />}
      {copied ? "Copied checkout URL" : "Copy checkout URL"}
    </button>
  );
}
