import { EvidenceForm } from "./evidence-form.tsx";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DetailLayout } from "../../../../../components/detail.tsx";
import { FinanceError, NoFinanceAccess } from "../../../../../components/finance.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY, Page } from "../../../../../components/page.tsx";
import { Card, StatusBadge } from "../../../../../components/ui.tsx";
import type { FinanceDisputeDetailResponse } from "../../../../../lib/engine-types.ts";
import { awaitsEvidence, disputeProviderLabel, disputeReasonLabel, disputeReference, disputeStatus, disputeTypeLabel, evidenceDueText, formatMoneyV2, fraudGuaranteeStatusLabel, safeExternalUrl } from "../../../../../lib/finance.ts";
import { financeRead } from "../../../../../lib/finance-reads.ts";
import { formatDateShort, formatDateTime } from "../../../../../lib/format.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { getShopTimezone } from "../../../../../lib/shop-timezone.ts";

export const metadata: Metadata = { title: "Chargeback or inquiry" };
export const dynamic = "force-dynamic";

const BACK = [{ label: "Chargebacks and inquiries", href: "/finance/disputes" }];

const Row = ({ label, children, testId }: { label: string; children: React.ReactNode; testId?: string }) => (
  <div className="flex flex-wrap justify-between gap-x-4 gap-y-0.5 border-b border-line py-2 text-[13px] last:border-b-0">
    <dt className="text-muted">{label}</dt>
    <dd data-testid={testId} className="font-medium text-fg">{children}</dd>
  </div>
);

export default async function DisputePage({ params }: { params: Promise<{ disputeId: string }> }) {
  const session = await requireServerSession();
  const { disputeId } = await params;
  // Next.js leaves percent-encoded slashes in dynamic params (gid%3A%2F%2F...); decode once so the engine path is not double-encoded.
  let decodedDisputeId = disputeId;
  try { decodedDisputeId = decodeURIComponent(disputeId); } catch {}
  const [read, timeZone] = await Promise.all([financeRead<FinanceDisputeDetailResponse>(session, `disputes/${encodeURIComponent(decodedDisputeId)}`), getShopTimezone(session)]);

  if (read.kind === "notfound") notFound();
  if (read.kind === "forbidden") return <Page title="Chargeback or inquiry" breadcrumb={BACK}><NoFinanceAccess /></Page>;
  if (read.kind !== "ok") return <Page title="Chargeback or inquiry" breadcrumb={BACK}><FinanceError what="this chargeback or inquiry" /></Page>;

  const d = read.data.dispute;
  const st = disputeStatus(d.status);
  const needsResponse = awaitsEvidence(d.status) && !d.evidenceSentOn;
  const canSubmit = needsResponse && d.canSubmitEvidence && session.principal.kind !== "agent";
  const provider = disputeProviderLabel(d.paymentProvider);
  const evidenceLocation = provider === "PayPal" ? "the PayPal Resolution Center" : provider === "Stripe" ? provider : `your ${provider} dashboard`;
  const guarantee = d.fraudGuarantee;
  const dashboardUrl = safeExternalUrl(d.providerDashboardUrl ?? d.stripeDashboardUrl);
  const dashboardLink = dashboardUrl ? (
    <a href={dashboardUrl} target="_blank" rel="noopener noreferrer" data-archway-action="finance.dispute.respond" className={needsResponse && !canSubmit ? BUTTON_PRIMARY : BUTTON_SECONDARY}>
      {needsResponse && !canSubmit ? "Respond" : "View"} in {provider}
    </a>
  ) : null;
  const due = needsResponse ? evidenceDueText(d.evidenceDueBy, new Date()) : "";

  return (
    <Page
      title={`${disputeTypeLabel(d.type)}${d.order ? ` for ${d.order.name}` : ""}`}
      breadcrumb={BACK}
      badges={<StatusBadge label={st.label} tone={st.tone} />}
      subtitle={`${disputeReference(d)} · Opened ${formatDateTime(d.initiatedAt, timeZone)}`}
      primary={dashboardLink ?? undefined}
    >
      <DetailLayout
        main={
          <>
            {needsResponse && (
              <div role="status" className={`banner ${due.startsWith("Overdue") ? "banner-err" : "banner-warn"}`} data-testid="dispute-banner">
                <p className="font-medium text-fg">{disputeTypeLabel(d.type)} needs a response{d.evidenceDueBy ? ` by ${formatDateShort(d.evidenceDueBy, timeZone)}` : ""}</p>
                <p className="mt-0.5 text-xs text-muted">{due ? `${due}. ` : ""}{canSubmit ? `Review and submit your evidence to ${provider} below.` : `Evidence is submitted in ${evidenceLocation}.`}</p>
              </div>
            )}
            <Card title="Details">
              <dl>
                <Row label="Amount" testId="dispute-amount">{formatMoneyV2(d.amount)}</Row>
                <Row label="Provider">{provider}</Row>
                {guarantee && (
                  <Row label="Fraud guarantee">
                    {disputeProviderLabel(guarantee.provider)} · {fraudGuaranteeStatusLabel(guarantee.guaranteeStatus)}
                    {guarantee.claimId && ["submitted", "won", "lost"].includes(guarantee.guaranteeStatus) && ` · ${guarantee.claimId}`}
                  </Row>
                )}
                <Row label="Type">{disputeTypeLabel(d.type)}</Row>
                <Row label="Status" testId="dispute-status">{st.label}</Row>
                <Row label="Reason" testId="dispute-reason">{disputeReasonLabel(d.reasonDetails.reason)}</Row>
                {d.reasonDetails.networkReasonCode && <Row label="Network reason code">{d.reasonDetails.networkReasonCode}</Row>}
              </dl>
            </Card>
            <Card title="Evidence">
              <dl>
                <Row label="Evidence due by" testId="dispute-due">{d.evidenceDueBy ? <>{formatDateTime(d.evidenceDueBy, timeZone)}{due && <span className="ml-2 text-xs font-normal text-muted">{due}</span>}</> : "—"}</Row>
                <Row label="Evidence sent on">{d.evidenceSentOn ? formatDateTime(d.evidenceSentOn, timeZone) : "Not sent"}</Row>
                <Row label="Finalized on">{d.finalizedOn ? formatDateTime(d.finalizedOn, timeZone) : "—"}</Row>
              </dl>
              {canSubmit && <EvidenceForm key={d.id} dispute={d} />}
            </Card>
          </>
        }
        aside={
          <Card title="Order">
            {d.order ? (
              <Link href={`/orders/${d.order.orderId}`} data-testid="dispute-order" className="text-sm font-semibold text-fg hover:underline">{d.order.name}</Link>
            ) : (
              <p className="text-sm text-muted">We couldn&rsquo;t match this to an order.</p>
            )}
          </Card>
        }
      />
    </Page>
  );
}
