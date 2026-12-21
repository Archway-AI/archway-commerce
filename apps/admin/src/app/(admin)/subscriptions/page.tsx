import type { Metadata } from "next";
import Link from "next/link";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { Card, EmptyState, PageHeader, StatusBadge, subscriptionTone } from "../../../components/ui.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { SellingPlanGroupView, SubscriptionContractView } from "../../../lib/engine-types.ts";
import { formatDateShort } from "../../../lib/format.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { RowLink, flat } from "../../../lib/list-page.tsx";
import { matchesNeedle, slicePage } from "../../../lib/reads.ts";
import { savedViewsFor } from "../../../lib/views.ts";
import { requireServerSession } from "../../../lib/principal.ts";
import { getShopTimezone } from "../../../lib/shop-timezone.ts";
import { NewSellingPlanGroupForm } from "./subscription-actions.tsx";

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

  const [contractsRes, plansRes, timeZone] = await Promise.all([
    engineOrgFetch<{ contracts: SubscriptionContractView[] }>(session, "/subscription-contracts"),
    engineOrgFetch<{ groups: SellingPlanGroupView[] }>(session, "/selling-plan-groups"),
    getShopTimezone(session),
  ]);

  const views = await savedViewsFor(session, "subscriptions");
  let contracts = contractsRes.ok ? contractsRes.data.contracts : [];
  if (q) contracts = contracts.filter((c) => matchesNeedle(q, c.id, c.customerId, c.stripeSubscriptionId));
  if (statusFilter) contracts = contracts.filter((c) => c.status === statusFilter);
  const pagedContracts = slicePage(contracts, flatParams, 15);
  const { prevHref, nextHref } = pageHrefs("/subscriptions", flatParams, pagedContracts.nextCursor);
  const contractRows: IndexRow[] = pagedContracts.items.map((c) => ({
    id: c.id,
    cells: {
      contract: (
        <span className="block">
          <RowLink href={`/subscriptions/${c.id}`}><span className="font-mono text-xs">{c.id}</span></RowLink>
          <span className="block text-xs text-muted">{c.lines.map((l) => l.productTitle).join(", ") || "—"}</span>
        </span>
      ),
      status: <StatusBadge label={c.status} tone={subscriptionTone(c.status)} />,
      cadence: <span className="text-xs text-muted">Every {c.billing.intervalCount} {c.billing.interval.toLowerCase()}</span>,
      next: <span className="text-xs text-muted">{formatDateShort(c.nextBillingAt, timeZone)}</span>,
      cycles: <span className="tabular-nums text-xs">{c.cyclesBilled}</span>,
    },
  }));
  const groups = plansRes.ok ? plansRes.data.groups : [];

  return (
    <div>
      <PageHeader
        title="Subscriptions"
        description="Manage recurring subscription contracts and selling plan groups."
      />

      <div className="mb-4 flex gap-1.5" role="tablist" aria-label="Subscription views">
        <Link
          href="/subscriptions"
          role="tab"
          aria-selected={tab === "contracts"}
          className={`rounded-[var(--radius-sm)] px-3 py-1.5 text-xs font-medium ${
            tab === "contracts" ? "bg-primary text-on-primary" : "border border-line bg-surface text-fg hover:bg-hover"
          }`}
        >
          Contracts ({contractsRes.ok ? contractsRes.data.contracts.length : 0})
        </Link>
        <Link
          href="/subscriptions?tab=plans"
          role="tab"
          aria-selected={tab === "plans"}
          className={`rounded-[var(--radius-sm)] px-3 py-1.5 text-xs font-medium ${
            tab === "plans" ? "bg-primary text-on-primary" : "border border-line bg-surface text-fg hover:bg-hover"
          }`}
        >
          Selling plan groups ({groups.length})
        </Link>
      </div>

      {tab === "contracts" ? (
        <IndexTable
          resource="subscriptions"
          staffId={session.principal.id}
          columns={[
            { key: "contract", label: "Contract" },
            { key: "status", label: "Status" },
            { key: "cadence", label: "Cadence" },
            { key: "next", label: "Next billing" },
            { key: "cycles", label: "Cycles", align: "right" },
          ]}
          rows={contractRows}
          filters={[{ key: "status", label: "Status", type: "select", options: ["active", "paused", "cancelled", "failed"].map((s) => ({ value: s, label: s[0]!.toUpperCase() + s.slice(1) })) }]}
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
          <Card title="New selling plan group" description="Group selling plans for subscription products.">
            <NewSellingPlanGroupForm />
          </Card>

          {groups.length === 0 ? (
            <EmptyState
              title="No selling plan groups"
              description="Create a selling plan group above to offer recurring purchases."
            />
          ) : (
            <div className="grid gap-4 sm:grid-cols-2">
              {groups.map((g) => (
                <Card
                  key={g.id}
                  title={g.name}
                  description={`${g.appName ? `${g.appName} · ` : ""}v${g.version}`}
                >
                  <ul className="space-y-1 text-xs text-muted">
                    {g.plans.map((p) => (
                      <li key={p.id}>
                        <span className="font-medium text-fg">{p.name}</span> — every {p.billing.intervalCount}{" "}
                        {p.billing.interval.toLowerCase()}
                        {p.adjustment.type === "percentage" && p.adjustment.value > 0
                          ? ` (${p.adjustment.value}% off)`
                          : ""}
                      </li>
                    ))}
                  </ul>
                </Card>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
