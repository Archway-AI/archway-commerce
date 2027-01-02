import type { ReactNode } from "react";
import { Badge as UiBadge } from "./ui/badge.tsx";

type Tone = "neutral" | "warning" | "success" | "info" | "critical";

function Badge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <UiBadge variant={tone}>
      {children}
    </UiBadge>
  );
}

const words = (s: string) => s.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

const PAYMENT: Record<string, { label: string; tone: Tone }> = {
  paid: { label: "Paid", tone: "neutral" },
  pending: { label: "Payment pending", tone: "warning" },
  authorized: { label: "Authorized", tone: "warning" },
  partially_paid: { label: "Partially paid", tone: "warning" },
  partially_refunded: { label: "Partially refunded", tone: "neutral" },
  refunded: { label: "Refunded", tone: "neutral" },
  voided: { label: "Voided", tone: "neutral" },
};
export function PaymentBadge({ status }: { status: string }) {
  const p = PAYMENT[status] ?? { label: words(status), tone: "neutral" as Tone };
  return <Badge tone={p.tone}>{p.label}</Badge>;
}

const FULFILLMENT: Record<string, { label: string; tone: Tone }> = {
  unfulfilled: { label: "Unfulfilled", tone: "warning" },
  partial: { label: "Partially fulfilled", tone: "warning" },
  partially_fulfilled: { label: "Partially fulfilled", tone: "warning" },
  fulfilled: { label: "Fulfilled", tone: "neutral" },
  restocked: { label: "Restocked", tone: "neutral" },
  cancelled: { label: "Cancelled", tone: "critical" },
};
export function FulfillmentBadge({ status }: { status: string }) {
  const f = FULFILLMENT[status] ?? { label: words(status), tone: "neutral" as Tone };
  return <Badge tone={f.tone}>{f.label}</Badge>;
}

const PRODUCT: Record<string, { label: string; tone: Tone }> = {
  active: { label: "Active", tone: "success" },
  draft: { label: "Draft", tone: "info" },
  unlisted: { label: "Unlisted", tone: "warning" },
  archived: { label: "Archived", tone: "neutral" },
};
export function ProductStatusBadge({ status }: { status: string }) {
  const p = PRODUCT[status.toLowerCase()] ?? { label: words(status), tone: "neutral" as Tone };
  return <Badge tone={p.tone}>{p.label}</Badge>;
}

const DISCOUNT: Record<string, { label: string; tone: Tone }> = {
  active: { label: "Active", tone: "success" },
  scheduled: { label: "Scheduled", tone: "warning" },
  expired: { label: "Expired", tone: "neutral" },
};
export function DiscountStatusBadge({ status }: { status: string }) {
  const p = DISCOUNT[status] ?? { label: words(status), tone: "neutral" as Tone };
  return <Badge tone={p.tone}>{p.label}</Badge>;
}

/** Any other short label (Held, Open, Subscribed ...). */
export function PlainBadge({ label, tone = "neutral" }: { label: string; tone?: Tone }) {
  return <Badge tone={tone}>{label}</Badge>;
}
