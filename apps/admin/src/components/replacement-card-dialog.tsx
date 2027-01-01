"use client";

import { useEffect } from "react";
import Link from "next/link";
import type { OnceValue } from "../lib/shown-once.ts";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog.tsx";
import { ShownOnce } from "./shown-once.tsx";

export type ReplacementCard = { code: OnceValue } | { cardId: string };

/**
 * The replacement gift card a refund funded (REFUNDUI1). Its code exists only in the refund's answer, so the dialog stays until the person says they
 * copied it: no Escape, no click outside, and leaving the page asks first. An answer with no code (a replay) links an owner to reissue it instead.
 */
export function ReplacementCardDialog({ card, onDone }: { card: ReplacementCard; onDone: () => void }) {
  const code = "code" in card ? card.code : null;
  useEffect(() => {
    if (!code) return;
    const beforeUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [code]);

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !code) onDone(); }}>
      <DialogContent
        showClose={false}
        aria-describedby={undefined}
        data-testid="refund-replacement-card"
        className="space-y-3 p-5 text-left"
        onEscapeKeyDown={(event) => { if (code) event.preventDefault(); }}
        onInteractOutside={(event) => { if (code) event.preventDefault(); }}
      >
        <DialogTitle className="text-base">Replacement gift card</DialogTitle>
        {code ? (
          <ShownOnce label={code.label} value={code.value} warning={code.warning} codeTestId="replacement-gift-card-code" copyLabel="Copy code" />
        ) : (
          <div role="status" className="banner banner-warn space-y-2">
            <p>This refund funded a replacement gift card. This response contains no code. An owner can reissue the code on the card.</p>
            <Link className="underline" href={`/gift-cards/${encodeURIComponent((card as { cardId: string }).cardId)}#reissue-code`}>Open replacement gift card</Link>
          </div>
        )}
        <div className="flex justify-end">
          <button type="button" onClick={onDone} className="rounded-[var(--radius-sm)] bg-fg px-4 min-h-8 py-1 text-sm font-medium text-bg">{code ? "I have copied it" : "Done"}</button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
