import { calendarLabel } from "@/lib/calendar-label.ts";
import { BeforeDeadline, DueText, EvidenceForm } from "./evidence-form.tsx";
import type { Metadata } from "next";
import { TriangleAlert } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DetailLayout } from "../../../../../components/detail.tsx";
import { FinanceError, NoFinanceAccess } from "../../../../../components/finance.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY, Page } from "../../../../../components/page.tsx";
import { Card, StatusBadge } from "../../../../../components/ui.tsx";
import type { FinanceDisputeDetailResponse } from "../../../../../lib/engine-types.ts";
import { awaitsEvidence, disputeProviderLabel, disputeReasonLabel, disputeReference, disputeStatus, disputeTypeLabel, evidenceDeadline, formatMoneyV2, fraudGuaranteeStatusLabel, safeExternalUrl } from "../../../../../lib/finance.ts";
import { financeRead } from "../../../../../lib/finance-reads.ts";
import { formatDateTime } from "../../../../../lib/format.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { getShopTimezone } from "../../../../../lib/shop-timezone.ts";

export const metadata: Metadata = { title: "Chargeback or inquiry" };
export const dynamic = "force-dynamic";

const BACK = [{ label: "Finance", href: "/finance/disputes" }];

const Row = ({ label, children, testId }: { label: string; children: React.ReactNode; testId?: string }) => (
  <div className="flex flex-wrap justify-between gap-x-4 gap-y-0.5 py-1.5 text-[13px]">
    <dt className="text-muted">{label}</dt>
    <dd data-testid={testId} className="text-fg">{children}</dd>
  </div>
);

