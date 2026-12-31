import type { Metadata } from "next";
import { FinanceError, NoFinanceAccess, orderLink } from "../../../../components/finance.tsx";
import { IndexTable, type IndexRow } from "../../../../components/index-table.tsx";
import { Page } from "../../../../components/page.tsx";
import { StatusBadge } from "../../../../components/ui.tsx";
import type { FinanceDisputeListResponse } from "../../../../lib/engine-types.ts";
import { awaitsEvidence, DISPUTE_STATUSES, disputeHref, disputeProviderLabel, disputeReasonLabel, disputeReference, disputeStatus, disputeTypeLabel, evidenceDueText, evidenceDeadline, formatMoneyV2 } from "../../../../lib/finance.ts";
import { financeRead } from "../../../../lib/finance-reads.ts";
import { calendarLabel as formatDateShort } from "@/lib/calendar-label.ts";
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

  if (read.kind === "forbidden") return <Page title={TITLE}><NoFinanceAccess /></Page>;
  if (read.kind !== "ok") return <Page title={TITLE}><FinanceError what="chargebacks and inquiries" /></Page>;

  const now = new Date();
  const rows: IndexRow[] = read.data.disputes.map((d) => {
    const label = d.order?.name.replace(/^#(?=\d+$)/, "") ?? disputeReference(d);
    const st = disputeStatus(d.status);
    const due = awaitsEvidence(d.status) && !d.evidenceSentOn && !d.evidenceSubmissionCount ? evidenceDueText(d.evidenceDueBy, now) : "";
    return {
      id: d.id,
      label: `${disputeTypeLabel(d.type)} ${label}`,
      cells: {
        dispute: (
          <span className="block [&_a]:font-medium">
            <RowLink href={disputeHref(d.id)}>{label}</RowLink>
            <span className="block text-[13px] text-muted md:hidden">{disputeTypeLabel(d.type)} · {disputeReasonLabel(d.reasonDetails.reason)}</span>
            <span className="sr-only">
              <span>{disputeProviderLabel(d.paymentProvider)}</span>
              {d.order && <span>{disputeReference(d)}</span>}
            </span>
          </span>
        ),
        provider: <StatusBadge label={disputeProviderLabel(d.paymentProvider)} tone="neutral" />,
        type: disputeTypeLabel(d.type),
        reason: disputeReasonLabel(d.reasonDetails.reason),
        amount: formatMoneyV2(d.amount),
        status: (
          <>
            <StatusBadge capitalize={false} label={st.label} tone={st.tone} />
            {d.evidenceDueBy && !due && (
              <span className="block text-xs text-muted" title={evidenceDeadline(d.evidenceDueBy, timeZone)}>
                Original deadline · {formatDateShort(d.evidenceDueBy, timeZone)}
              </span>
            )}
          </>
        ),
        due: d.evidenceDueBy && due ? (
          <span title={evidenceDeadline(d.evidenceDueBy, timeZone)}>{formatDateShort(d.evidenceDueBy, timeZone)}<span className="ml-1.5 text-xs text-muted">{due}</span></span>
        ) : <span className="text-dim">—</span>,
        order: orderLink(d.order),
        opened: formatDateShort(d.initiatedAt, timeZone),
      },
    };
  });
  const { prevHref, nextHref } = pageHrefs("/finance/disputes", params, read.data.nextCursor);

  const openCount = !params.status && !params.cursor && !read.data.nextCursor
    ? read.data.disputes.filter(d => !d.finalizedOn && (d.status === "NEEDS_RESPONSE" || d.status === "UNDER_REVIEW")).length
    : undefined;

  return (
    <Page title={TITLE} tabCount={openCount === undefined ? undefined : { id: "disputes", value: openCount }}>
      <IndexTable
        resource="disputes"
        staffId={session.principal.id}
        columns={[
          { key: "dispute", label: "Order" },
          { key: "provider", label: "Provider", defaultHidden: true },
          { key: "type", label: "Type" },
          { key: "reason", label: "Reason" },
          { key: "amount", label: "Amount", align: "right" },
          { key: "status", label: "Status" },
          { key: "due", label: "Respond by" },
          { key: "order", label: "Order link", defaultHidden: true },
          { key: "opened", label: "Opened", align: "right" },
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
