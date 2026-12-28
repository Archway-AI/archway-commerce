import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ExternalLink } from "lucide-react";
import { DetailLayout } from "../../../../components/detail.tsx";
import { PlainBadge } from "../../../../components/badges.tsx";
import { Page } from "../../../../components/page.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { ReturnView } from "../../../../lib/engine-types.ts";
import { formatMoney } from "../../../../lib/format.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { shortDateTime } from "../../../../lib/relative.ts";
import { canCancelReturn, humanReason, returnStatusMeta } from "../../../../lib/returns.ts";
import { canWrite } from "../../../../lib/staff-roles.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import { loadShippingLabels } from "../../../../lib/shipping-labels-data.ts";
import { returnLabels } from "../../../../lib/shipping-labels.ts";
import { ReturnLabelCard } from "../../orders/[id]/shipping-labels.tsx";
import { ReturnActions } from "./return-actions.tsx";

export const metadata: Metadata = { title: "Return detail" };
export const dynamic = "force-dynamic";

type TimelineItem = { at: string; title: string; detail: string };

const card = "rounded-[var(--radius-lg)] border border-line bg-[var(--ds-card)] px-4 py-3 [&>h2]:-mx-4 [&>h2]:mb-3 [&>h2]:border-b [&>h2]:border-line [&>h2]:px-4 [&>h2]:pb-3 [&>h2]:text-sm [&>h2]:font-medium";
const cardTitle = "text-sm font-medium text-fg";
const row = "flex items-baseline justify-between gap-3";
const chip = "text-xs font-normal text-muted";

