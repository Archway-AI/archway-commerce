import { TriangleAlert } from "lucide-react";
import { ReviewPanel } from "../review-panel.tsx";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Page } from "../../../../components/page.tsx";
import { Card, StatusBadge, approvalTone } from "../../../../components/ui.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { ApprovalDetailResponse } from "../../../../lib/engine-types.ts";
import { actionLabel } from "../../../../lib/action-label.ts";
import { canDecideApproval, canExecuteApproval, formatMoney } from "../../../../lib/format.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { shortDateTime } from "../../../../lib/relative.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import { ApprovalDecision } from "../approval-decision.tsx";

function matchesRequest(order: { id: string; number: number; legacyId?: string }, orderId: unknown, refundRef: unknown) {
  if (!order.id || !Number.isSafeInteger(order.number) || order.number < 1) return false;
  if (orderId !== undefined && orderId !== order.id && !(order.legacyId && orderId === `gid://shopify/Order/${order.legacyId}`)) return false;
  if (refundRef === undefined) return orderId === order.id;
  if (typeof refundRef !== "string") return false;
  if (/^[1-9]\d{0,8}$/.test(refundRef)) return refundRef === String(order.number);
  if (/^[1-9]\d{9,17}$/.test(refundRef)) return refundRef === order.legacyId;
  return refundRef === order.id;
}

function refundQuantity(lines: readonly unknown[]): string {
  if (lines.length === 0) return "No lines";
  const count = lines.length === 1 ? "1 line" : `${lines.length} lines`;
  let units = 0;
  for (const line of lines) {
    const quantity = line && typeof line === "object" && "quantity" in line ? line.quantity : null;
    if (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity <= 0 || !Number.isSafeInteger(units + quantity)) {
      return `${count} (unit count not known)`;
    }
    units += quantity;
  }
  return `${units} ${units === 1 ? "unit" : "units"} on ${count}`;
}

