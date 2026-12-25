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
  dismissHref,
  forceInspect = false,
}: {
  guide: SetupGuideModel;
  dismissHref?: string | undefined;
  forceInspect?: boolean | undefined;
}) {
  const isShadowStore = useIsShadowStore();
  const [expandedInShadow, setExpandedInShadow] = useState(false);

  if (!guide.visible) return null;

  if (isShadowStore && !forceInspect && !expandedInShadow) {
    return (
      <div className="mb-4 flex items-center">
        <SetupGuideCollapsedPill isShadow onExpand={() => setExpandedInShadow(true)} />
      </div>
    );
  }

  const collapseAction = forceInspect && dismissHref ? (
    <Link
      href={dismissHref}
      prefetch={false}
      data-testid="setup-guide-dismiss"
      className="text-xs font-medium text-muted underline underline-offset-4 hover:text-fg"
    >
      Hide
    </Link>
  ) : isShadowStore && expandedInShadow ? (
    <button
      type="button"
      data-testid="setup-guide-dismiss"
      onClick={() => setExpandedInShadow(false)}
      className="cursor-pointer text-xs font-medium text-muted underline underline-offset-4 hover:text-fg"
    >
      Hide
    </button>
  ) : undefined;

  return <SetupGuideCard guide={guide} collapseAction={collapseAction} />;
}

/** Server-collapsed quiet confirmation pill rendered in the Home bar once the store has orders. */
export function HomeSetupCollapsedPill({ inspectHref }: { inspectHref: string }) {
  const isShadowStore = useIsShadowStore();
  return <SetupGuideCollapsedPill isShadow={isShadowStore} href={inspectHref} />;
}
