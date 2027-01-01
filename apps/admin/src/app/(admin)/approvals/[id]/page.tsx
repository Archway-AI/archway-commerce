import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Page } from "../../../../components/page.tsx";
import { Card, StatusBadge, approvalTone } from "../../../../components/ui.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { ApprovalDetailResponse } from "../../../../lib/engine-types.ts";
import { actionLabel } from "../../../../lib/action-label.ts";
import { canDecideApproval, canExecuteApproval, formatApprovalAmount, formatRefundAmount } from "../../../../lib/format.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { relativeDate } from "../../../../lib/relative.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import { ApprovalDecision } from "../approval-decision.tsx";

export const metadata: Metadata = { title: "Approval detail" };
export const dynamic = "force-dynamic";

function refundUnits(lines: unknown): string {
  if (lines == null) return "No lines listed";
  if (!Array.isArray(lines)) return "Unit count unavailable";
  if (!lines.length) return "No lines listed";
  const label = lines.length === 1 ? "1 line" : `${lines.length} lines`;
  let units = 0;
  for (const line of lines) {
    const raw: unknown = line?.quantity;
    const quantity = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw;
    if (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity <= 0 || !Number.isSafeInteger(units + quantity)) {
      return `${label} (unit count unavailable)`;
    }
    units += quantity;
  }
  return `${units} ${units === 1 ? "unit" : "units"} on ${label}`;
}

export default async function ApprovalDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await requireServerSession();
  const { id } = await params;

  const [res, timeZone] = await Promise.all([
    engineOrgFetch<ApprovalDetailResponse>(session, `/approvals/${encodeURIComponent(id)}`),
    getShopTimezone(session),
  ]);

  if (!res.ok && res.status === 404) {
    notFound();
  }
  if (!res.ok) {
    return (
      <div>
        <Page title="Approval request" breadcrumb={[{ label: "Approvals", href: "/approvals" }]} />
        <div role="alert" className="banner banner-err">
          We couldn&rsquo;t load this approval request.
        </div>
      </div>
    );
  }

  const approval = res.data.approval;
  const check = canDecideApproval(session.principal, approval);
  const finishCheck = canExecuteApproval(session.principal, approval);
  const runnable = approval.status === "outcome_unknown" || approval.status === "approved";
  // The request's own fields in plain rows (nested values are summarised, never dumped as JSON).
  const refund = approval.action === "cm.payment.refund";
  const details = approval.params ?? {};
  const returned = details.processReturn;
  const returnLines = returned && typeof returned === "object" && "returnLineItems" in returned
    ? returned.returnLineItems : undefined;
  const fields = Object.entries(details).filter(([key]) =>
    !/^(id|expectedVersion|version)$/i.test(key) &&
    !(refund && ["amountMinor", "shippingMinor", "refundLineItems", "lineItems"].includes(key))
  );
  const show = (v: unknown): string =>
    v === null || v === undefined ? "—" : Array.isArray(v) ? `${v.length} item${v.length === 1 ? "" : "s"}` : typeof v === "object" ? Object.entries(v as Record<string, unknown>).filter(([, x]) => typeof x !== "object").map(([k, x]) => `${k}: ${String(x)}`).join(", ") || "—" : String(v);

  return (
    <Page
      title={actionLabel(approval.action)}
      breadcrumb={[{ label: "Approvals", href: "/approvals" }]}
      badges={
        <span className="flex flex-wrap items-center gap-1.5">
          <StatusBadge label={approval.status} tone={approvalTone(approval.status)} />
          {approval.movesMoney && <StatusBadge label="Involves money" tone="danger" />}
        </span>
      }
    >
      <div className="grid gap-3 lg:grid-cols-3">
        <div className="space-y-3 lg:col-span-2">
          <Card title="Request">
            <dl className="grid gap-3 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-xs text-muted">Requested by</dt>
                <dd className="font-medium text-fg">{approval.requester.display} ({approval.requester.kind})</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Requested</dt>
                <dd className="text-fg">{relativeDate(approval.createdAt, new Date(), timeZone)}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Expires</dt>
                <dd className="text-fg">{relativeDate(approval.expiresAt, new Date(), timeZone)}</dd>
              </div>
              {approval.decidedAt && (
                <div>
                  <dt className="text-xs text-muted">Decided</dt>
                  <dd className="text-fg">{relativeDate(approval.decidedAt, new Date(), timeZone)}</dd>
                </div>
              )}
              {approval.decisionNote && (
                <div className="sm:col-span-2">
                  <dt className="text-xs text-muted">Decision note</dt>
                  <dd className="text-fg">{approval.decisionNote}</dd>
                </div>
              )}
            </dl>
          </Card>

          {(refund || fields.length > 0) && (
            <Card title="What will change">
              <dl className="grid gap-2 text-sm sm:grid-cols-2">
                {refund && (
                  <>
                    <div>
                      <dt className="text-xs text-muted">Refund amount</dt>
                      <dd className="break-words text-fg">{formatApprovalAmount(approval) ?? "Amount unavailable"}</dd>
                    </div>
                    {details.shippingMinor != null && (
                      <div>
                        <dt className="text-xs text-muted">Shipping included in refund</dt>
                        <dd className="break-words text-fg">{formatRefundAmount(details.shippingMinor, details.currency, "shipping") ?? "Amount unavailable"}</dd>
                      </div>
                    )}
                    <div>
                      <dt className="text-xs text-muted">{returnLines != null ? "Returned items" : "Refund items"}</dt>
                      <dd className="break-words text-fg">{refundUnits(details.refundLineItems ?? details.lineItems ?? returnLines)}</dd>
                    </div>
                  </>
                )}
                {fields.map(([k, v]) => (
                  <div key={k}>
                    <dt className="text-xs capitalize text-muted">{k.replace(/([A-Z])/g, " $1").replace(/_/g, " ").toLowerCase()}</dt>
                    <dd className="break-words text-fg">{show(v)}</dd>
                  </div>
                ))}
              </dl>
            </Card>
          )}

          {approval.outcome && (
            <Card title="Result">
              {"unknown" in approval.outcome ? (
                <div role="status" className="banner banner-warn">
                  <p>Outcome unknown.{approval.action === "cm.payment.refund" && " Do not refund again until it settles."}</p>
                  <p>{approval.outcome.reason}</p>
                </div>
              ) : approval.outcome.ok ? (
                <div className="banner banner-ok">Done.</div>
              ) : (
                <div className="banner banner-err">This didn&rsquo;t go through: {approval.outcome.error}</div>
              )}
            </Card>
          )}
        </div>

        <div>
          <Card title={runnable ? "Finish request" : "Decision"}>
            {runnable && approval.action === "cm.giftcard.reissue_code" && typeof approval.params.id === "string" ? (
              <p className="text-sm">
                {finishCheck.allowed && session.principal.role === "owner" && session.principal.id === approval.requester.id ? (
                  <Link className="underline" prefetch={false} href={`/gift-cards/${encodeURIComponent(approval.params.id)}?approval=${encodeURIComponent(approval.id)}#reissue-code`}>
                    Finish on the gift card and copy the new code
                  </Link>
                ) : "The requesting owner can finish this reissue on the gift card and copy its new code."}
              </p>
            ) : (
              <ApprovalDecision
                approvalId={approval.id}
                status={approval.status}
                allowed={check.allowed}
                blockedReason={check.allowed ? undefined : check.reason}
                canFinish={finishCheck.allowed}
                finishBlockedReason={finishCheck.allowed ? undefined : finishCheck.reason}
              />
            )}
          </Card>
        </div>
      </div>
    </Page>
  );
}
