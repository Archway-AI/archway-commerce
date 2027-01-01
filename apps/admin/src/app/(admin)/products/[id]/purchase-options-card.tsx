import Link from "next/link";
import { PlainBadge } from "../../../../components/badges.tsx";
import { BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { Card } from "../../../../components/ui.tsx";
import type { SellingPlanGroupView } from "../../../../lib/engine-types.ts";
import { formatDateShort } from "../../../../lib/format.ts";
import { groupsForProduct, planSummary } from "../../../../lib/selling-plan-form.ts";

export function PurchaseOptionsCard({
  productId,
  variantIds,
  groups,
  currency,
  timeZone,
}: {
  productId: string;
  variantIds: readonly string[];
  groups: readonly SellingPlanGroupView[];
  currency: string;
  timeZone: string;
}) {
  const attached = groupsForProduct(groups, productId, variantIds);
  const day = (iso: string) => formatDateShort(iso, timeZone);

  return (
    <Card
      title="Purchase options"
      description="Subscriptions, pre-orders, and try-before-you-buy plans offered for this product."
      actions={
        <Link href="/subscriptions?tab=plans" prefetch={false} className={BUTTON_SECONDARY}>
          {attached.length > 0 ? "Manage plans" : "Attach selling plan"}
        </Link>
      }
    >
      {attached.length === 0 ? (
        <p className="text-xs text-muted" data-testid="purchase-options-empty">
          No selling plan groups are attached to this product yet.{" "}
          <Link href="/subscriptions?tab=plans" prefetch={false} className="font-medium text-fg underline underline-offset-4">
            Open selling plan groups
          </Link>{" "}
          to attach one.
        </p>
      ) : (
        <ul className="divide-y divide-line" data-testid="purchase-options-list">
          {attached.map(({ group, scope, matchedVariantIds }) => (
            <li key={group.id} className="py-2.5 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Link
                  href="/subscriptions?tab=plans"
                  prefetch={false}
                  className="text-[13px] font-medium text-fg hover:underline"
                >
                  {group.name}
                </Link>
                <PlainBadge
                  label={
                    scope === "product"
                      ? "All variants"
                      : `${matchedVariantIds.length} ${matchedVariantIds.length === 1 ? "variant" : "variants"}`
                  }
                  tone="info"
                />
              </div>
              <ul className="mt-1 space-y-0.5 text-xs text-muted">
                {group.plans.map((p) => (
                  <li key={p.id}>
                    <span className="font-medium text-fg">{p.name}</span> — {planSummary(p, currency, day)}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
