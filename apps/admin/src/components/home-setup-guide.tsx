"use client";

import Link from "next/link";
import { useState } from "react";
import { useFrameSlots, useIsShadowStore } from "./frame-page.tsx";
import { SetupGuideCard, SetupGuideCollapsedPill } from "./setup-guide.tsx";
import type { SetupGuideModel } from "../lib/setup-guide.ts";

/**
 * Quiet Day-0 -> Active/Shadow Setup Guide controller on Home.
 * - Day-0 stores (0 orders, not shadow) render the full SetupGuideCard directly.
 * - Shadow stores and unresolved Console stores start collapsed,
 *   offering a compact quiet pill to inspect setup on demand without nagging "Take payments".
 * - When opened explicitly via `?setup=1` on an active/shadow store, renders a quiet "Hide" link.
 */
export function HomeSetupGuide({
  guide,
  children,
  dismissHref,
  forceInspect = false,
}: {
  guide: SetupGuideModel;
  children?: React.ReactNode;
  dismissHref?: string | undefined;
  forceInspect?: boolean | undefined;
}) {
  const { isShadowStore = false, storeStatusLoading } = useFrameSlots();
  const [expanded, setExpanded] = useState(false);

  const [hidden, setHidden] = useState(false);
  if (!guide.visible) return null;

  if (hidden) return <><button type="button" className="mb-4 min-h-11 text-sm underline md:min-h-8" onClick={() => setHidden(false)}>Show setup guide</button>{children}</>;
  if (isShadowStore !== false && !forceInspect && !expanded) {
    return (
      <>
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <SetupGuideCollapsedPill isShadow={isShadowStore} onExpand={() => setExpanded(true)} />
          {storeStatusLoading && <span role="status" className="text-[13px] text-muted">Checking store status…</span>}
        </div>
        {!storeStatusLoading && children}
      </>
    );
  }

  const collapseAction = forceInspect && dismissHref ? (
    <Link
      href={dismissHref}
      prefetch={false}
      data-testid="setup-guide-dismiss"
      className="inline-flex min-h-11 min-w-11 items-center justify-center text-[13px] font-medium text-muted hover:text-fg md:min-h-8"
    >
      Hide
    </Link>
  ) : isShadowStore !== false && expanded ? (
    <button
      type="button"
      data-testid="setup-guide-dismiss"
      onClick={() => setExpanded(false)}
      className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center text-[13px] font-medium text-muted hover:text-fg md:min-h-8"
    >
      Hide
    </button>
  ) : <button type="button" className="min-h-11 min-w-11 text-[13px] font-medium text-muted md:min-h-8" onClick={() => setHidden(true)}>Hide</button>;

  return <SetupGuideCard guide={guide} collapseAction={collapseAction} />;
}

/** Server-collapsed quiet confirmation pill rendered in the Home bar once the store has orders. */
export function HomeSetupCollapsedPill({ inspectHref }: { inspectHref: string }) {
  const isShadowStore = useIsShadowStore();
  return <SetupGuideCollapsedPill isShadow={isShadowStore} href={inspectHref} />;
}
