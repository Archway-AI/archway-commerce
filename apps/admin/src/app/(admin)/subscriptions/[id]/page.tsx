import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Card, PageHeader, StatusBadge, subscriptionTone } from "../../../../components/ui.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { SubscriptionContractView } from "../../../../lib/engine-types.ts";
import { formatDateTime, formatMoney } from "../../../../lib/format.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import { SubscriptionContractActions } from "../subscription-actions.tsx";

export const metadata: Metadata = { title: "Subscription detail" };
export const dynamic = "force-dynamic";

export default async function SubscriptionDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await requireServerSession();
  const { id } = await params;

  const [res, timeZone] = await Promise.all([
    engineOrgFetch<SubscriptionContractView>(
      session,
      `/subscription-contracts/${encodeURIComponent(id)}`,
    ),
    getShopTimezone(session),
  ]);
  if (!res.ok && res.status === 404) notFound();
  if (!res.ok) {
    return (
      <div>
        <PageHeader title="Subscription contract" />
        <div role="alert" className="banner banner-err">
          Failed to load contract: {res.error}
        </div>
      </div>
    );
  }

  const contract = res.data;

  return (
    <div>
      <PageHeader
        title={`Subscription #${contract.legacyId}`}
        description={`Stripe ${contract.stripeSubscriptionId} · Version ${contract.version}`}
        actions={
          <div className="flex items-center gap-2">
            <StatusBadge label={contract.status} tone={subscriptionTone(contract.status)} />
            <Link
              href="/subscriptions"
              className="inline-flex min-h-8 items-center justify-center rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 py-1 text-xs font-medium text-fg hover:bg-hover"
            >
              Back to subscriptions
            </Link>
          </div>
        }
      />

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Card title="Contract details">
            <dl className="grid gap-3 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-xs text-muted">Customer ID</dt>
                <dd>
                  <Link href={`/customers/${contract.customerId}`} className="font-mono text-xs text-fg hover:underline">
                    {contract.customerId}
                  </Link>
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Origin order</dt>
                <dd>
                  {contract.originOrderId ? (
                    <Link href={`/orders/${contract.originOrderId}`} className="font-mono text-xs text-fg hover:underline">
                      {contract.originOrderId}
                    </Link>
                  ) : (
                    "—"
                  )}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Billing cadence</dt>
                <dd className="text-fg">
                  Every {contract.billing.intervalCount} {contract.billing.interval.toLowerCase()}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Next billing</dt>
                <dd className="text-fg">{formatDateTime(contract.nextBillingAt, timeZone)}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Cycles billed</dt>
                <dd className="tabular-nums text-fg">{contract.cyclesBilled}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Last payment</dt>
                <dd className="text-fg">{contract.lastPaymentStatus ?? "—"}</dd>
              </div>
            </dl>
          </Card>

          <Card title={`Contract lines (${contract.lines.length})`}>
            <ul className="divide-y divide-line text-sm">
              {contract.lines.map((line, i) => (
                <li key={`${line.variantId}-${i}`} className="flex items-center justify-between py-2.5">
                  <div>
                    <p className="font-medium text-fg">{line.productTitle}</p>
                    <p className="tabular-nums text-xs text-muted">
                      Qty {line.quantity} · Variant <span className="font-mono">{line.variantId.slice(0, 8)}…</span>
                    </p>
                  </div>
                  <span className="tabular-nums font-medium">
                    {formatMoney(line.unitMinor, contract.currency)}
                  </span>
                </li>
              ))}
            </ul>
          </Card>
        </div>

        <div>
          <Card title="Actions">
            <SubscriptionContractActions
              contractId={contract.id}
              status={contract.status}
              principalName={session.principal.name}
            />
          </Card>
        </div>
      </div>
    </div>
  );
}
