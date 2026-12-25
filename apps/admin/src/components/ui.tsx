import Link from "next/link";
import type { ReactNode } from "react";
import { Page } from "./page.tsx";
import { Badge } from "./ui/badge.tsx";

/** Legacy header props over the Page frame, so every screen shares one header while it migrates to <Page>. */
export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: string | undefined;
  actions?: ReactNode | undefined;
}) {
  return <Page title={title} subtitle={description} primary={actions} />;
}

export function Card({
  id,
  title,
  description,
  actions,
  children,
  className = "",
}: {
  id?: string | undefined;
  title?: string | undefined;
  description?: string | undefined;
  actions?: ReactNode | undefined;
  children: ReactNode;
  className?: string | undefined;
}) {
  return (
    <section id={id} className={`scroll-mt-4 rounded-[var(--radius-lg)] border border-line bg-surface ${className}`}>
      {(title || actions) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 sm:px-5">
          <div>
            {title && <h2 className="text-sm font-semibold text-fg">{title}</h2>}
            {description && <p className="mt-0.5 text-xs text-muted">{description}</p>}
          </div>
          {actions && <div className="flex items-center gap-2">{actions}</div>}
        </div>
      )}
      <div className="p-4 sm:p-5">{children}</div>
    </section>
  );
}

export function StatCard({
  label,
  value,
  hint,
  href,
}: {
  label: string;
  value: string;
  hint?: string | undefined;
  href?: string | undefined;
}) {
  const inner = (
    <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-4 transition-colors hover:border-line-strong">
      <p className="text-xs font-medium text-muted">{label}</p>
      <p className="mt-1.5 text-2xl font-semibold tracking-tight text-fg tabular-nums">{value}</p>
      {hint && <p className="mt-1 text-xs text-dim">{hint}</p>}
    </div>
  );
  if (href) {
    return (
      <Link href={href} prefetch={false} className="block focus-visible:rounded-[var(--radius-lg)]">
        {inner}
      </Link>
    );
  }
  return inner;
}

export type BadgeTone = "neutral" | "success" | "warning" | "danger" | "info";

export function StatusBadge({ label, tone = "neutral" }: { label: string; tone?: BadgeTone | undefined }) {
  const variant = tone === "danger" ? "critical" : tone;
  return (
    <Badge variant={variant} className="capitalize">
      {label.replace(/_/g, " ")}
    </Badge>
  );
}

export function ComingSoonBanner({
  area,
  missingApi,
  detail,
}: {
  area: string;
  missingApi: string;
  detail?: string | undefined;
}) {
  return (
    <div role="status" className="banner banner-warn mb-6">
      <p className="font-medium text-fg">Coming soon — {area}</p>
      <p className="mt-0.5 text-xs text-muted">
        Engine endpoint <code className="font-mono text-fg">{missingApi}</code> is not yet available on{" "}
        <code className="font-mono">/admin/v1</code>.{" "}
        {detail ?? "This view is shown read-only until the engine exposes it."}
      </p>
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode | undefined;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-[var(--radius-lg)] border border-dashed border-line-strong bg-surface px-6 py-12 text-center">
      <p className="text-sm font-semibold text-fg">{title}</p>
      <p className="mt-1 max-w-md text-xs text-muted">{description}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function PaginationBar({
  page,
  totalPages,
  total,
  label,
  prevHref,
  nextHref,
}: {
  page: number;
  totalPages: number;
  total: number;
  label: string;
  prevHref?: string | undefined;
  nextHref?: string | undefined;
}) {
  return (
    <div className="flex items-center justify-between border-t border-line px-4 py-3 text-xs text-muted">
      <span>
        Page {page} of {totalPages} ({total} {label})
      </span>
      <div className="flex gap-2">
        {prevHref && (
          <Link
            href={prevHref}
            prefetch={false}
            className="rounded-[var(--radius-sm)] border border-line-strong px-2.5 py-1 font-medium text-fg hover:bg-hover"
          >
            Previous
          </Link>
        )}
        {nextHref && (
          <Link
            href={nextHref}
            prefetch={false}
            className="rounded-[var(--radius-sm)] border border-line-strong px-2.5 py-1 font-medium text-fg hover:bg-hover"
          >
            Next
          </Link>
        )}
      </div>
    </div>
  );
}

export function financialTone(status: string): BadgeTone {
  switch (status) {
    case "paid":
      return "success";
    case "partially_refunded":
    case "partially_paid":
    case "authorized":
    case "pending":
      return "warning";
    case "refunded":
    case "voided":
      return "danger";
    default:
      return "neutral";
  }
}

export function approvalTone(status: string): BadgeTone {
  switch (status) {
    case "executed":
    case "approved":
      return "success";
    case "pending":
    case "outcome_unknown":
      return "warning";
    case "rejected":
    case "failed":
    case "expired":
      return "danger";
    default:
      return "neutral";
  }
}

export function subscriptionTone(status: string): BadgeTone {
  switch (status) {
    case "active":
      return "success";
    case "paused":
      return "warning";
    case "cancelled":
    case "failed":
    case "expired":
      return "danger";
    default:
      return "neutral";
  }
}

/** One component for every screen the engine cannot serve yet, so switching a screen on later is one line. */
export function PlaceholderPage({
  title,
  description,
  missing,
}: {
  title: string;
  description: string;
  missing: string;
}) {
  return (
    <div>
      <PageHeader title={title} description={description} />
      <EmptyState title={`${title} is not available yet`} description={missing} />
    </div>
  );
}

export function fulfillmentTone(status: string): BadgeTone {
  switch (status) {
    case "fulfilled":
      return "success";
    case "partial":
    case "partially_fulfilled":
    case "unfulfilled":
      return "warning";
    default:
      return "neutral";
  }
}

export function productStatusTone(status: string): BadgeTone {
  return status === "active" ? "success" : status === "draft" ? "info" : "neutral";
}
