"use client";

import Link from "next/link";
import { useState } from "react";
import { useIsShadowStore } from "./frame-page.tsx";
import { SetupGuideCard, SetupGuideCollapsedPill } from "./setup-guide.tsx";
import type { SetupGuideModel } from "../lib/setup-guide.ts";

/**
 * Quiet Day-0 -> Active/Shadow Setup Guide controller on Home.
 * - Day-0 stores (0 orders, not shadow) render the full SetupGuideCard directly.
 * - Shadow stores with 0 orders automatically collapse once Console reports isShadowStore=true,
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
  const isShadowStore = useIsShadowStore();
  const [expandedInShadow, setExpandedInShadow] = useState(false);

  const [hidden, setHidden] = useState(false);
  if (!guide.visible) return null;

  if (hidden) return <><button type="button" className="mb-4 text-sm underline" onClick={() => setHidden(false)}>Show setup guide</button>{children}</>;
  if (isShadowStore && !forceInspect && !expandedInShadow) {
    return (
      <><div className="mb-4 flex items-center">
        <SetupGuideCollapsedPill isShadow onExpand={() => setExpandedInShadow(true)} />
      </div>{children}</>
    );
  }

  const collapseAction = forceInspect && dismissHref ? (
    <Link
      href={dismissHref}
      prefetch={false}
      data-testid="setup-guide-dismiss"
      className="text-xs font-medium text-muted hover:text-fg"
    >
      Hide
    </Link>
  ) : isShadowStore && expandedInShadow ? (
    <button
      type="button"
      data-testid="setup-guide-dismiss"
      onClick={() => setExpandedInShadow(false)}
      className="cursor-pointer text-xs font-medium text-muted hover:text-fg"
    >
      Hide
    </button>
  ) : <button type="button" className="text-[13px] font-medium text-muted" onClick={() => setHidden(true)}>Hide</button>;

  return <SetupGuideCard guide={guide} collapseAction={collapseAction} />;
}

/** Server-collapsed quiet confirmation pill rendered in the Home bar once the store has orders. */
export function HomeSetupCollapsedPill({ inspectHref }: { inspectHref: string }) {
  const isShadowStore = useIsShadowStore();
  return <SetupGuideCollapsedPill isShadow={isShadowStore} href={inspectHref} />;
}
