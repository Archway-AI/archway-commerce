"use client";

import { useEffect } from "react";
import { Button } from "@archwayai/ui/ui";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.tsx";
import Link from "next/link";
import type { OnceValue } from "../lib/shown-once.ts";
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
    <Dialog open>
      <DialogContent showClose={false} aria-describedby={undefined} data-testid="refund-replacement-card"
        onEscapeKeyDown={event => event.preventDefault()} onInteractOutside={event => event.preventDefault()}>
        <DialogHeader><DialogTitle>Replacement gift card</DialogTitle></DialogHeader>
        <div className="py-3">
        {code ? (
          <ShownOnce label={code.label} value={code.value} warning={code.warning} codeTestId="replacement-gift-card-code" copyLabel="Copy code" />
        ) : (
          <div role="status" className="text-sm">
            <p>The refund funded a replacement gift card. An owner can reissue the code.</p>
          </div>
        )}
        </div>
        <DialogFooter>
          <Button type="button" variant={code ? "primary" : "secondary"} onClick={onDone}>{code ? "I have copied it" : "Done"}</Button>
          {"cardId" in card && <Link className="rounded-md bg-primary inline-flex min-h-8 items-center px-3 text-[13px] font-medium text-on-primary" href={`/gift-cards/${encodeURIComponent(card.cardId)}#reissue-code`}>Open gift card</Link>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