export async function ApprovalReview({ id, closeHref }: { id: string; closeHref?: string }) {
  const session = await requireServerSession();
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
        <div role="alert" className="rounded-lg border border-line bg-surface-subtle p-3">
          We couldn&rsquo;t load this approval request.
        </div>
      </div>
    );
  }

  const approval = res.data.approval;
  if (approval.id !== id) notFound();
  const refund = approval.action === "cm.payment.refund";
  const orderId = approval.params?.orderId;
  // The refund route stores the checked order UUID in idOrNumber. Older requests may use a number.
  const refundRef = refund ? approval.params?.idOrNumber : undefined;
  const lookup = typeof refundRef === "string" && /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[1-9]\d{0,17})$/i.test(refundRef)
    ? refundRef : orderId;
  const orderRes = typeof lookup === "string" && lookup
    ? await engineOrgFetch<{ order: { id: string; number: number; legacyId?: string } }>(session, `/orders/${encodeURIComponent(lookup)}`)
    : null;
  const found = orderRes?.ok ? orderRes.data.order : null;
  const order = found && matchesRequest(found, orderId, refundRef) ? found : null;
  const orderField = orderId === undefined ? "idOrNumber" : "orderId";
  const check = canDecideApproval(session.principal, approval);
  const finishCheck = canExecuteApproval(session.principal, approval);
  const runnable = approval.status === "outcome_unknown" || approval.status === "approved";
  // The request's own fields in plain rows (nested values are summarised, never dumped as JSON).
  const fields = Object.entries((approval.params ?? {}) as Record<string, unknown>).filter(([k]) => !/^(id|expectedVersion|version)$/i.test(k));
  if (refund) fields.sort(([a], [b]) => Number(b === orderField) - Number(a === orderField));
  function fieldName(key: string) {
    const words = key.replace(/([A-Z])/g, " $1").replace(/_/g, " ").trim().toLowerCase();
    return words.charAt(0).toUpperCase() + words.slice(1);
  }
  function show(value: unknown, field?: string): string {
    if (value == null) return "Not known";
    if (typeof value === "boolean") return value ? "Yes" : "No";
    if (Array.isArray(value)) {
      if (refund && (field === "refundLineItems" || field === "lineItems")) return refundQuantity(value);
      return value.length === 1 ? "1 entry" : `${value.length} entries`;
    }
    if (typeof value !== "object") return String(value);
    return Object.entries(value)
      .filter(([, x]) => typeof x !== "object")
      .map(([key, x]) => `${fieldName(key)}: ${show(x)}`).join(", ") || "—";
  }

  // A failed execution cannot be approved again. Show its recorded decision
  // in the panel, keeping the execution alert and the server status for every action.
  const decisionStatus = closeHref && approval.status === "failed" && approval.approverId ? "approved" : approval.status;
  const badges = (
        <span className="flex flex-wrap items-center gap-1.5">
          <StatusBadge label={decisionStatus === "failed" ? "Failed" : decisionStatus === "approved" ? "Approved" : decisionStatus} tone={approvalTone(decisionStatus)} />
          {approval.movesMoney && <span className="text-[13px] text-muted">Moves money</span>}
        </span>
  );
  const title = actionLabel(approval.action);
  const terminal = !runnable && approval.status !== "pending";
  const decision = (
        <div>
          <ReviewSection compact={Boolean(closeHref)} title={terminal ? "Result" : runnable ? "Finish request" : "Decision"}>
            {terminal && (
              <div className="mb-2 space-y-2 text-sm">
                {approval.status === "failed" ? (
                  <div role="alert" className="space-y-3">
                    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface-subtle p-3">
                      <TriangleAlert className="size-4" aria-hidden />
                      <strong className="font-medium">{refund ? "Refund failed" : "Execution failed"}</strong>
                      {order?.number && <Link className="ml-auto rounded text-[13px] font-medium border border-line bg-surface px-2 py-1" href={`/orders/${order.number}`}>Open order</Link>}
                    </div>
                    <p className="text-muted">
                      {approval.approverId && "The approval is saved. "}
                      {refund && order?.number ? `Check the payment on order ${order.number}.` : "Check the result before submitting another request."}
                    </p>
                    {approval.outcome && "error" in approval.outcome && <p className="text-[13px] text-muted">{approval.outcome.error}</p>}
                  </div>
                ) : approval.outcome && "ok" in approval.outcome && approval.outcome.ok ? (
                  <div className="banner banner-ok">Done.</div>
                ) : <p>{check.allowed ? approval.status : check.reason}</p>}
                {approval.status !== "failed" && order?.number && <Link className="underline" href={`/orders/${order.number}`}>Open order #{order.number}</Link>}
              </div>
            )}
            {approval.outcome && "unknown" in approval.outcome && (
              <div role="status" className="banner banner-warn">
                <p>Outcome unknown.{approval.action === "cm.payment.refund" && " Do not refund again until it settles."}</p>
                <p>{approval.outcome.reason}</p>
              </div>
            )}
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
                key={approval.id}
                action={approval.action}
                approvalId={approval.id}
                status={approval.status}
                allowed={check.allowed}
                blockedReason={check.allowed ? undefined : check.reason}
                canFinish={finishCheck.allowed}
                finishBlockedReason={finishCheck.allowed ? undefined : finishCheck.reason}
              />
            )}
          </ReviewSection>
        </div>
  );
  const content = (
    <div className={closeHref ? "space-y-4" : "grid gap-3 lg:grid-cols-3"}>
        <div className={closeHref ? "space-y-4" : "space-y-3 lg:col-span-2"}>
          <ReviewSection compact={Boolean(closeHref)} title="Request">
            <dl className="grid gap-3 text-sm">
              <div>
                <dt className="text-xs text-muted">Requested by</dt>
                <dd className="font-medium text-fg">{approval.requester.display} ({approval.requester.kind})</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Requested</dt>
                <dd className="text-fg">{shortDateTime(approval.createdAt, timeZone)}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Expires</dt>
                <dd className="text-fg">{shortDateTime(approval.expiresAt, timeZone)}</dd>
              </div>
              {!refund && approval.reason && <div><dt className="text-xs text-muted">Reason</dt><dd>{approval.reason}</dd></div>}
              {!closeHref && approval.decidedAt && (
                <div>
                  <dt className="text-xs text-muted">Decided</dt>
                  <dd className="text-fg">{shortDateTime(approval.decidedAt, timeZone)}</dd>
                </div>
              )}
              {approval.decisionNote && (
                <div className="sm:col-span-2">
                  <dt className="text-xs text-muted">Decision note</dt>
                  <dd className="text-fg">{approval.decisionNote}</dd>
                </div>
              )}
            </dl>
          </ReviewSection>

          {(fields.length > 0 || refund) && (
            <ReviewSection compact={Boolean(closeHref)} title="What will change">
              <dl className="grid gap-2 text-sm">
                {fields.filter(([key]) => {
                  if (!refund) return true;
                  if (key === "idOrNumber" && order && orderField === "orderId") return false;
                  return !(closeHref && key === "currency" && typeof approval.params.currency === "string" && /^\d+$/.test(String(approval.params.amountMinor)));
                }).map(([k, v]) => k === orderField && order?.number ? (
                  <div key={k}><dt className="text-xs text-muted">Order</dt>
                    <dd><Link href={`/orders/${order.number}`} className="underline">#{order.number}</Link></dd>
                  </div>
                ) : (
                  <div key={k}>
                    <dt className="text-xs text-muted">{k === "amountMinor" && typeof approval.params.currency === "string" ? (refund ? "Refund" : "Amount") : fieldName(k)}</dt>
                    <dd className="break-words text-fg">{k === "amountMinor" && typeof approval.params.currency === "string" && (typeof v === "string" || Number.isSafeInteger(v)) && /^\d+$/.test(String(v))
                      ? formatMoney(String(v), approval.params.currency) : show(v, k)}</dd>
                  </div>
                ))}
                {refund && <div><dt className="text-xs text-muted">Reason</dt><dd>{approval.reason || "Not known"}</dd></div>}
              </dl>
            </ReviewSection>
          )}


        </div>

        {closeHref && <Link className="block text-[13px] font-medium underline" href={`/approvals/${encodeURIComponent(id)}`}>Full review</Link>}
        {(!closeHref || terminal || approval.status === "pending") && decision}
      </div>
  );
  return closeHref ? (
    <ReviewPanel pending={approval.status === "pending"} footer={runnable ? decision : null} id={id} title={title} closeHref={closeHref}>
      {badges}
      {content}
    </ReviewPanel>
  ) : (
    <Page title={title} breadcrumb={[{ label: "Approvals", href: "/approvals" }]} badges={badges}>
      {content}
    </Page>
  );
}

function ReviewSection({ title, compact, children }: { title: string; compact: boolean; children: React.ReactNode }) {
  if (compact && (title === "Decision" || title === "Result")) return <section className="mt-4">{children}</section>;
  return compact ? (
    <section className="mt-4 rounded-lg border border-line p-4 [&_dl>div]:flex [&_dl>div]:justify-between [&_dl>div]:gap-3 [&_dd]:min-w-0 [&_dd]:text-right [&_dd]:wrap-anywhere [&_dt]:shrink-0 [&_dt]:text-[13px] [&_dd]:text-[13px]">
      <h2 className="sr-only">{title}</h2>
      {children}
    </section>
  ) : <Card title={title}>{children}</Card>;
}
