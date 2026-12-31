import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Page } from "../../../../components/page.tsx";
import { LoadError } from "../../../../components/settings-gate.tsx";
import { Card, StatusBadge } from "../../../../components/ui.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { ApprovalDetailResponse } from "../../../../lib/engine-types.ts";
import { formatDateShort, formatDateTime } from "../../../../lib/format.ts";
import { effectiveGiftCardStatus, giftCardStatusBadge } from "../../../../lib/gift-cards.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import {
  formatGiftCardMoney,
  formatLedgerDelta,
  ledgerKindLabel,
  type GiftCardDetailResponse,
} from "../gift-card-model.ts";
import { GiftCardDetailControls } from "./gift-card-detail-controls.tsx";
import { ReissueCode } from "./reissue-code.tsx";

export const metadata: Metadata = { title: "Gift card" };
export const dynamic = "force-dynamic";

export default async function GiftCardPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ approval?: string }>;
}) {
  const session = await requireServerSession();
  const { id } = await params;
  const [result, timeZone] = await Promise.all([
    engineOrgFetch<GiftCardDetailResponse>(session, `/gift-cards/${encodeURIComponent(id)}`),
    getShopTimezone(session),
  ]);
  if (!result.ok) {
    if (result.status === 404 || result.status === 400) notFound();
    return (
      <Page title="Gift card" breadcrumb={[{ label: "Gift cards", href: "/gift-cards" }]}>
        <LoadError what="This gift card" />
      </Page>
    );
  }
  const { giftCard, canReissueCode } = result.data;
  const ledger = Array.isArray(result.data.ledger) ? result.data.ledger : [];
  const owner = session.principal.role === "owner" && !session.principal.sharedToken;
  const requestId = (await searchParams).approval;
  let approvedRequestId: string | null = null;
  if (owner && canReissueCode && typeof requestId === "string") {
    const approvalRead = await engineOrgFetch<ApprovalDetailResponse>(session, `/approvals/${encodeURIComponent(requestId)}`);
    const approval = approvalRead.ok ? approvalRead.data.approval : null;
    if (
      approval?.action !== "cm.giftcard.reissue_code" ||
      approval.params.id !== id ||
      approval.executor !== "commerce" ||
      approval.requester.id !== session.principal.id
    ) {
      notFound();
    }
    if (approval.status === "approved" || approval.status === "outcome_unknown") approvedRequestId = approval.id;
  }

  const fallbackCurrency = session.principal.currency;
  const badge = giftCardStatusBadge(effectiveGiftCardStatus(giftCard));
  const maskedCode = giftCard.maskedCode ?? `•••• •••• •••• ${giftCard.lastCharacters}`;

  return (
    <Page
      title={`Gift card ending ${giftCard.lastCharacters}`}
      breadcrumb={[{ label: "Gift cards", href: "/gift-cards" }]}
      badges={<StatusBadge label={badge.label} tone={badge.tone} />}
    >
      <div className="space-y-4">
        {giftCard.heldForOrder && (
          <div role="status" className="banner banner-warn">
            <p className="font-medium text-fg">Suspended while an order hold is open.</p>
            <p className="mt-0.5 text-xs text-muted">
              Releasing the order hold restores this card unless it is disabled permanently.
            </p>
          </div>
        )}

        <Card title="Summary">
          <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <dt className="text-xs font-medium text-muted">Current balance</dt>
              <dd className="mt-1 text-xl font-semibold tracking-tight text-fg tabular-nums">
                {formatGiftCardMoney(giftCard.balance, fallbackCurrency)}
              </dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-muted">Initial value</dt>
              <dd className="mt-1 text-xl font-semibold tracking-tight text-fg tabular-nums">
                {formatGiftCardMoney(giftCard.initialValue, fallbackCurrency)}
              </dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-muted">Card code</dt>
              <dd className="mt-1.5 font-mono text-sm text-fg">{maskedCode}</dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-muted">Status</dt>
              <dd className="mt-1.5 flex flex-wrap items-center gap-2">
                <StatusBadge label={badge.label} tone={badge.tone} />
                {giftCard.deactivatedAt && (
                  <span className="text-xs text-muted">
                    Disabled {formatDateShort(giftCard.deactivatedAt, timeZone)}
                  </span>
                )}
              </dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-muted">Expires</dt>
              <dd className="mt-1 text-sm text-fg">
                {giftCard.expiresOn ? formatDateShort(giftCard.expiresOn, timeZone) : "Never"}
              </dd>
            </div>
            <div>
              <dt className="text-xs font-medium text-muted">Issued</dt>
              <dd className="mt-1 text-sm text-fg tabular-nums">
                {formatDateTime(giftCard.createdAt, timeZone)}
              </dd>
            </div>
          </dl>
        </Card>

        <GiftCardDetailControls card={giftCard} />

        {canReissueCode && owner && (
          <Card title="Reissue code" description="Generate a replacement bearer code for this refund gift card.">
            <ReissueCode id={id} version={giftCard.version} approvedRequestId={approvedRequestId} />
          </Card>
        )}

        <Card title="Transaction ledger" description="Every balance change recorded for this gift card.">
          {ledger.length === 0 ? (
            <p className="text-sm text-muted">No ledger entries recorded yet.</p>
          ) : (
            <div className="min-w-0 max-w-full overflow-x-auto">
              <table className="w-full border-collapse text-left text-sm">
                <thead>
                  <tr className="border-b border-line text-xs text-muted">
                    <th className="py-2 pr-3 font-medium">Date</th>
                    <th className="py-2 pr-3 font-medium">Activity</th>
                    <th className="py-2 pr-3 font-medium">Reference</th>
                    <th className="py-2 pr-3 font-medium text-right">Amount</th>
                    <th className="py-2 font-medium text-right">Balance after</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {ledger.map((entry) => (
                    <tr key={entry.id}>
                      <td className="py-2 pr-3 whitespace-nowrap text-xs text-muted tabular-nums">
                        {formatDateTime(entry.createdAt, timeZone)}
                      </td>
                      <td className="py-2 pr-3 text-fg capitalize">{ledgerKindLabel(entry.kind)}</td>
                      <td className="py-2 pr-3 text-xs text-muted">
                        {entry.ref ? (
                          <code className="font-mono text-fg">
                            {entry.ref.type}:{entry.ref.id}
                          </code>
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="py-2 pr-3 text-right font-medium tabular-nums text-fg">
                        {formatLedgerDelta(entry.amount, fallbackCurrency)}
                      </td>
                      <td className="py-2 text-right tabular-nums text-fg">
                        {formatGiftCardMoney(entry.balanceAfter, fallbackCurrency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </Page>
  );
}
