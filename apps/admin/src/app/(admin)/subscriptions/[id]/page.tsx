import { subscriptionCustomerNames } from "../customer-names.ts";
import SubscriptionsPage from "../page.tsx";
import type { Metadata } from "next";
import { Disclosure } from "@archwayai/ui/ui";
import Link from "next/link";
import { ContractPanel } from "../contract-panel.tsx";
import { PageHeader, StatusBadge, subscriptionTone } from "../../../../components/ui.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { SubscriptionContractView } from "../../../../lib/engine-types.ts";
import { formatDateTime, formatMoney } from "../../../../lib/format.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";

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

  if (!res.ok) {
    return (
      <div>
        <PageHeader title="Subscription contract" />
        <div role="alert" className="banner banner-err">
          {res.status === 404 ? "This subscription is no longer available." : res.error}
          <Link href="/subscriptions" className="ml-2 underline">Back to subscriptions</Link>
        </div>
      </div>
    );
  }

  const contract = res.data;
  const names = await subscriptionCustomerNames(session, [contract.customerId]);
  const name = names.get(contract.customerId);
  const product = contract.lines[0]?.productTitle ?? "Subscription";

  return (
    <div>
      <SubscriptionsPage searchParams={Promise.resolve({})} />
      <ContractPanel contractId={contract.id} status={contract.status} principalName={session.principal.name}
        title={name ? `${name} · ${product}` : `${product} #${contract.legacyId}`}>
        {(contract.status !== "active" || !(contract.lastPaymentStatus === "failed" || contract.lastBillingError)) && (
          <StatusBadge label={contract.status} tone={subscriptionTone(contract.status)} />
        )}
        {(contract.lastPaymentStatus === "failed" || contract.lastBillingError) && (
          <div role="alert" className="wrap-anywhere">
            <StatusBadge label={contract.lastBillingError || "Payment failed"} capitalize={false} tone="danger" />
          </div>
        )}
        {contract.lastPaymentStatus === "failed" && (
          <dl className="flex justify-between gap-3 text-[13px] px-4 [&_dt]:text-[13px] [&_dt]:text-muted"><dt>Last attempt</dt><dd>Not known</dd></dl>
        )}
        <dl className="flex justify-between gap-3 text-[13px] px-4 [&_dt]:text-[13px] [&_dt]:text-muted"><dt>Billing</dt>
          <dd>{contract.lines.length ? formatMoney(contract.lines.reduce((sum, line) => sum + BigInt(line.unitMinor) * BigInt(line.quantity), 0n), contract.currency) : "—"} every {contract.billing.intervalCount === 1 ? "" : contract.billing.intervalCount + " "}{contract.billing.interval.toLowerCase()}{contract.billing.intervalCount === 1 ? "" : "s"}</dd>
        </dl>
        <Disclosure summary="For developers" className="wrap-anywhere">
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
                "Not known"
              )}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted">Next billing</dt>
            <dd className="text-fg">{contract.nextBillingAt ? formatDateTime(contract.nextBillingAt, timeZone) : "Not known"}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted">Cycles billed</dt>
            <dd className="tabular-nums text-fg">{contract.cyclesBilled}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted">Last payment</dt>
            <dd className="text-fg">{contract.lastPaymentStatus ?? "Not known"}</dd>
          </div>
        </dl>
          <p className="mt-3 text-xs text-muted">Stripe {contract.stripeSubscriptionId}</p>
        </Disclosure>
        <section>
          <h2 className="font-semibold">Contract lines ({contract.lines.length})</h2>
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
        </section>
      </ContractPanel>
    </div>
  );
}
