import Link from "next/link";
import type { ReactNode } from "react";
import { Card, CardHeader, CardTitle } from "@archwayai/ui/ui";
import { BUTTON_PRIMARY } from "./page.tsx";
import type { SetupGuideModel } from "../lib/setup-guide.ts";

/** Compact quiet confirmation pill shown on active or shadow stores so setup stays inspectable without nagging above live sales. */
export function SetupGuideCollapsedPill({
  isShadow = false,
  href,
  onExpand,
}: {
  isShadow?: boolean | null | undefined;
  href?: string | undefined;
  onExpand?: (() => void) | undefined;
}) {
  const statusLabel = isShadow ? "Test store" : "Store active";
  const content = (
    <>
      {isShadow !== null && (
        <>
          <span className={isShadow ? "size-1.5 shrink-0 rounded-full bg-[var(--ds-warning-dot)]" : "size-1.5 shrink-0 rounded-full bg-dim"} aria-hidden />
          <span className="font-medium text-fg">{statusLabel}</span>
          <span className="text-dim" aria-hidden>·</span>
        </>
      )}
      <span className="text-muted group-hover:text-fg">Inspect setup</span>
    </>
  );
  const cls =
    "group inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap md:min-h-8 rounded-full border border-line bg-surface px-2.5 py-1 text-[13px] transition-colors hover:border-line-strong hover:bg-hover";

  if (onExpand) {
    return (
      <button
        type="button"
        data-testid="setup-guide-collapsed"
        data-archway-action="home.setup_inspect"
        onClick={onExpand}
        className={`${cls} cursor-pointer`}
      >
        {content}
      </button>
    );
  }
  return (
    <Link
      href={href ?? "/?setup=1"}
      prefetch={false}
      data-testid="setup-guide-collapsed"
      data-archway-action="home.setup_inspect"
      className={cls}
    >
      {content}
    </Link>
  );
}

/** Home setup guide for a new shop: required steps that tick themselves, plus optional links. */
export function SetupGuideCard({
  guide,
  collapseAction,
}: {
  guide: SetupGuideModel;
  collapseAction?: ReactNode | undefined;
}) {
  if (!guide.visible) return null;
  const total = guide.needed.length;

  return (
    <section
      data-testid="setup-guide"
      aria-labelledby="setup-guide-title"
      className="mb-6 max-w-3xl space-y-5"
    >
      <div className="rounded-[var(--radius-lg)] border border-line bg-surface">
      <div className="flex flex-col gap-2.5 px-4 py-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h2 id="setup-guide-title" className="text-sm font-medium text-fg">
              Get ready to sell
            </h2>
            {total > 0 && (
              <p className="text-[13px] tabular-nums text-muted" data-testid="setup-guide-count">
                {guide.anyUnknown ? "Progress unavailable" : `${guide.doneCount} of ${total} steps done`}
              </p>
            )}
          </div>
          {collapseAction}
        </div>
        {guide.readyMessage ? (
          <p className="text-[13px] font-medium text-fg" data-testid="setup-guide-ready">
            {guide.readyMessage}
          </p>
        ) : null}
      </div>

      {total > 0 && !guide.anyUnknown && (
        <div role="progressbar" aria-labelledby="setup-guide-title" aria-valuemin={0}
          aria-valuemax={total} aria-valuenow={guide.doneCount} className="h-1 bg-line">
          <div className="h-full bg-fg" style={{ width: `${100 * guide.doneCount / total}%` }} />
        </div>
      )}
      {total > 0 && (
        <div>
          <h3 id="setup-guide-needed" className="sr-only">
            Needed to sell
          </h3>
          <ol aria-labelledby="setup-guide-needed" className="divide-y divide-line">
            {guide.needed.map((step) => {
              const state = step.done ? "done" : step.status === "unknown" ? "unknown" : step.current ? "current" : "upcoming";
              return (
                <li
                  key={step.id}
                  data-step={step.id}
                  data-state={state}
                  className="flex flex-wrap items-center gap-3 px-4 py-3"
                >
                  <span aria-hidden className="size-4 shrink-0 rounded-full border border-line-strong" />
                  <div className="flex min-w-0 flex-1 basis-[12rem] flex-col gap-0.5">
                    {step.done || step.current ? (
                      <>
                        <p className="text-sm font-medium text-fg">{step.title}</p>
                        {step.detail ? <p className="text-[13px] text-muted">{step.detail}</p> : null}
                      </>
                    ) : (
                      <>
                        <div>
                          <Link href={step.href} data-archway-action={step.action} className="text-sm font-medium text-fg hover:underline">
                            {step.title}
                          </Link>
                        </div>
                        {step.detail ? <p className="text-[13px] text-muted">{step.detail}</p> : null}
                      </>
                    )}
                  </div>
                  {step.done && <span className="text-[13px] font-medium text-muted">Done</span>}
                  {!step.done && (
                    <div className="pt-0.5">
                      <Link href={step.href} data-archway-action={step.action} className={step.current && step.id === "product" ? BUTTON_PRIMARY : "rounded-[var(--radius-sm)] border border-line px-3 py-1.5 text-[13px] font-medium"}>
                        {step.ctaLabel}
                      </Link>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        </div>
      )}

      </div>
      {guide.optional.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle id="setup-guide-optional" className="text-sm">When you are ready</CardTitle>
          </CardHeader>
          <ul aria-labelledby="setup-guide-optional" className="divide-y divide-line">
            {guide.optional.map((item) => (
              <li key={item.id}>
                <Link
                  href={item.href}
                  data-archway-action={item.action}
                  className="flex px-4 min-h-10 items-center justify-between gap-3 text-sm font-medium text-fg hover:underline"
                >
                  <span className="py-3">{item.label}
                    <span className="block text-[13px] font-normal text-muted">{{
                      shipping: "Where you ship and what it costs",
                      taxes: "Where you collect tax",
                      discount: "A code or an automatic offer",
                      page: "Such as shipping times or your story",
                      people: "Staff who help run the store",
                      "storefront-token": null,
                      "api-keys": null,
                    }[item.id]}</span>
                  </span>
                  <span aria-hidden>›</span>
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </section>
  );
}
