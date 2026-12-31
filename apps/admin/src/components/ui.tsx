import { Card as SharedCard, CardContent, CardDescription, CardHeader, CardTitle, EmptyState as SharedEmptyState } from "@archwayai/ui/ui";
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
  flush,
  title,
  description,
  actions,
  children,
  className = "",
}: {
  flush?: boolean;
  id?: string | undefined;
  title?: string | undefined;
  description?: string | undefined;
  actions?: ReactNode | undefined;
  children: ReactNode;
  className?: string | undefined;
}) {
  return (
    <SharedCard id={id} className={`min-w-0 scroll-mt-4 ${className}`}>
      {(title || actions) && (
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
          <div>
            {title && <CardTitle>{title}</CardTitle>}
            {description && <CardDescription>{description}</CardDescription>}
          </div>
          {actions && <div className="flex items-center gap-2">{actions}</div>}
        </CardHeader>
      )}
      {flush ? children : <CardContent>{children}</CardContent>}
    </SharedCard>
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
      <p className="text-[13px] leading-[18px] text-muted">{label}</p>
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

export function StatusBadge({ label, tone = "neutral", capitalize = true }: { label: string; tone?: BadgeTone | undefined; capitalize?: boolean }) {
  const variant = tone === "danger" ? "critical" : tone;
  return (
    <Badge variant={variant} className={capitalize ? "capitalize" : undefined}>
      {label.replace(/_/g, " ")}
    </Badge>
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
  return <SharedEmptyState title={title} description={description}>{action}</SharedEmptyState>;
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
