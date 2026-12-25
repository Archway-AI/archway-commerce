import Link from "next/link";
import type { ReactNode } from "react";
import { ArrowRight, Check } from "lucide-react";
import { BUTTON_PRIMARY } from "./page.tsx";
import type { SetupGuideModel } from "../lib/setup-guide.ts";

/** Compact quiet confirmation pill shown on active or shadow stores so setup stays inspectable without nagging above live sales. */
export function SetupGuideCollapsedPill({
  isShadow = false,
  href,
  onExpand,
}: {
  isShadow?: boolean | undefined;
  href?: string | undefined;
  onExpand?: (() => void) | undefined;
}) {
  const statusLabel = isShadow ? "Shadow store" : "Store active";
  const content = (
    <>
      {isShadow ? (
        <span className="size-1.5 shrink-0 rounded-full bg-[var(--ds-warning-dot)]" aria-hidden />
      ) : (
        <Check className="size-3.5 shrink-0 text-success" aria-hidden />
      )}
      <span className="font-medium text-fg">{statusLabel}</span>
      <span className="text-dim" aria-hidden>·</span>
      <span className="text-muted group-hover:text-fg">Inspect setup</span>
    </>
  );
  const cls =
    "group inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-line bg-surface px-2.5 py-1 text-xs transition-colors hover:border-line-strong hover:bg-hover";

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
  const percent = total > 0 ? (guide.doneCount / total) * 100 : 0;

  return (
    <section
      data-testid="setup-guide"
      aria-labelledby="setup-guide-title"
      className="mb-6 rounded-[var(--radius-lg)] border border-line bg-surface"
    >
      <div className="flex flex-col gap-2.5 border-b border-line px-4 py-3.5 sm:px-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="setup-guide-title" className="text-sm font-semibold text-fg">
            Setup guide
          </h2>
          <div className="flex items-center gap-3">
            {total > 0 && (
              <p className="text-xs tabular-nums text-muted" data-testid="setup-guide-count">
                {guide.anyUnknown ? "-" : `${guide.doneCount} of ${total} complete`}
              </p>
            )}
            {collapseAction}
          </div>
        </div>
        {guide.readyMessage ? (
          <p className="text-xs font-medium text-fg" data-testid="setup-guide-ready">
            {guide.readyMessage}
          </p>
        ) : (
          <p className="text-xs text-muted">
            {total > 0 ? "A few steps to get this shop ready to sell." : "Optional steps for this store."}
          </p>
        )}
        {total > 0 && !guide.anyUnknown && (
          <div
            role="progressbar"
            aria-label="Setup progress"
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuenow={guide.doneCount}
            className="h-1.5 overflow-hidden rounded-full bg-line"
          >
            <div className="h-full rounded-full bg-primary" style={{ width: `${percent}%` }} />
          </div>
        )}
      </div>

      {total > 0 && (
        <div>
          <h3 id="setup-guide-needed" className="px-4 pt-3 text-xs font-medium text-muted sm:px-5">
            Needed to sell
          </h3>
          <ol aria-labelledby="setup-guide-needed" className="divide-y divide-line">
            {guide.needed.map((step, index) => {
              const state = step.done ? "done" : step.status === "unknown" ? "unknown" : step.current ? "current" : "upcoming";
              return (
                <li
                  key={step.id}
                  data-step={step.id}
                  data-state={state}
                  className="flex flex-wrap items-start gap-3 px-4 py-3.5 sm:px-5"
                >
                  <span
                    aria-hidden
                    className={
                      "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border text-[11px] font-medium tabular-nums " +
                      (step.done
                        ? "border-primary bg-primary text-on-primary"
                        : step.current
                          ? "border-primary text-primary"
                          : "border-line-strong text-muted")
                    }
                  >
                    {step.done ? <Check className="size-3" /> : index + 1}
                  </span>
                  <div className="flex min-w-0 flex-1 basis-[12rem] flex-col gap-1.5">
                    {step.done ? (
                      <p className="text-sm text-muted">
                        {step.title}
                        <span className="sr-only"> (complete)</span>
                      </p>
                    ) : step.current ? (
                      <>
                        <p className="text-sm font-semibold text-fg">{step.title}</p>
                        {step.detail ? <p className="text-xs text-muted">{step.detail}</p> : null}
                        <div className="pt-0.5">
                          <Link href={step.href} data-archway-action={step.action} className={BUTTON_PRIMARY}>
                            {step.ctaLabel}
                            <ArrowRight aria-hidden className="size-3.5" />
                          </Link>
                        </div>
                      </>
                    ) : (
                      <>
                        <div>
                          <Link href={step.href} data-archway-action={step.action} className="text-sm font-medium text-fg hover:underline">
                            {step.title}
                          </Link>
                        </div>
                        {step.detail ? <p className="text-xs text-muted">{step.detail}</p> : null}
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      )}

      {guide.optional.length > 0 && (
        <div className={total > 0 ? "border-t border-line px-4 py-3.5 sm:px-5" : "px-4 py-3.5 sm:px-5"}>
          <h3 id="setup-guide-optional" className="text-xs font-medium text-muted">
            When you are ready
          </h3>
          <ul aria-labelledby="setup-guide-optional" className="mt-2 flex flex-wrap gap-x-5 gap-y-2">
            {guide.optional.map((item) => (
              <li key={item.id}>
                <Link
                  href={item.href}
                  data-archway-action={item.action}
                  className="text-sm font-medium text-fg underline decoration-line-strong underline-offset-4 hover:decoration-fg"
                >
                  {item.label}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
