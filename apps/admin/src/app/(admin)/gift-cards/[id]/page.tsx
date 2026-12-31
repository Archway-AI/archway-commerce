import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Page } from "../../../../components/page.tsx";
import { Card, StatusBadge } from "../../../../components/ui.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { ApprovalDetailResponse, GiftCardSummary } from "../../../../lib/engine-types.ts";
import { formatMoneyV2 } from "../../../../lib/finance.ts";
import { effectiveGiftCardStatus, giftCardStatusBadge } from "../../../../lib/gift-cards.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { ReissueCode } from "./reissue-code.tsx";

export const metadata: Metadata = { title: "Gift card" };

type Detail = { giftCard: GiftCardSummary & { version: number }; canReissueCode: boolean };

export default async function GiftCardPage({ params, searchParams }: {
  params: Promise<{ id: string }>; searchParams: Promise<{ approval?: string }>;
}) {
  const session = await requireServerSession();
  const { id } = await params;
  const result = await engineOrgFetch<Detail>(session, `/gift-cards/${encodeURIComponent(id)}`);
  if (!result.ok) {
    if (result.status === 404 || result.status === 400) notFound();
    throw new Error(result.error);
  }
  const { giftCard, canReissueCode } = result.data;
  const owner = session.principal.role === "owner" && !session.principal.sharedToken;
  const requestId = (await searchParams).approval;
  let approvedRequestId: string | null = null;
  if (owner && canReissueCode && typeof requestId === "string") {
    const approvalRead = await engineOrgFetch<ApprovalDetailResponse>(session, `/approvals/${encodeURIComponent(requestId)}`);
    const approval = approvalRead.ok ? approvalRead.data.approval : null;
    if (approval?.id !== requestId || approval.action !== "cm.giftcard.reissue_code" || approval.params.id !== id ||
        approval.executor !== "commerce" || approval.requester.id !== session.principal.id) notFound();
    if (approval.status === "approved" || approval.status === "outcome_unknown") approvedRequestId = approval.id;
  }
  const balance = giftCard.balance;
  const badge = giftCardStatusBadge(effectiveGiftCardStatus(giftCard));
  return (
    <Page
      title={`Gift card ending ${giftCard.lastCharacters ?? "—"}`}
      breadcrumb={[{ label: "Gift cards", href: "/gift-cards" }]}
      badges={giftCard.enabled === undefined ? "Not known" : <StatusBadge label={badge.label} tone={badge.tone} />}
    >
      <div className="max-w-[760px] space-y-5">
        <Card>
          <p className="text-[13px] text-muted">Balance</p>
          <p className="text-2xl font-semibold tabular-nums">{formatMoneyV2(balance)}</p>
        </Card>
        {canReissueCode && owner && giftCard.version !== undefined && <Card title="Reissue code"><ReissueCode id={id} ending={giftCard.lastCharacters} balance={formatMoneyV2(balance)} version={giftCard.version} approvedRequestId={approvedRequestId} /></Card>}
      </div>
    </Page>
  );
}
