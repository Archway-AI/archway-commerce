"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@archwayai/ui/ui";
import { ConfirmDialog } from "./ui/dialog.tsx";
import { TitleSlot } from "./frame-page.tsx";

const leaveEvent = "commerce:leave";

export function requestLeave(navigate: () => void) {
  const event = new CustomEvent(leaveEvent, { cancelable: true, detail: navigate });
  if (window.dispatchEvent(event)) navigate();
}

export function SaveBar({
  dirty,
  guard = false,
  saving = false,
  disabled = false,
  saveDisabled = false,
  saveLabel = "Save",
  alwaysVisible = false,
  hideDiscard = false,
  secondary,
  afterSave,
  onSave,
  onDiscard,
  action,
  note,
}: {
  dirty: boolean;
  guard?: boolean;
  disabled?: boolean;
  saveLabel?: string;
  alwaysVisible?: boolean;
  hideDiscard?: boolean;
  secondary?: React.ReactNode;
  afterSave?: React.ReactNode;
  saving?: boolean | undefined;
  saveDisabled?: boolean | undefined;
  onSave: () => void;
  onDiscard?: (() => void) | undefined;
  action: string;
  note?: string | undefined;
  gutter?: "page" | "settings" | "inset";
}) {
  if (!dirty && !alwaysVisible && action !== "cm.product.update") return null;
  return (
    <>
      <LeaveGuard dirty={dirty || guard} />
      <TitleSlot>
        <div role="region" aria-label={dirty ? "Unsaved changes" : alwaysVisible ? "Page actions" : "Product actions"} data-testid="save-bar" className="flex flex-wrap items-center gap-2">
          {secondary}
          {dirty && onDiscard && !hideDiscard && <Button size="sm" variant="secondary" disabled={saving} onClick={onDiscard}>Discard</Button>}
          <Button size="sm" variant="primary" className={alwaysVisible && !saving ? "disabled:opacity-100" : undefined} disabled={!dirty || saving || disabled || saveDisabled} onClick={onSave} data-archway-action={action}>
            {saving ? "Saving…" : saveLabel}
          </Button>
          {afterSave}
        </div>
      </TitleSlot>
      {dirty && note && <p role="status" className="mb-3 text-sm text-muted" data-testid="save-bar-note">{note}</p>}
    </>
  );
}

export function LeaveGuard({ dirty, description = "Changes you made are not saved." }: { dirty: boolean; description?: string }) {
  const [pending, setPending] = useState<{ navigate: () => void } | null>(null);
  const leaving = useRef(false);
  const clearTimer = useRef<number | null>(null);

  useEffect(() => {
    if (!dirty) return;
    leaving.current = false;
    const ask = (event: Event, navigate: () => void) => {
      if (leaving.current || event.defaultPrevented || event.cancelable === false) return;
      event.preventDefault();
      event.stopPropagation();
      // Other guards on the same target, such as the menu editor's Back prompt, must not ask a second time.
      event.stopImmediatePropagation?.();
      setPending({ navigate });
    };
    const onUnload = (event: BeforeUnloadEvent) => {
      if (leaving.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    const onClick = (event: MouseEvent) => {
      if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
      // An SVG link has no click() to replay, so it is left to the browser.
      if (!link || typeof link.click !== "function" || link.target === "_blank" || link.hasAttribute("download")) return;
      if (link.getAttribute("href")?.startsWith("#")) return;
      const href = link.href;
      ask(event, () => {
        // Give the original link its normal client-side navigation after confirmation.
        if (link.isConnected === false || link.href !== href) {
          window.location.assign(href);
          return;
        }
        try {
          link.click();
        } finally {
          // A full-page load runs beforeunload as click() returns. Guard again only after this turn.
          if (clearTimer.current !== null) window.clearTimeout(clearTimer.current);
          clearTimer.current = window.setTimeout(() => {
            clearTimer.current = null;
            leaving.current = false;
          }, 0);
        }
      });
    };
    const onLeave = (event: Event) => ask(event, (event as CustomEvent<() => void>).detail);
    // Same-document Back and Forward skip beforeunload in browsers with client-side routing.
    const navigation = (window as Window & { navigation?: EventTarget }).navigation;
    const onNavigate = (event: Event) => {
      const { navigationType, destination } = event as Event & {
        navigationType: string; destination: { sameDocument: boolean; url: string };
      };
      if (navigationType === "traverse" && destination.sameDocument) {
        ask(event, () => window.location.assign(destination.url));
      }
    };
    navigation?.addEventListener("navigate", onNavigate);
    window.addEventListener("beforeunload", onUnload);
    window.addEventListener(leaveEvent, onLeave);
    document.addEventListener("click", onClick, true);
    return () => {
      navigation?.removeEventListener("navigate", onNavigate);
      window.removeEventListener("beforeunload", onUnload);
      window.removeEventListener(leaveEvent, onLeave);
      document.removeEventListener("click", onClick, true);
      if (clearTimer.current !== null) window.clearTimeout(clearTimer.current);
    };
  }, [dirty]);

  return (
    <ConfirmDialog
      open={dirty && pending !== null}
      onOpenChange={() => setPending(null)}
      title="Leave this page?"
      description={description}
      confirmLabel="Leave page"
      danger
      onConfirm={() => {
        leaving.current = true;
        setPending(null);
        pending?.navigate();
      }}
    />
  );
}