export default async function DisputePage({ params }: { params: Promise<{ disputeId: string }> }) {
  const session = await requireServerSession();
  const { disputeId } = await params;
  const [read, timeZone] = await Promise.all([financeRead<FinanceDisputeDetailResponse>(session, `disputes/${encodeURIComponent(disputeId)}`), getShopTimezone(session)]);

  if (read.kind === "notfound") notFound();
  if (read.kind === "forbidden") return <Page title="Chargeback or inquiry" breadcrumb={BACK}><NoFinanceAccess /></Page>;
  if (read.kind !== "ok") return <Page title="Chargeback or inquiry" breadcrumb={BACK}><FinanceError what="this chargeback or inquiry" /></Page>;

  const d = read.data.dispute;
  const st = disputeStatus(d.status);
  const needsResponse = awaitsEvidence(d.status) && !d.evidenceSentOn && !(d.evidenceSubmissionCount && d.evidenceSubmissionCount > 0);
  const canSubmit = needsResponse && d.canSubmitEvidence && session.principal.kind !== "agent";
  const provider = disputeProviderLabel(d.paymentProvider);
  const evidenceLocation = provider === "PayPal" ? "the PayPal Resolution Center" : provider === "Stripe" ? provider : `your ${provider} dashboard`;
  const guarantee = d.fraudGuarantee;
  const dashboardUrl = safeExternalUrl(d.providerDashboardUrl ?? d.stripeDashboardUrl);
  const dashboardLink = (respond: boolean) => dashboardUrl && (
    <a href={dashboardUrl} target="_blank" rel="noopener noreferrer" data-archway-action="finance.dispute.respond" className={respond ? BUTTON_PRIMARY : BUTTON_SECONDARY}>
      {respond ? "Respond" : "View"} in {provider}
    </a>
  );
  const storageKey = JSON.stringify(["evidence", session.principal.orgId, session.principal.id, d.id]);
  const deadline = d.evidenceDueBy ? `${formatDateTime(d.evidenceDueBy, timeZone)} ${timeZone}` : null;
  const shipment = d.suggestedFulfillment;
  const notice = (
    <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface p-3 text-sm" data-testid="dispute-banner">
      <BeforeDeadline dueBy={d.evidenceDueBy} after={<>
        <TriangleAlert aria-hidden className="size-4 text-warning" />
        <strong>Deadline passed</strong>
        <span className="text-[13px] text-muted">The deadline was {deadline}.</span>
      </>}>
        {canSubmit ? <>
          <TriangleAlert aria-hidden className="size-4 text-warning" />
          <strong>{deadline ? `Respond by ${deadline}` : "Deadline not known."}</strong>
          <span className="text-[13px] text-muted">You can send evidence only once. Submit to {provider}.</span>
        </> : <>
          <TriangleAlert aria-hidden className="size-4 text-warning" />
          <strong>Respond in {provider}</strong>
          <span className="text-[13px] text-muted">This provider takes evidence directly. Evidence is submitted in {evidenceLocation}. You cannot submit evidence here.</span>
          <span className="text-[13px] text-muted">{deadline ? `Respond by ${deadline}.` : "Deadline not known."} You can send evidence only once.</span>
        </>}
      </BeforeDeadline>
    </div>
  );
  return (
    <Page
      title={`${disputeTypeLabel(d.type)}${d.order ? ` on order ${d.order.name.replace(/^#/, "")}` : ""}`}
      breadcrumb={BACK}
      badges={<StatusBadge capitalize={false} label={st.label} tone={st.tone} />}
      primary={dashboardUrl ? (
        <BeforeDeadline dueBy={d.evidenceDueBy} after={dashboardLink(false)}>
          {dashboardLink(needsResponse && !canSubmit)}
        </BeforeDeadline>
      ) : undefined}
      secondary={d.order ? [{ label: "Open order", variant: "outline", href: `/orders/${encodeURIComponent(d.order.orderId)}`, action: "orders.view" }] : []}
    >
      <DetailLayout
        main={
          <>
            {needsResponse && (canSubmit ? <EvidenceForm key={storageKey} storageKey={storageKey} dispute={d} notice={notice} /> : <>
              {notice}
              <Card title="Evidence">
                <dl className="grid gap-3 sm:grid-cols-2 [&_div]:flex-col [&_dt]:font-medium [&_dt]:text-fg [&_dd]:rounded-sm [&_dd]:border [&_dd]:border-line [&_dd]:px-3 [&_dd]:py-2 [&_dd]:text-sm">
                  <Row label="Shipping carrier">{shipment?.shippingCarrier || "Not known"}</Row>
                  <Row label="Tracking number">{shipment?.shippingTrackingNumber || "Not known"}</Row>
                  <Row label="Ship date">{shipment?.suggestedShippingDate ? calendarLabel(shipment.suggestedShippingDate.slice(0, 10), "UTC") : "Not known"}</Row>
                </dl>
                {shipment && <p className="mt-1 text-[13px] text-muted">Suggested from the order.</p>}
                <p className="mt-3 text-[13px] text-muted">Additional evidence and attachments are managed in {evidenceLocation}.</p>
              </Card>
            </>)}
          </>
        }
        aside={<>
            <Card title="Details">
              <dl>
                <Row label="Amount" testId="dispute-amount">{formatMoneyV2(d.amount)}</Row>
                {guarantee && (
                  <Row label="Fraud guarantee">
                    {disputeProviderLabel(guarantee.provider)} · {fraudGuaranteeStatusLabel(guarantee.guaranteeStatus)}
                    {guarantee.claimId && ["submitted", "won", "lost"].includes(guarantee.guaranteeStatus) && ` · ${guarantee.claimId}`}
                  </Row>
                )}
                <Row label="Type">{disputeTypeLabel(d.type)}</Row>
                <Row label="Status" testId="dispute-status"><span className="commerce-row-status"><StatusBadge capitalize={false} label={st.label} tone={st.tone} /></span></Row>
                <Row label="Reason" testId="dispute-reason">{disputeReasonLabel(d.reasonDetails.reason)}</Row>
                <Row label="Network reason code">{d.reasonDetails.networkReasonCode || "Not known"}</Row>
                <Row label="Opened">{calendarLabel(d.initiatedAt, timeZone)}</Row>
                <Row label="Evidence due by" testId="dispute-due">{d.evidenceDueBy ? <>{evidenceDeadline(d.evidenceDueBy, timeZone)}<DueText dueBy={d.evidenceDueBy} /></> : "Not known"}</Row>
                <Row label="Evidence sent on">{d.evidenceSentOn ? formatDateTime(d.evidenceSentOn, timeZone) : d.evidenceSubmissionCount ? "Submitted" : "No confirmation"}</Row>
                <Row label="Finalized on">{d.finalizedOn ? formatDateTime(d.finalizedOn, timeZone) : "Not known"}</Row>
                <Row label="Provider">{provider}</Row>
                <Row label="Reference">{disputeReference(d)}</Row>
              </dl>
            </Card>
          <Card title="Order">
            {d.order ? (
              <dl className="space-y-2 text-sm">
                <Row label="Order"><Link href={`/orders/${encodeURIComponent(d.order.orderId)}`} data-testid="dispute-order" className="underline">{d.order.name}</Link></Row>
                <Row label="Placed">Not known</Row>
                <Row label="Total">Not known</Row>
              </dl>
            ) : (
              <p className="text-sm text-muted">We couldn&rsquo;t match this to an order.</p>
            )}
          </Card>
        </>}
      />
    </Page>
  );
}
