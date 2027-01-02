import { formatRefundAmount } from "./format.ts";

export type OnceValue = {
  field: "giftCardCode";
  label: string;
  value: string;
  warning: string;
};

const ONCE_FIELDS = new Set(["giftCardCode", "key", "clientSecret", "accessToken", "token"]);

type RefundAllocation = {
  tender?: unknown;
  giftCardId?: unknown;
  amountMinor?: unknown;
  lastCharacters?: unknown;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function replacementAllocation(body: Record<string, unknown> | null) {
  const allocation: RefundAllocation[] = Array.isArray(body?.allocation) ? body.allocation : [];
  return allocation.find((item) => item?.tender === "replacement_gift_card");
}

export function replacementGiftCardId(body: unknown): string | null {
  const id = replacementAllocation(asRecord(body))?.giftCardId;
  return typeof id === "string" && id ? id : null;
}

function replacementCardLabel(body: Record<string, unknown>): string {
  const replacement = replacementAllocation(body);
  const refund = asRecord(body.refund);
  const currency = typeof refund?.currency === "string" ? refund.currency : undefined;
  if (replacement && (typeof replacement.amountMinor === "string" || typeof replacement.amountMinor === "number")) {
    const amount = formatRefundAmount(replacement.amountMinor, currency) ?? "Amount unavailable";
    return `Replacement gift card code (${amount})`;
  }
  return "Replacement gift card code";
}

export function extractReplacementGiftCard(body: unknown): OnceValue | null {
  const result = asRecord(body);
  if (!result || typeof result.giftCardCode !== "string" || !result.giftCardCode.trim()) return null;
  return {
    field: "giftCardCode",
    label: replacementCardLabel(result),
    value: result.giftCardCode,
    warning: "Copy this code now. It will not be shown again.",
  };
}

function formatAllocationItem(item: RefundAllocation, currency: unknown): string | null {
  if (!item || typeof item !== "object") return null;
  const amount = typeof item.amountMinor === "string" || typeof item.amountMinor === "number"
    ? formatRefundAmount(item.amountMinor, currency) ?? "Amount unavailable"
    : null;
  const tail = typeof item.lastCharacters === "string" && item.lastCharacters ? ` ····${item.lastCharacters}` : "";
  if (item.tender === "replacement_gift_card") return `Replacement gift card${tail}${amount ? ` (${amount})` : ""}`;
  if (item.tender === "gift_card") return `Gift card${tail}${amount ? ` (${amount})` : ""}`;
  if (item.tender === "stripe") return `Card (Stripe)${amount ? ` (${amount})` : ""}`;
  return null;
}

function formatPlainValue(v: unknown): string {
  if (v === null || v === undefined) return "—";
  if (Array.isArray(v)) return `${v.length} item${v.length === 1 ? "" : "s"}`;
  if (typeof v === "object") {
    const parts = Object.entries(v as Record<string, unknown>)
      .filter(([k, x]) => !ONCE_FIELDS.has(k) && x !== null && x !== undefined && typeof x !== "object")
      .map(([k, x]) => `${k}: ${String(x)}`);
    return parts.join(", ") || "—";
  }
  return String(v);
}

/** Plain summary rows for `result.body` returned by /approvals/:id/execute or /approve, excluding one-time secrets shown separately. */
export function summarizeResultBody(body: unknown, refundOnly = false): { rows: { label: string; value: string }[]; error: string | null } {
  const rec = asRecord(body);
  if (!rec) return { rows: [], error: null };
  const error = typeof rec.error === "string" && rec.error.trim() ? rec.error.trim() : null;
  const rows: { label: string; value: string }[] = [];

  const refund = asRecord(rec.refund);
  const order = asRecord(rec.order);
  if (refund) {
    const currency = refund.currency;
    if (order && (typeof order.number === "number" || typeof order.number === "string")) {
      rows.push({ label: "Order", value: `#${order.number}` });
    }
    const status = typeof refund.status === "string" ? ` (${refund.status})` : "";
    const amount = formatRefundAmount(refund.amountMinor, currency) ?? "Amount unavailable";
    rows.push({ label: "Refund", value: `${amount}${status}` });
    if (Array.isArray(rec.allocation)) {
      const parts = (rec.allocation as RefundAllocation[])
        .map((a) => formatAllocationItem(a, currency))
        .filter((s): s is string => Boolean(s));
      if (parts.length > 0) rows.push({ label: "Allocation", value: parts.join(", ") });
    }
    return { rows, error };
  }

  // A refund error may contain private fields. Never fall back to listing its raw response.
  if (refundOnly) return { rows, error };
  for (const [k, v] of Object.entries(rec)) {
    if (ONCE_FIELDS.has(k) || k === "error" || k === "userErrors") continue;
    const label = k.replace(/([A-Z])/g, " $1").replace(/_/g, " ").trim();
    rows.push({ label: label.charAt(0).toUpperCase() + label.slice(1).toLowerCase(), value: formatPlainValue(v) });
  }
  return { rows, error };
}
