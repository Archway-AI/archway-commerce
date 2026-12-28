import { subscriptionCustomerNames } from "./customer-names.ts";
import type { Metadata } from "next";
import Link from "next/link";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { Page } from "../../../components/page.tsx";
import { EmptyState, StatusBadge, subscriptionTone } from "../../../components/ui.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { SellingPlanGroupView, SubscriptionContractView } from "../../../lib/engine-types.ts";
import { formatDateShort } from "../../../lib/format.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { flat } from "../../../lib/list-page.tsx";
import { matchesNeedle, slicePage } from "../../../lib/reads.ts";
import { savedViewsFor } from "../../../lib/views.ts";
import { requireServerSession } from "../../../lib/principal.ts";
import { getShopTimezone } from "../../../lib/shop-timezone.ts";
import { SellingPlanGroupCard, NewPlanButton } from "./subscription-actions.tsx";

export const metadata: Metadata = { title: "Subscriptions" };
export const dynamic = "force-dynamic";

export default async function SubscriptionsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireServerSession();
  const flatParams = flat(await searchParams);
  const params = flatParams;
  const tab = params.tab === "plans" ? "plans" : "contracts";
  const q = (params.q ?? "").trim();
  const statusFilter = params.status ?? "";

  const [contractsRes, plansRes, timeZone, views] = await Promise.all([
    engineOrgFetch<{ contracts: SubscriptionContractView[] }>(session, "/subscription-contracts"),
    engineOrgFetch<{ groups: SellingPlanGroupView[] }>(session, "/selling-plan-groups"),
    getShopTimezone(session),
    savedViewsFor(session, "subscriptions"),
  ]);
  let contracts = contractsRes.ok ? contractsRes.data.contracts : [];
  if (q) contracts = contracts.filter((c) => matchesNeedle(q, c.id, String(c.legacyId), c.customerId, c.stripeSubscriptionId, ...c.lines.map(line => line.productTitle)));
  if (params.payment) contracts = contracts.filter(c => c.lastPaymentStatus === params.payment);
  if (statusFilter) contracts = contracts.filter((c) => c.status === statusFilter);
  const pagedContracts = slicePage(contracts, flatParams, 15);
  const { prevHref, nextHref } = pageHrefs("/subscriptions", flatParams, pagedContracts.nextCursor);
  const names = await subscriptionCustomerNames(session, tab === "contracts" ? pagedContracts.items.map(c => c.customerId) : []);
  const contractRows: IndexRow[] = pagedContracts.items.map((c) => ({
    id: c.id,
    label: `Subscription #${c.legacyId}`,
    cells: {
      contract: (
        <span className="block">
          <Link prefetch={false} className="hover:underline" href={`/subscriptions/${c.id}`}>
            {c.lines.map(l => l.productTitle).join(", ") || "Subscription"}
            <span className="sr-only"> #{c.legacyId} {c.id}</span>
          </Link>
        </span>
      ),
      customer: <Link className="hover:underline" href={`/customers/${c.customerId}`}>{names.get(c.customerId) ?? "—"}</Link>,
      status: <div className="flex flex-wrap gap-1">{(c.status !== "active" || c.lastPaymentStatus !== "failed") && <StatusBadge label={c.status} tone={subscriptionTone(c.status)} />}
        {c.lastPaymentStatus === "failed" && <StatusBadge label="Payment failed" capitalize={false} tone="danger" />}</div>,
      cadence: <span>Every {c.billing.intervalCount === 1 ? "" : c.billing.intervalCount + " "}{c.billing.interval.toLowerCase()}{c.billing.intervalCount === 1 ? "" : "s"}</span>,
      next: <span>{formatDateShort(c.nextBillingAt, timeZone)}</span>,
      cycles: <span className="tabular-nums text-xs">{c.cyclesBilled}</span>,
    },
  }));
  const groups = plansRes.ok ? plansRes.data.groups : [];

  return (
    <div>
      <Page title="Subscriptions" hideTabs>

      <div className="mb-4 flex gap-1.5" role="tablist" aria-label="Subscription views">
        <Link
          href="/subscriptions"
          prefetch={false}
          role="tab"
          aria-selected={tab === "contracts"}
          className={`border-b-2 px-2 py-2 text-sm ${
            tab === "contracts" ? "border-fg font-medium text-fg" : "border-transparent text-muted hover:text-fg"
          }`}
        >
          Subscriptions
        </Link>
        <Link
          href="/subscriptions?tab=plans"
          prefetch={false}
          role="tab"
          aria-selected={tab === "plans"}
          className={`border-b-2 px-2 py-2 text-sm ${
            tab === "plans" ? "border-fg font-medium text-fg" : "border-transparent text-muted hover:text-fg"
          }`}
        >
          Selling plans
        </Link>
      </div>

      {tab === "contracts" ? (
        <IndexTable
          resource="subscriptions"
          resultCount={contracts.length}
          staffId={session.principal.id}
          columns={[
            { key: "contract", label: "Subscription" },
            { key: "customer", label: "Customer" },
            { key: "status", label: "Status" },
            { key: "cadence", label: "Billing" },
            { key: "next", label: "Next charge" },
            { key: "cycles", label: "Cycles", defaultHidden: true, align: "right" },
          ]}
          rows={contractRows}
          tabs={[{ key: "active", label: "Active", query: "status=active" }, { key: "payment", label: "Payment failed", query: "payment=failed" }]}
          filters={[{ key: "payment", label: "Payment", type: "select", options: [{ value: "failed", label: "Failed" }] }, { key: "status", label: "Status", type: "select", options: ["active", "paused", "cancelled", "failed"].map((s) => ({ value: s, label: s[0]!.toUpperCase() + s.slice(1) })) }]}
          params={flatParams}
          views={views}
          bulkActions={[
            { label: "Pause", action: "cm.subscription.pause", method: "POST", path: "/subscription-contracts/{id}/pause" },
            { label: "Cancel", action: "cm.subscription.cancel", method: "POST", path: "/subscription-contracts/{id}/cancel", tone: "danger", confirm: "Cancel {n} subscription(s)?" },
          ]}
          prevHref={prevHref}
          nextHref={nextHref}
          empty={{ icon: "subscriptions", text: "Customer subscriptions created at checkout will show here." }}
          error={contractsRes.ok ? undefined : contractsRes.error}
        />
      ) : (
        <div className="space-y-6">
          <NewPlanButton currency={session.principal.currency} />
          {!plansRes.ok ? <p role="alert">{plansRes.error}</p> : groups.length === 0 ? (
            <EmptyState
              title="No selling plan groups"
              description="Create a selling plan group above to offer recurring, pre-order or try-before-you-buy purchases."
            />
          ) : (
            <div className="min-w-0 max-w-full overflow-x-auto rounded-lg border border-line bg-surface">
            <table className="w-full text-left text-sm"><thead><tr><th className="p-3 text-xs font-medium text-muted">Group</th></tr></thead><tbody>
              {groups.map((g) => (
                <SellingPlanGroupCard key={g.id} group={g} currency={session.principal.currency} timeZone={timeZone} />
              ))}
            </tbody></table>
            </div>
          )}
        </div>
      )}
      </Page>
    </div>
  );
}
