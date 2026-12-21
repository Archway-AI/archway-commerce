import type { ReactNode } from "react";

export type StatusTone = "neutral" | "info" | "warning" | "success" | "danger";

const TONES: Record<StatusTone, string> = {
  neutral: "bg-surface-strong text-fg",
  info: "bg-info/15 text-info",
  warning: "bg-warning/15 text-warning",
  success: "bg-success/15 text-success",
  danger: "bg-danger/15 text-danger",
};

/** A dot and a tinted background use the same color for each state across inventory pages. */
export function StatusBadge({ label, tone = "neutral", children }: { label?: string; tone?: StatusTone; children?: ReactNode }) {
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ${TONES[tone]}`}>
      <span aria-hidden className="size-1.5 rounded-full bg-current" />
      {label ?? children}
    </span>
  );
}
