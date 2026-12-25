import { Circle, CircleDot } from "lucide-react";
import type { ReactNode } from "react";
import { Badge as UiBadge } from "./ui/badge.tsx";

// Apply the admin status colors to the shadcn Badge.
type Tone = "neutral" | "warning" | "success" | "info" | "critical";

function Badge({ tone, icon, children }: { tone: Tone; icon?: ReactNode; children: ReactNode }) {
  return (
    <UiBadge variant={tone}>
      {icon}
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
  return <Badge tone={p.tone} icon={<Circle className="size-2 fill-current" aria-hidden />}>{p.label}</Badge>;
}

const FULFILLMENT: Record<string, { label: string; tone: Tone; icon: "open" | "half" | "none" }> = {
  unfulfilled: { label: "Unfulfilled", tone: "warning", icon: "open" },
  partial: { label: "Partially fulfilled", tone: "warning", icon: "half" },
  partially_fulfilled: { label: "Partially fulfilled", tone: "warning", icon: "half" },
  fulfilled: { label: "Fulfilled", tone: "neutral", icon: "none" },
  restocked: { label: "Restocked", tone: "neutral", icon: "none" },
  cancelled: { label: "Cancelled", tone: "critical", icon: "none" },
};
export function FulfillmentBadge({ status }: { status: string }) {
  const f = FULFILLMENT[status] ?? { label: words(status), tone: "neutral" as Tone, icon: "none" as const };
  const icon = f.icon === "open" ? <Circle className="size-3" aria-hidden /> : f.icon === "half" ? <CircleDot className="size-3" aria-hidden /> : null;
  return <Badge tone={f.tone} icon={icon}>{f.label}</Badge>;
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