export default async function ReturnDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireServerSession();
  const { id } = await params;

  const [res, timeZone] = await Promise.all([engineOrgFetch<ReturnView>(session, `/returns/${encodeURIComponent(id)}`), getShopTimezone(session)]);
  if (!res.ok && res.status === 404) notFound();
  if (!res.ok) {
    return (
      <Page title="Return" breadcrumb={[{ label: "Returns", href: "/returns" }]}>
        <div role="alert" className="banner banner-err">Could not load this return. Refresh the page to try again.</div>
      </Page>
    );
  }

  const ret = res.data;
  // The prepaid label is read from the order's labels: this return's, direction return.
  const labelsRead = await loadShippingLabels(session, ret.order.id);
  const prepaid = labelsRead.ok ? returnLabels(labelsRead.data.labels, ret.id, ret.status) : null;
  const mayWrite = canWrite(session.principal.role, session.principal.scopes, "write_orders");
  const mayBuyLabel = canWrite(session.principal.role, session.principal.scopes, "write_fulfillments");
  const canceled = ret.status === "CANCELED";
  const status = returnStatusMeta(ret.status);
  const cur = ret.financialSummary.currency;
  const net = BigInt(ret.financialSummary.netDifferenceMinor);
  const balanceDue = BigInt(ret.financialSummary.balanceDueMinor);
  const pendingCharge = BigInt(ret.financialSummary.pendingChargeMinor);
  const collectable = balanceDue > pendingCharge ? balanceDue - pendingCharge : 0n;
  const refundable = BigInt(ret.refund?.refundableMinor ?? "0");
  const money = (minor: string | number | bigint) => formatMoney(minor, cur);
  const kind = ret.isExchange ? "Exchange" : "Return";

  const timeline: TimelineItem[] = [
    {
      at: ret.requestedAt,
      title: `${kind} requested`,
      detail: `Submitted by ${ret.requestedBy} via ${ret.source === "customer_portal" ? "customer returns portal" : "admin"}`,
    },
  ];
  if (ret.requestApprovedAt) {
    timeline.push({
      at: ret.requestApprovedAt,
      title: `${kind} approved`,
      detail: ret.isExchange ? "Exchange stock reserved and a new fulfillment created" : "Return authorization opened",
    });
  }
  if (ret.declinedAt) {
    timeline.push({
      at: ret.declinedAt,
      title: "Return declined",
      detail: `${humanReason(ret.decline?.reason ?? "OTHER")}${ret.decline?.note ? `: ${ret.decline.note}` : ""}`,
    });
  }
  for (const s of ret.settlements) {
    timeline.push({
      at: s.updatedAt,
      title: s.direction === "charge" ? `Exchange balance ${s.status}` : `Refund ${s.status}`,
      detail: `${formatMoney(s.amountMinor, s.currency)} via ${s.method.replace(/_/g, " ")}`,
    });
  }
  if (ret.closedAt) timeline.push({ at: ret.closedAt, title: "Return closed", detail: "Marked as complete" });
  if (canceled) timeline.push({ at: ret.updatedAt, title: "Return canceled", detail: "Items remain fulfilled" });
  timeline.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  return (
    <Page
      title={ret.name}
      breadcrumb={[{ label: "Returns", href: "/returns" }]}
      badges={
        <span className="flex flex-wrap items-center gap-1.5 [&>span]:text-[13px]! [&>span]:font-normal!">
          <PlainBadge label={ret.status === "REQUESTED" ? "Requested" : ret.status === "OPEN" ? "Open" : status.label} tone={status.tone} />
          {ret.isExchange && ret.status !== "OPEN" && <PlainBadge label="Exchange" tone="info" />}
        </span>
      }
      subtitle={`Requested ${shortDateTime(ret.requestedAt, timeZone)} from ${ret.source === "customer_portal" ? "the customer portal" : "admin"} for order ${ret.order.name}`}
      primary={mayWrite && (
        <ReturnActions returnData={ret} canCancel={canCancelReturn(ret, prepaid?.labels ?? [])} balanceDueMinor={collectable.toString()} refundableMinor={refundable.toString()} />
      )}
    >
      <DetailLayout
        main={
          <>
            {ret.decline && (
              <div role="status" className="banner banner-err">
                <p className="font-medium text-fg">Declined: {humanReason(ret.decline.reason)}</p>
                {ret.decline.note && <p className="mt-0.5 text-xs text-muted">{ret.decline.note}</p>}
              </div>
            )}

            <section className={card} aria-label="Return items">
              <h2 className={cardTitle}>Return items</h2>
              <div className="-mx-3 mt-2">
              <div className="min-w-0 max-w-full overflow-x-auto">
                <table className="w-full text-left text-sm [&_tr>:first-child]:pl-4 [&_tr>:last-child]:pr-4">
                  <thead className="text-xs text-dim [&_th]:font-normal"><tr>
                    <th scope="col" className="py-2 sm:w-1/2">Product</th><th scope="col" className="sm:w-1/4">Reason</th>
                    <th scope="col" className="text-right">Quantity</th><th scope="col" className="text-right">Value</th>
                  </tr></thead>
                  <tbody>{ret.returnLineItems.map(item => {
                    const price = item.lineItem?.unitPriceMinor;
                    return (
                      <tr key={item.id} className="border-t border-line">
                        <td className="py-3 pr-2 wrap-anywhere">
                          <p className="font-medium">{item.lineItem?.title ?? "Order item"}</p>
                          {item.lineItem?.variantTitle && item.lineItem.variantTitle !== "Default Title" && <span className={chip}>{item.lineItem.variantTitle}</span>}
                          {item.lineItem?.sku && <p className="text-xs text-muted">SKU: {item.lineItem.sku}</p>}
                          {item.customerNote && <p className="text-xs text-muted">{item.customerNote}</p>}
                          {!canceled && item.restockingFee && Number(item.restockingFee.amountMinor) > 0 && <p className="text-xs text-muted">Restocking fee ({item.restockingFee.percentage}%): {money(item.restockingFee.amountMinor)}</p>}
                        </td>
                        <td className="pr-2">{humanReason(item.returnReason)}</td>
                        <td className="text-right">{item.quantity}
                          {ret.status !== "REQUESTED" && <p className="text-xs text-muted">{item.processedQuantity} received · {item.restockedQuantity} restocked</p>}
                        </td>
                        <td className="pl-2 text-right" title={price == null ? undefined : `${money(price)} each`}>{price == null ? "—" : money(BigInt(price) * BigInt(item.quantity))}</td>
                      </tr>
                    );
                  })}</tbody>
                </table>
              </div>
              </div>

            </section>

            {ret.isExchange && (
              <section className={card} aria-label="Replacement items">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h2 className={cardTitle}>Replacement items</h2>
                    {ret.status === "REQUESTED" && <p className="mt-0.5 text-xs text-muted">Replacement items reserve stock when the return is approved and ship on a new fulfillment.</p>}
                  </div>
                  <Link href={`/orders/${ret.order.number}`} className="text-xs font-medium text-fg hover:underline">Fulfill on order {ret.order.name}</Link>
                </div>
                <ul className="mt-2 divide-y divide-line">
                  {ret.exchangeLineItems.map((ex) => (
                    <li key={ex.id} className="flex flex-wrap items-start justify-between gap-3 py-2.5 text-sm first:pt-0 last:pb-0">
                      <div>
                        <p className="flex items-center gap-1.5 font-medium text-fg">
                          {ex.title}
                          {ex.variantTitle && ex.variantTitle !== "Default Title" && <span className={chip}>{ex.variantTitle}</span>}
                        </p>
                        {ex.sku && <p className="mt-0.5 text-xs text-muted">SKU: {ex.sku}</p>}
                        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
                          <PlainBadge label={ex.stockReservedAt ? "Stock reserved" : "Awaiting approval"} tone={ex.stockReservedAt ? "success" : "warning"} />
                          {ex.fulfillmentOrderStatus && (
                            <span className="inline-flex items-center gap-1 text-muted">
                              Fulfillment: {ex.fulfillmentOrderStatus.replace(/_/g, " ")}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="text-right text-xs">
                        <p className="font-medium text-fg">{formatMoney(ex.unitPriceMinor, ex.currency)} × {ex.quantity}</p>
                        {BigInt(ex.discountMinor) > 0n && <p className="text-muted">Discount -{formatMoney(ex.discountMinor, ex.currency)}</p>}
                        <p className="mt-0.5 font-semibold text-fg">{formatMoney(ex.lineTotalMinor, ex.currency)}</p>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {labelsRead.ok && prepaid ? (
              <div className="[&_h2]:text-sm! [&_h2]:font-medium! [&_[data-testid=label-provider-hint]]:mt-4 [&_[data-testid=label-provider-hint]]:mb-4"><ReturnLabelCard orderId={ret.order.id} returnId={ret.id} labels={prepaid.labels} data={{ providerConfigured: labelsRead.data.providerConfigured, packages: labelsRead.data.packages }} currency={cur} timeZone={timeZone} canBuy={mayBuyLabel && prepaid.canBuy} /></div>
            ) : (
              <section className={card} aria-label="Return shipping label">
                <h2 className={cardTitle}>Return shipping label</h2>
                <p role="alert" className="mt-1 text-xs text-muted">Shipping labels could not be loaded, or your role cannot see them.</p>
              </section>
            )}

            <section className={card} aria-label="Timeline">
              <h2 className="mb-2 text-sm font-medium text-fg">Timeline</h2>
              <ol className="space-y-2.5 border-l border-line pl-4">
                {timeline.map((entry, idx) => (
                  <li key={`${entry.at}-${idx}`} className="relative flex items-start justify-between gap-3 text-sm">
                    <span className="absolute -left-[19px] top-1.5 size-1.5 rounded-full bg-muted" aria-hidden="true" />
                    <div className="min-w-0">
                      <p className="text-fg">{entry.title}</p>
                      <p className="text-xs text-muted">{entry.detail}</p>
                    </div>
                    <span className="shrink-0 text-xs text-muted">{shortDateTime(entry.at, timeZone)}</span>
                  </li>
                ))}
              </ol>
            </section>
          </>
        }
        aside={
          <>
            <section className={card} aria-label="Summary">
              <h2 className={`${cardTitle} mb-2`}>Summary</h2>
              {canceled ? (
                <p className="text-sm">No refund or payment is due for this canceled return.</p>
              ) : (
                <dl className="space-y-1.5 text-[13px]">
                  <div className={row}><dt className="text-muted">{ret.isExchange ? "Return items" : "Return items value"}</dt><dd>{money(ret.financialSummary.returnValueMinor)}</dd></div>
                  {BigInt(ret.financialSummary.restockingFeeMinor) > 0n && <div className={row}><dt className="text-muted">Restocking fee</dt><dd>-{money(ret.financialSummary.restockingFeeMinor)}</dd></div>}
                  {BigInt(ret.financialSummary.returnShippingFeeMinor) > 0n && <div className={row}><dt className="text-muted">Return shipping fee</dt><dd>-{money(ret.financialSummary.returnShippingFeeMinor)}</dd></div>}
                  {ret.isExchange && <div className={row}><dt className="text-muted">Replacement items</dt><dd>{money(ret.financialSummary.exchangeTotalMinor)}</dd></div>}
                  <div className={`${row} ${ret.isExchange ? "" : "border-t border-line pt-2 text-sm font-medium"}`}>
                    <dt>{net > 0n ? "Balance to collect" : net < 0n ? "Estimated refund" : "Net difference"}</dt>
                    <dd>{net === 0n ? "Even exchange" : money(net > 0n ? net : -net)}</dd>
                  </div>
                </dl>
              )}

              {ret.settlements.length > 0 && (
                <div className="mt-3 border-t border-line pt-3">
                  <p className="mb-2 text-xs font-medium text-muted">Settlements</p>
                  <ul className="space-y-2 text-xs">
                    {ret.settlements.map((s) => (
                      <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] border border-line px-3 py-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <PlainBadge label={s.status} tone={s.status === "succeeded" ? "success" : s.status === "pending" ? "warning" : "critical"} />
                          <span className="font-medium text-fg">{s.direction === "charge" ? "Exchange charge" : "Refund"} · {formatMoney(s.amountMinor, s.currency)}</span>
                          <span className="text-muted">({s.method.replace(/_/g, " ")})</span>
                        </div>
                        {s.paymentUrl && s.status === "pending" && (
                          <a href={s.paymentUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-fg underline">
                            Payment link <ExternalLink className="size-3" aria-hidden />
                          </a>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>

            <div className={card}>
              <h2 className={`${cardTitle} mb-1.5`}>Order</h2>
              <p className="flex justify-between text-[13px] text-muted">{ret.order.number}<Link href={`/orders/${ret.order.number}`} className="font-medium text-fg underline">Open order</Link></p>
            </div>
            <div className={card}>
              <h2 className={`${cardTitle} mb-1.5`}>Customer</h2>
              <p className="text-sm font-medium text-fg wrap-anywhere">{ret.order.email ?? "No email"}</p>
              <p className="text-xs text-muted">Requested by {ret.source === "customer_portal" ? "the customer" : ret.requestedBy}</p>
            </div>
            <div className={card}>
              <h2 className={`${cardTitle} mb-1.5`}>Notes</h2>
              <p className="text-sm text-fg">{ret.note || <span className="text-[13px] text-muted">No notes</span>}</p>
            </div>
          </>
        }
      />
    </Page>
  );
}
