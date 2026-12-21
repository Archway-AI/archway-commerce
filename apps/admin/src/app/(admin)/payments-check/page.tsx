import type { Metadata } from "next";
import { ShieldCheck } from "lucide-react";
import { PlainBadge } from "../../../components/badges.tsx";
import { IndexTable, type IndexRow } from "../../../components/index-table.tsx";
import { Page } from "../../../components/page.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { PaymentsCheckResponse } from "../../../lib/engine-types.ts";
import { pageHrefs } from "../../../lib/index-query.ts";
import { RowLink, flat } from "../../../lib/list-page.tsx";
import { requireServerSession } from "../../../lib/principal.ts";
import { emptyText } from "../../../lib/payments-check.ts";
import { pagingQuery } from "../../../lib/reads.ts";
import { relativeDate } from "../../../lib/relative.ts";
import { getShopTimezone } from "../../../lib/shop-timezone.ts";
import { DismissFinding } from "./dismiss-finding.tsx";
import { RunCheckButton } from "./run-check-button.tsx";

export const metadata: Metadata = { title: "Payments check" };
export const dynamic = "force-dynamic";

export default async function PaymentsCheckPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const timeZone = await getShopTimezone(session);
  const params = flat(await searchParams);
  const res = await engineOrgFetch<PaymentsCheckResponse>(session, `/payments-check?${pagingQuery(params).toString()}`);
  const data = res.ok ? res.data : null;
  const isOwner = session.principal.role === "owner";
  const rows: IndexRow[] = (data?.findings ?? []).map((f) => ({
    id: f.id,
    label: f.message,
    cells: {
      order: f.orderNumber === null ? <span className="text-muted">No order</span> : <RowLink href={`/orders/${f.orderNumber}`}>{`#${f.orderNumber}`}</RowLink>,
      difference: f.message,
      commerce: f.commerceAmount === null ? "" : `${f.commerceAmount} ${f.currency ?? ""}`.trim(),
      stripe: f.stripeAmount === null ? "" : `${f.stripeAmount} ${f.currency ?? ""}`.trim(),
      seen: relativeDate(f.firstSeenAt, new Date(), timeZone),
      action: isOwner ? <DismissFinding id={f.id} /> : "",
    },
  }));
  const { prevHref, nextHref } = pageHrefs("/payments-check", params, data?.pageInfo?.nextCursor ?? null);
  const latest = data?.lastCheck.latestStatus;

  return (
    <Page
      title="Payments check"
      icon={ShieldCheck}
      subtitle="Commerce compares each order with what Stripe holds, every hour for the last two days. Each difference stays here until a later check finds the two sides equal, or an owner dismisses it with a reason."
      primary={isOwner ? <RunCheckButton /> : undefined}
      badges={latest === "running" ? <PlainBadge label="Check in progress" tone="warning" /> : latest === "failed" ? <PlainBadge label="Last check could not finish" tone="critical" /> : undefined}
    >
      <IndexTable
        resource="payments-check"
        staffId={session.principal.id}
        columns={[
          { key: "order", label: "Order" },
          { key: "difference", label: "What differs" },
          { key: "commerce", label: "Commerce" },
          { key: "stripe", label: "Stripe" },
          { key: "seen", label: "First seen" },
          ...(isOwner ? [{ key: "action", label: "" }] : []),
        ]}
        rows={rows}
        params={params}
        views={[]}
        prevHref={prevHref}
        nextHref={nextHref}
        empty={{ icon: "returns", text: emptyText(data?.lastCheck ?? null, timeZone) }}
        error={res.ok ? undefined : res.error}
      />
    </Page>
  );
}
