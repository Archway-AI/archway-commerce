import type { Metadata } from "next";
import { ShieldAlert } from "lucide-react";
import { FinanceError, NoFinanceAccess, orderLink } from "../../../../components/finance.tsx";
import { IndexTable, type IndexRow } from "../../../../components/index-table.tsx";
import { Page } from "../../../../components/page.tsx";
import { StatusBadge } from "../../../../components/ui.tsx";
import type { FinanceDisputeListResponse } from "../../../../lib/engine-types.ts";
import { awaitsEvidence, DISPUTE_STATUSES, disputeHref, disputeProviderLabel, disputeReasonLabel, disputeReference, disputeStatus, disputeTypeLabel, evidenceDueText, formatMoneyV2 } from "../../../../lib/finance.ts";
import { financeRead } from "../../../../lib/finance-reads.ts";
import { formatDateShort } from "../../../../lib/format.ts";
import { pageHrefs } from "../../../../lib/index-query.ts";
import { flat, RowLink } from "../../../../lib/list-page.tsx";
import { requireServerSession } from "../../../../lib/principal.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import { savedViewsFor } from "../../../../lib/views.ts";

export const metadata: Metadata = { title: "Chargebacks and inquiries" };
export const dynamic = "force-dynamic";

const TITLE = "Chargebacks and inquiries";

export default async function DisputesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireServerSession();
  const params = flat(await searchParams);
  const [read, views, timeZone] = await Promise.all([
    financeRead<FinanceDisputeListResponse>(session, "disputes", { status: params.status, cursor: params.cursor, limit: "20" }),
    savedViewsFor(session, "disputes"),
    getShopTimezone(session),
  ]);

  if (read.kind === "forbidden") return <Page title={TITLE} icon={ShieldAlert}><NoFinanceAccess /></Page>;
  if (read.kind !== "ok") return <Page title={TITLE} icon={ShieldAlert}><FinanceError what="chargebacks and inquiries" /></Page>;

  const now = new Date();
  const rows: IndexRow[] = read.data.disputes.map((d) => {
    const label = d.order?.name ?? disputeReference(d);
    const st = disputeStatus(d.status);
    const due = awaitsEvidence(d.status) ? evidenceDueText(d.evidenceDueBy, now) : "";
    return {
      id: d.id,
      label: `${disputeTypeLabel(d.type)} ${label}`,
      cells: {
        dispute: <RowLink href={disputeHref(d.id)}>{label}</RowLink>,
        provider: <StatusBadge label={disputeProviderLabel(d.paymentProvider)} tone="neutral" />,
        type: disputeTypeLabel(d.type),
        reason: disputeReasonLabel(d.reasonDetails.reason),
        amount: formatMoneyV2(d.amount),
        status: <StatusBadge label={st.label} tone={st.tone} />,
        due: d.evidenceDueBy ? (
          <span>{formatDateShort(d.evidenceDueBy, timeZone)}{due && <span className="ml-1.5 text-xs text-muted">{due}</span>}</span>
        ) : <span className="text-dim">—</span>,
        order: orderLink(d.order),
        opened: formatDateShort(d.initiatedAt, timeZone),
      },
    };
  });
  const { prevHref, nextHref } = pageHrefs("/finance/disputes", params, read.data.nextCursor);

  return (
    <Page title={TITLE} icon={ShieldAlert}>
      <IndexTable
        resource="disputes"
        staffId={session.principal.id}
        columns={[
          { key: "dispute", label: "Dispute" },
          { key: "provider", label: "Provider" },
          { key: "type", label: "Type" },
          { key: "reason", label: "Reason" },
          { key: "amount", label: "Amount", align: "right" },
          { key: "status", label: "Status" },
          { key: "due", label: "Respond by" },
          { key: "order", label: "Order", defaultHidden: true },
          { key: "opened", label: "Opened" },
        ]}
        rows={rows}
        filters={[{ key: "status", label: "Status", type: "select", options: DISPUTE_STATUSES.map((s) => ({ value: s, label: disputeStatus(s).label })) }]}
        params={params}
        views={views}
        prevHref={prevHref}
        nextHref={nextHref}
        searchable={false}
        empty={{ icon: "disputes", text: "Chargebacks and inquiries from your customers' banks will show here." }}
      />
    </Page>
  );
}
