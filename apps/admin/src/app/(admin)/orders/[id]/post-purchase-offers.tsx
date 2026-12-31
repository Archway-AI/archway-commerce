import { PlainBadge } from "../../../../components/badges.tsx";
import type { PostPurchaseOfferStatus, PostPurchaseOfferView } from "../../../../lib/engine-types.ts";
import { formatMoney } from "../../../../lib/format.ts";
import { longDateTime } from "../../../../lib/relative.ts";

export type OfferLineHint = {
  id: string;
  variantId: string | null;
  productTitle: string;
  variantTitle: string;
};

export function postPurchaseOfferStatusMeta(status: PostPurchaseOfferStatus | string): {
  label: string;
  tone: "success" | "warning" | "critical" | "neutral";
} {
  switch (status) {
    case "charged":
      return { label: "Charged", tone: "success" };
    case "pending":
      return { label: "Pending", tone: "warning" };
    case "requires_action":
      return { label: "Action required", tone: "warning" };
    case "failed":
      return { label: "Failed", tone: "critical" };
    case "expired":
      return { label: "Expired", tone: "neutral" };
    default:
      return { label: status.replace(/_/g, " "), tone: "neutral" };
  }
}

export function PostPurchaseOffersCard({
  offers,
  currency,
  lines = [],
  timeZone = "UTC",
}: {
  offers: readonly PostPurchaseOfferView[];
  currency: string;
  lines?: readonly OfferLineHint[];
  timeZone?: string;
}) {
  if (offers.length === 0) return null;

  return (
    <section
      aria-label="Post-purchase offers"
      data-testid="post-purchase-offers-card"
      className="rounded-[var(--radius-lg)] border border-line bg-surface p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[13px] font-semibold text-fg">Post-purchase offers</h2>
        <span className="tabular-nums text-xs text-muted">
          {offers.length} {offers.length === 1 ? "offer" : "offers"}
        </span>
      </div>
      <ul className="mt-2 divide-y divide-line text-[13px]">
        {offers.map((offer) => {
          const meta = postPurchaseOfferStatusMeta(offer.status);
          const matchedLine =
            (offer.orderLineId ? lines.find((l) => l.id === offer.orderLineId) : undefined) ??
            lines.find((l) => l.variantId === offer.variantId);
          const itemLabel = matchedLine
            ? matchedLine.variantTitle && matchedLine.variantTitle !== "Default Title"
              ? `${matchedLine.productTitle} — ${matchedLine.variantTitle}`
              : matchedLine.productTitle
            : null;
          const amountCurrency = currency || offer.currency;
          const hasTax = Number(offer.taxMinor) > 0;

          return (
            <li
              key={offer.id}
              data-testid="post-purchase-offer-row"
              className="flex flex-wrap items-start justify-between gap-2 py-2.5 first:pt-0 last:pb-0"
            >
              <div className="min-w-0 flex-1 space-y-0.5 wrap-anywhere">
                <div className="flex flex-wrap items-center gap-1.5">
                  <PlainBadge label={meta.label} tone={meta.tone} />
                  {itemLabel ? (
                    <span className="font-medium text-fg">{itemLabel}</span>
                  ) : (
                    <span className="font-mono text-xs text-fg">{offer.variantId}</span>
                  )}
                  <span className="tabular-nums text-xs text-muted">× {offer.quantity}</span>
                </div>
                <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted">
                  {itemLabel && (
                    <span>
                      Variant <span className="font-mono text-fg">{offer.variantId}</span>
                    </span>
                  )}
                  {offer.providerPaymentId && (
                    <span>
                      Payment <span className="font-mono text-fg">{offer.providerPaymentId}</span>
                    </span>
                  )}
                  <span>{longDateTime(offer.completedAt ?? offer.createdAt, timeZone)}</span>
                </p>
                {offer.errorCode && (
                  <p
                    data-testid="post-purchase-offer-error"
                    className={`text-xs ${offer.errorCode === "refunded" ? "text-muted" : "text-danger"}`}
                  >
                    Error code: <span className="font-mono">{offer.errorCode}</span>
                  </p>
                )}
              </div>
              <div className="shrink-0 text-right">
                <p className="tabular-nums font-medium text-fg">
                  {formatMoney(offer.totalMinor, amountCurrency)}
                </p>
                {hasTax && (
                  <p className="tabular-nums text-xs text-muted">
                    incl. {formatMoney(offer.taxMinor, amountCurrency)} tax
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
