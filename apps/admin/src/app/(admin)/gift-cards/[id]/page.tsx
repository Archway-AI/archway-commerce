import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Page } from "../../../../components/page.tsx";
import { StatusBadge } from "../../../../components/ui.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { ApprovalDetailResponse, GiftCardSummary } from "../../../../lib/engine-types.ts";
import { formatMoney, inputToMinor } from "../../../../lib/format.ts";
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
    if (approval?.action !== "cm.giftcard.reissue_code" || approval.params.id !== id ||
        approval.executor !== "commerce" || approval.requester.id !== session.principal.id) notFound();
    if (approval.status === "approved" || approval.status === "outcome_unknown") approvedRequestId = approval.id;
  }
  const balance = giftCard.balance;
  const badge = giftCardStatusBadge(effectiveGiftCardStatus(giftCard));
  return (
    <Page
      title={`Gift card ending ${giftCard.lastCharacters}`}
      breadcrumb={[{ label: "Gift cards", href: "/gift-cards" }]}
      badges={<StatusBadge label={badge.label} tone={badge.tone} />}
    >
      <section className="space-y-4 rounded-[var(--radius-lg)] border border-line bg-surface p-4">
        {balance && <p>Balance: {formatMoney(inputToMinor(balance.amount, balance.currencyCode), balance.currencyCode)}</p>}
        {canReissueCode && owner && <ReissueCode id={id} version={giftCard.version} approvedRequestId={approvedRequestId} />}
      </section>
    </Page>
  );
}
