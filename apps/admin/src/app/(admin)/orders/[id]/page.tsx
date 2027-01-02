import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { CardSkeleton } from "../../../../components/card-skeleton.tsx";
import { DetailLayout } from "../../../../components/detail.tsx";
import { ProductThumb } from "../../../../components/inv-ui/product-thumb.tsx";
import { RecordVersionProvider } from "../../../../components/record-version.tsx";
import { BUTTON_QUIET, Page } from "../../../../components/page.tsx";
import { FulfillmentBadge, PaymentBadge, PlainBadge } from "../../../../components/badges.tsx";
import type { SessionData } from "../../../../lib/session.ts";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { FinanceDisputeListResponse, MailingAddress, OrderDetailResponse, PaymentSchedulesResponse, PostPurchaseOfferView, SubscriptionContractView } from "../../../../lib/engine-types.ts";
import { awaitsEvidence, canViewFinance, disputeHref, disputeStatus, disputeTypeLabel, evidenceDueText, formatMoneyV2 } from "../../../../lib/finance.ts";
import { financeRead } from "../../../../lib/finance-reads.ts";
import { extractConversionSummary } from "../../../../lib/conversion-summary.ts";
import { clockTime, dayHeading, longDateTime } from "../../../../lib/relative.ts";
import { addressLines, formatMoney, linkedSubscriptionsForOrder } from "../../../../lib/format.ts";
import type { MetafieldRow as OrderMetafieldView } from "../../../../lib/inv/catalog.ts";
import { mediaPreviewUrl } from "../../../../lib/media-list.ts";
import { exchangeSummary, formatNetBalance, returnStatusMeta, returnTimelineEvents } from "../../../../lib/returns.ts";
import { fulfillmentEntries, isShipped, type TimelineEntry } from "../../../../lib/order-timeline.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { labelFulfillments } from "../../../../lib/shipping-labels.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import type { FulfillmentOrderView, FulfillmentView, LocationOption } from "../../../../lib/fulfillment-types.ts";
import { FulfillmentSection } from "./fulfillment-section.tsx";
import { ShippingBreakdown, hasShipmentBreakdown } from "./shipping-lines.tsx";
import { ShippingLabelsSection } from "./shipping-labels-section.tsx";
import { fulfillmentCards, fulfillmentTimeline, locationNames, remainingLines, shippingLocations, type LocationLike } from "../../../../lib/order-fulfillments.ts";
import { EditBalance } from "./edit-balance.tsx";
import { RiskCard } from "./risk-card.tsx";
import { Properties, splitProperties } from "./properties.tsx";
import { AuthorizationPanel } from "./authorization-panel.tsx";
import { PaymentSchedules } from "./payment-schedules.tsx";
import { paymentProviderLabel } from "./payment-provider.ts";
import { PostPurchaseOffersCard } from "./post-purchase-offers.tsx";
import { ArchiveOrderPanel, CancelPanel, CommentBox, FulfillActions, FulfillPanel, HoldPanel, OrderNotesCard, OrderShippingAddress, OrderTagsCard } from "./order-panels.tsx";

export const metadata: Metadata = { title: "Order detail" };
export const dynamic = "force-dynamic";

async function loadOrderDetails(session: SessionData, id: string) {
  const res = await engineOrgFetch<OrderDetailResponse>(session, `/orders/${encodeURIComponent(id)}`);
  if (!res.ok) return res;
  const { order } = res.data;
  const [metafieldsRes, schedulesRes] = await Promise.all([
    engineOrgFetch<{ metafields: OrderMetafieldView[] }>(session, `/metafields?ownerType=ORDER&ownerId=${encodeURIComponent(order.id)}`),
    // Only an order placed with a deposit has instalments: one part-paid, or one still waiting for its first charge.
    order.financialStatus === "partially_paid" || order.financialStatus === "pending"
      ? engineOrgFetch<PaymentSchedulesResponse>(session, `/orders/${encodeURIComponent(order.id)}/payment-schedules`)
      : Promise.resolve(null),
  ]);
  return { ...res, metafieldsRes, schedulesRes };
}

export default async function OrderDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await requireServerSession();
  const { id } = await params;

  const [orderRes, commentsRes, locationsRes, timeZone, disputesRead, editSessionsRes, offersRes, contractsByRef] = await Promise.all([
    loadOrderDetails(session, id),
    engineOrgFetch<{ comments: { id: string; author: { name: string }; message: string; createdAt: string }[] }>(session, `/orders/${encodeURIComponent(id)}/comments?first=100`),
    engineOrgFetch<{ locations: (LocationLike & { fulfillsOnlineOrders?: boolean })[] }>(session, "/locations"),
    getShopTimezone(session),
    // Show order chargebacks only to staff with finance access.
    canViewFinance(session.principal) ? financeRead<FinanceDisputeListResponse>(session, "disputes", { orderRef: id, limit: "50" }) : Promise.resolve(null),
    engineOrgFetch<{ calculatedOrders?: { id: string }[] }>(session, `/orders/${encodeURIComponent(id)}/edit-sessions`),
    engineOrgFetch<{ postPurchaseOffers: PostPurchaseOfferView[] }>(session, `/orders/${encodeURIComponent(id)}/post-purchase-offers`),
    engineOrgFetch<{ contracts: SubscriptionContractView[] }>(session, `/subscription-contracts?originOrderRef=${encodeURIComponent(id)}&limit=20`),
  ]);

  if (!orderRes.ok && orderRes.status === 404) {
    notFound();
  }
  if (!orderRes.ok) {
    return (
      <div>
        <Page title={`Order ${id}`} breadcrumb={[{ label: "Orders", href: "/orders" }]} />
        <div role="alert" className="banner banner-err">
          Could not load order: {orderRes.error}
        </div>
      </div>
    );
  }

  const { order, lines, shippingLines = [], discounts, paymentTransactions, refunds, customer, edits = [], fence = { unitRefunds: null, edits: null }, risk = null, returns: orderReturns = [], fulfillments = [], fulfillmentOrders = [] } = orderRes.data;
  // Older engines can silently ignore originOrderRef and return a page of unrelated contracts.
  const needsOrderId = contractsByRef.ok
    ? contractsByRef.data.contracts.some((contract) => contract.originOrderId !== order.id)
    : contractsByRef.status === 400;
  const contractsRes = needsOrderId
    ? await engineOrgFetch<{ contracts: SubscriptionContractView[] }>(session, `/subscription-contracts?originOrderId=${encodeURIComponent(order.id)}&limit=50`)
    : contractsByRef;
  const { metafieldsRes, schedulesRes } = orderRes;
  const postPurchaseOffers = offersRes.ok ? offersRes.data.postPurchaseOffers : [];
  const paymentSchedules = schedulesRes?.ok ? schedulesRes.data : null;
  // A part-paid order always says what is left; one still pending only when the engine holds instalments for it.
  const showSchedules = paymentSchedules !== null && (order.financialStatus === "partially_paid" || paymentSchedules.schedules.length > 0);
  // The order-scoped endpoint omits personal data for restricted readers.
  const metafields = metafieldsRes.ok ? metafieldsRes.data.metafields : [];
  const hasOpenEditDraft =
    editSessionsRes.ok &&
    Array.isArray(editSessionsRes.data?.calculatedOrders) &&
    editSessionsRes.data.calculatedOrders.length > 0;
  const orderDisputes = disputesRead?.kind === "ok" ? disputesRead.data.disputes.filter((d) => d.order?.orderId === order.id) : [];
  const owedMinor = Number(order.amountOwedMinor ?? 0);
  // An order placed with a manual payment that nothing has paid yet: the engine's mark-as-paid takes it with no edit (src/orders/manual-payment.ts manualAmount).
  const manualPending = Boolean(order.manualPayment) && order.financialStatus === "pending" && Number(order.totals.capturedMinor) === 0 && !(order.hold && !order.hold.resolution) && order.status !== "cancelled";
  const refundableByEditMinor = Number(order.amountRefundableByEditMinor ?? 0);
  const contracts = contractsRes.ok ? contractsRes.data.contracts : [];
  const allLocations = locationsRes.ok ? locationsRes.data.locations : [];
  const places = locationNames(allLocations);
  const subLink = linkedSubscriptionsForOrder(order, contracts);
  // Refunds the engine has taken but Stripe has not settled are not in `refundedMinor` yet (the engine counts a Stripe share when Stripe's refund is booked),
  // so a second tab or device would offer the same money again. They come off what can be refunded, and the order says they are waiting.
  const pendingRefundMinor = refunds.filter((r) => r.status === "pending").reduce((sum, r) => sum + Number(r.amountMinor), 0);
  const refundableMinor = Math.max(
    0,
    Number(order.totals.capturedMinor) - Number(order.totals.refundedMinor) - pendingRefundMinor,
  );

  // Build chronological timeline from order events, payments, holds, and refunds.
  const timeline: TimelineEntry[] = [
    {
      at: order.placedAt,
      label: `Order #${order.number} placed`,
      detail: `By ${order.email} for ${formatMoney(order.totals.totalMinor, order.currency)}`,
    },
  ];
  for (const tx of paymentTransactions) {
    const provider = paymentProviderLabel(tx.provider);
    timeline.push({
      at: tx.created,
      label: `Payment ${tx.kind} ${tx.status}`,
      detail: `${formatMoney(tx.amountMinor, tx.currency)}${provider ? ` · ${provider}` : ""}`,
    });
  }
  if (order.hold?.resolvedAt) {
    timeline.push({
      at: order.hold.resolvedAt,
      label: `Hold ${order.hold.resolution ?? "resolved"}`,
      detail: `${order.hold.resolvedBy ?? "Staff"}${order.hold.note ? ` — ${order.hold.note}` : ""}`,
    });
  }
  for (const rf of refunds) {
    timeline.push({
      at: rf.created,
      label: `Refund ${rf.status}`,
      detail: `${formatMoney(rf.amountMinor, order.currency)}${rf.reason ? ` · ${rf.reason}` : ""}`,
    });
  }
  // A shipment that has gone is a card and a timeline entry of its own (lib/order-fulfillments.ts); one still requested, or that failed, is only said here.
  timeline.push(...fulfillmentEntries(fulfillments));
  for (const c of commentsRes.ok ? commentsRes.data.comments : []) {
    timeline.push({ at: c.createdAt, label: `Comment by ${c.author.name}`, detail: c.message, comment: true });
  }
  for (const e of edits) {
    const lineSummary = e.changes.map((c) => (c.op === "add" ? `Added ${c.title} × ${c.toQuantity}` : c.toQuantity === 0 ? `Removed ${c.title}` : `${c.title}: ${c.fromQuantity} → ${c.toQuantity}`));
    const shippingSummary = (e.shippingChanges ?? []).map((s) => (
      s.op === "add_shipping" ? `Added shipping ${s.title} (${formatMoney(s.toPriceMinor ?? "0", order.currency)})`
        : s.op === "remove_shipping" ? `Removed shipping ${s.title}`
          : `Updated shipping ${s.title} (${formatMoney(s.toPriceMinor ?? "0", order.currency)})`
    ));
    const summary = [...lineSummary, ...shippingSummary].join(", ");
    const balance = e.balanceMinor === null ? "" : Number(e.balanceMinor) > 0 ? ` · ${formatMoney(e.balanceMinor, order.currency)} to collect` : Number(e.balanceMinor) < 0 ? ` · ${formatMoney(String(-Number(e.balanceMinor)), order.currency)} to refund` : "";
    timeline.push({ at: e.created, label: `Order edited by ${e.by}`, detail: `${summary}${balance}${e.note ? ` — ${e.note}` : ""}` });
    if (e.paidAt) timeline.push({ at: e.paidAt, label: "Payment collected for the edit", detail: `${formatMoney(e.paidMinor, order.currency)}${e.paidBy && e.paidBy !== "stripe" ? ` · marked as paid by ${e.paidBy}` : " · paid with the payment link"}` });
  }
  timeline.push(...returnTimelineEvents(orderReturns));
  const shippedFulfillments = fulfillments.filter(isShipped);
  timeline.push(...fulfillmentTimeline(order.number, lines, shippedFulfillments, places));
  timeline.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());

  const held = Boolean(order.hold && !order.hold.resolution);
  // The order's attributes (Shopify's note_attributes): the storefront's own, shown to staff only.
  const additionalDetails = splitProperties(order.attributes);
  const hasAdditionalDetails = additionalDetails.visible.length + additionalDetails.internal.length > 0;
  const conversion = extractConversionSummary(metafields, order.attributes);
  const toShip = remainingLines(lines);
  // An order the engine calls fulfilled has nothing left to ship even when it holds no shipment rows (an imported order).
  const unfulfilled = order.fulfillmentStatus !== "fulfilled" && toShip.length > 0;
  // A cancelled order ships nothing more: its fulfillment reads Cancelled (as its fulfillment order card does) and offers no Mark as fulfilled.
  const cancelled = order.status === "cancelled";
  const shipments = fulfillmentCards(order.number, lines, shippedFulfillments, places);
  // The card of what is still to ship shows those units; before anything ships, or when nothing needs shipping, it shows every line.
  const left = new Map(toShip.map((l) => [l.id, l.remaining]));
  const shownLines = unfulfilled ? lines.filter((l) => left.has(l.id)).map((line) => ({ line, quantity: left.get(line.id)! })) : lines.map((line) => ({ line, quantity: line.quantity }));
  // Imported Shopify orders are read-only. Hide write actions because the engine rejects them with 409.
  const imported = order.source === "shopify";
  // Where the next shipment leaves from: the order's open fulfilment order (the engine gives the default location before anything ships), else the default.
  const shipFrom = shippingLocations(allLocations);
  const openFrom = fulfillmentOrders.find((fo) => fo.locationId && fo.status !== "closed" && fo.status !== "cancelled")?.locationId;
  const locationId = openFrom && shipFrom.some((l) => l.id === openFrom) ? openFrom : shipFrom[0]?.id ?? null;
  const location = locationId ? places.get(locationId) ?? null : null;
  // A paid order that is not cancelled can have items returned or exchanged.
  const returnable = (order.financialStatus === "paid" || order.financialStatus === "partially_refunded") && order.status !== "cancelled";
  const shippingMethod =
    typeof order.shippingMethod === "string" ? order.shippingMethod : (order.shippingMethod?.title ?? order.shippingMethod?.name ?? null);

  const PAYMENT_TITLE: Record<string, string> = {
    paid: "Paid",
    pending: "Payment pending",
    authorized: "Payment authorized",
    partially_paid: "Partially paid",
    partially_refunded: "Partially refunded",
    refunded: "Refunded",
    voided: "Payment voided",
  };
  const paymentTitle = PAYMENT_TITLE[order.financialStatus] ?? "Payment";
  const money = (minor: string | number) => formatMoney(minor, order.currency);
  const netMinor = Number(order.totals.capturedMinor) - Number(order.totals.refundedMinor);
  const itemCount = lines.reduce((n, l) => n + l.quantity, 0);
  // Placed totals and current totals come from different parts of the order. Neither is the balance due.
  const changed = edits.length > 0 || order.totals.refundedMinor !== "0" ||
    (order.currentTotalMinor != null && order.currentTotalMinor !== order.totals.totalMinor) ||
    (order.currentShippingMinor != null && order.currentShippingMinor !== order.totals.shippingMinor) ||
    (order.currentTaxMinor != null && order.currentTaxMinor !== order.totals.taxMinor);
  const tags = order.tags ?? [];
  const customerName = customer ? ([customer.firstName, customer.lastName].filter(Boolean).join(" ") || customer.email) : null;
  const hasDiscount = Number(order.totals.discountMinor) > 0 || discounts.length > 0;
  const row = "flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 wrap-anywhere [&>dd:last-child]:ml-auto [&>dd:last-child]:tabular-nums";
  const rowNote = "text-muted max-sm:order-last max-sm:basis-full sm:mr-auto sm:pl-8";

  const days: { heading: string; entries: TimelineEntry[] }[] = [];
  for (const entry of timeline) {
    const heading = dayHeading(entry.at, new Date(), timeZone);
    const last = days.at(-1);
    if (last && last.heading === heading) last.entries.push(entry);
    else days.push({ heading, entries: [entry] });
  }

  const addr = (a: MailingAddress | null) => {
    const lines = addressLines(a);
    return lines.length ? (
      <address className="text-[13px] not-italic text-fg">
        {lines.map((line, i) => <span key={i} className="block">{line}</span>)}
      </address>
    ) : (
      <p className="text-xs text-muted">No address provided</p>
    );
  };

  // Staff may change where the order ships while it can still ship something. The engine refuses a cancelled or fully shipped order, every write to an
  // imported one, an order with no address (pickup, local delivery, none given), and the first order of a subscription that can still renew (each
  // renewal ships to this order's address): the form is not offered for those.
  const deliveryKind = typeof order.shippingMethod === "object" && order.shippingMethod ? order.shippingMethod.kind : undefined;
  const startsRunningSubscription = contracts.some((c) => c.originOrderId === order.id && c.status !== "cancelled" && c.status !== "expired");
  const addressEditable = !imported && order.status !== "cancelled" && order.fulfillmentStatus !== "fulfilled" && Boolean(order.shippingAddress)
    && deliveryKind !== "pickup" && deliveryKind !== "local_delivery" && !startsRunningSubscription;
  const shippingAddress = (
    <OrderShippingAddress
      orderId={order.id}
      address={order.shippingAddress}
      initialVersion={order.version}
      editable={addressEditable}
      fallbackCountry={order.billingAddress?.countryCode ?? "US"}
    />
  );
  const sideCard = "rounded-[var(--radius-lg)] border border-line bg-surface p-3";
  const sideTitle = "mb-1.5 text-[13px] font-semibold text-fg";

  return (
    <Page
      title={`#${order.number}`}
      breadcrumb={[{ label: "Orders", href: "/orders" }]}
      badges={
        <span className="flex flex-wrap items-center gap-1.5">
          <PaymentBadge status={order.financialStatus} />
          <FulfillmentBadge status={cancelled ? "cancelled" : order.fulfillmentStatus} />
          {order.status === "closed" && <PlainBadge label="Archived" />}
          {held && <PlainBadge label="On hold" tone="warning" />}
          {subLink.hasSubscription && <PlainBadge label="Subscription" tone="info" />}
          {risk && risk.riskLevel !== "LOW" && <PlainBadge label={`${risk.riskLevel === "HIGH" ? "High" : "Medium"} risk`} tone={risk.riskLevel === "HIGH" ? "critical" : "warning"} />}
        </span>
      }
      subtitle={`${longDateTime(order.placedAt, timeZone)}${order.channel ? ` from ${order.channel}` : ""}`}
      secondary={[
        <a key="invoice" className={BUTTON_QUIET} href={`/api/packing-slips?document=invoice&orders=${order.number}`} target="_blank" rel="noreferrer">Print invoice</a>,
        ...(imported ? [] : [
          <a key="packing" className={BUTTON_QUIET} href={`/api/packing-slips?orders=${order.number}`} target="_blank" rel="noreferrer">Print packing slip</a>,
          // The refund page collects items, shipping, a reason and the amount per payment.
          { label: "Refund", action: "cm.payment.refund", href: `/orders/${order.id}/refund`, disabled: refundableMinor <= 0 },
          // Staged order edits (orderEditBegin ... orderEditCommit) on their own page.
          ...(order.status !== "cancelled" ? [{ label: hasOpenEditDraft ? "Resume edit" : "Edit", action: "cm.order_edit.begin", href: `/orders/${order.id}/edit`, disabled: fence.edits !== null }] : []),
        ]),
      ]}
      more={imported || order.status === "cancelled" ? [] : [
        ...(returnable && fence.unitRefunds === null ? [{ label: "Return items", action: "cm.return.request", href: `/orders/${order.id}/return` }] : []),
        { label: order.status === "closed" ? "Unarchive order" : "Archive order", action: order.status === "closed" ? "cm.order.open" : "cm.order.close", href: "#archive" },
        { label: "Cancel order", action: "cm.order.cancel", href: "#cancel", tone: "danger" },
      ]}
    >
      <DetailLayout
        main={
          <>
            {imported && (
              <section aria-label="Shopify history" className="rounded-[var(--radius-lg)] border border-line bg-surface p-3">
                <h2 className="text-[13px] font-semibold text-fg">Shopify history</h2>
                <p className="mt-1 text-xs text-muted">This imported order is read-only.</p>
              </section>
            )}
            {!imported && !cancelled && fence.edits === "Tax review required." && fence.unitRefunds === fence.edits ? (
              <p role="status" className="banner banner-warn">
                <strong className="font-medium">Tax review needed.</strong> Editing, item refunds and returns are unavailable until the review is complete.
              </p>
            ) : !imported && ((!cancelled && fence.edits) || fence.unitRefunds) && (
              <div role="status" className="banner banner-warn wrap-anywhere">
                {!cancelled && fence.edits && <p>Editing unavailable. {fence.edits}</p>}
                {fence.unitRefunds && <p>Item refunds and returns unavailable. {fence.unitRefunds}</p>}
              </div>
            )}
            {schedulesRes && !schedulesRes.ok && schedulesRes.status !== 401 && schedulesRes.status !== 403 && (
              <p role="alert" className="banner banner-warn">
                Payment schedule unavailable.{!imported && !cancelled && " Check the schedule before collecting a payment."}
              </p>
            )}
            {!imported && refunds.some(refund => refund.status === "pending") ? (
              <p role="status" className="banner banner-warn">
                Refund pending. Check whether it settles before issuing another refund.
              </p>
            ) : !imported && !cancelled && order.financialStatus !== "authorized" && refundableByEditMinor > 0 && edits.length > 0 && (
              <p role="status" className="banner banner-warn">
                <strong className="font-medium">Refund due from edit.</strong> The customer paid more than the updated total.
              </p>
            )}
            {orderDisputes.map((d) => {
              const due = awaitsEvidence(d.status) ? evidenceDueText(d.evidenceDueBy, new Date()) : "";
              return (
                <div key={d.id} role="status" data-testid="order-dispute" className={`banner ${awaitsEvidence(d.status) ? "banner-warn" : "banner-info"}`}>
                  <p className="font-medium text-fg">{disputeTypeLabel(d.type)} of {formatMoneyV2(d.amount)}: {disputeStatus(d.status).label}</p>
                  <p className="mt-0.5 text-xs text-muted">
                    {due ? `${due}. ` : ""}<Link href={disputeHref(d.id)} prefetch={false} className="font-medium underline">View {disputeTypeLabel(d.type).toLowerCase()}</Link>
                  </p>
                </div>
              );
            })}
            {order.attentionReason ? <div role="status" className="banner banner-warn">{order.attentionReason}</div> : null}
            {hasOpenEditDraft && !imported && order.status !== "cancelled" && (
              <div role="status" data-testid="open-edit-draft-banner" className="banner banner-warn flex flex-wrap items-center justify-between gap-2">
                <p className="font-medium text-fg">An unfinished edit draft is open for this order.</p>
                <Link href={`/orders/${order.id}/edit`} prefetch={false} className="text-xs font-medium text-fg underline underline-offset-4">
                  Resume edit
                </Link>
              </div>
            )}
            {held && !imported && <HoldPanel orderId={order.id} orderNumber={order.number} staffName={session.principal.name} />}

            <nav aria-label="Order details" className="flex flex-wrap gap-x-4 border-y border-line text-sm font-medium sm:hidden">
              <a className="inline-flex min-h-11 items-center underline underline-offset-4" href="#order-payment">Payment details</a>
              <a className="inline-flex min-h-11 items-center underline underline-offset-4" href="#order-history">Timeline</a>
              <a className="inline-flex min-h-11 items-center underline underline-offset-4" href="#order-customer">Customer</a>
            </nav>
            {(unfulfilled || shipments.length === 0) && (
            <section className="rounded-[var(--radius-lg)] border border-line bg-surface">
              <div className="flex items-center justify-between gap-2 px-3 pt-3">
                {cancelled
                  ? <h2 className="flex items-center gap-1.5 text-[13px] font-semibold text-fg"><FulfillmentBadge status="cancelled" /></h2>
                  : <h2 className="text-[13px] font-semibold text-fg">{unfulfilled ? "Unfulfilled" : order.fulfillmentStatus === "fulfilled" ? "Fulfilled" : "Items"}</h2>}
                {!imported && <FulfillActions unfulfilled={unfulfilled && !cancelled} />}
              </div>
              <div className="m-3 rounded-[var(--radius-md)] border border-line">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2 text-xs text-muted wrap-anywhere">
                  <span>{shippingMethod ?? "Shipping"}</span>
                  {location && <span data-testid="unfulfilled-location" className="rounded-[var(--radius-sm)] bg-surface-strong px-1.5 py-0.5 text-fg">{location}</span>}
                </div>
                <ul className="divide-y divide-line">
                  {shownLines.map(({ line, quantity }) => (
                    <li key={line.id} className="grid grid-cols-[2.25rem_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5 px-3 py-2 text-[13px] sm:flex sm:items-center">
                      <ProductThumb url={line.imageUrl ? mediaPreviewUrl(line.imageUrl) : null} alt={line.productTitle} size={36} showPlaceholderIcon={false} />
                      <div className="min-w-0 flex-1 wrap-anywhere">
                        {line.productId ? (
                          <Link href={`/products/${encodeURIComponent(line.productId)}`} prefetch={false} className="font-medium text-fg hover:underline">{line.productTitle}</Link>
                        ) : (
                          <span className="font-medium text-fg">{line.productTitle}</span>
                        )}
                        <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted">
                          {line.variantTitle && line.variantTitle !== "Default Title" && <span className="rounded-[var(--radius-sm)] bg-surface-strong px-1.5 py-0.5 text-fg">{line.variantTitle}</span>}
                          {line.sku && <span>{line.sku}</span>}
                        </p>
                        <Properties attributes={line.attributes} />
                      </div>
                      <div className="col-span-full flex flex-wrap items-baseline justify-end gap-x-3 gap-y-1 sm:shrink-0">
                        <span className="whitespace-nowrap text-xs text-muted">{money(line.unitPriceMinor)} × <span className="rounded-[var(--radius-sm)] bg-surface-strong px-1.5 py-0.5 text-fg">{quantity}</span></span>
                        <span className="min-w-20 text-right sm:w-20">{money(Number(line.unitPriceMinor) * quantity)}</span>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            </section>
            )}
            {shipments.map((card) => (
              <section key={card.id} aria-label={`Fulfilled ${card.name}`} className="rounded-[var(--radius-lg)] border border-line bg-surface" data-testid="fulfillment-card">
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 pt-3">
                  <h2 className="text-[13px] font-semibold text-fg">{card.cancelled ? `Cancelled ${card.name}` : `Fulfilled ${card.name}`}</h2>
                  <span className="text-xs text-muted">{longDateTime(card.created, timeZone)}</span>
                </div>
                <div className="m-3 rounded-[var(--radius-md)] border border-line">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2 text-xs text-muted">
                    <span data-testid="fulfillment-tracking" className="wrap-anywhere">
                      {card.tracking ? (
                        <>
                          {card.tracking.company ?? "Tracking"}{card.tracking.number ? ": " : ""}
                          {card.tracking.number && (card.tracking.url
                            ? <a href={card.tracking.url} target="_blank" rel="noreferrer" className="font-mono text-fg underline underline-offset-4">{card.tracking.number}</a>
                            : <span className="font-mono text-fg">{card.tracking.number}</span>)}
                        </>
                      ) : "No tracking number"}
                    </span>
                    {card.location && <span className="rounded-[var(--radius-sm)] bg-surface-strong px-1.5 py-0.5 text-fg">{card.location}</span>}
                  </div>
                  {card.emailRequested && <p data-testid="fulfillment-notice" className="border-b border-line px-3 py-2 text-xs text-muted">Shipment email requested</p>}
                  <ul className="divide-y divide-line">
                    {card.items.map((item) => (
                      <li key={item.lineId} className="flex items-center justify-between gap-3 px-3 py-2 text-[13px]">
                        <div className="min-w-0 wrap-anywhere">
                          <span className="font-medium text-fg">{item.title}</span>
                          {item.variantTitle && item.variantTitle !== "Default Title" && <span className="ml-1.5 rounded-[var(--radius-sm)] bg-surface-strong px-1.5 py-0.5 text-xs text-fg">{item.variantTitle}</span>}
                          <Properties attributes={lines.find((l) => l.id === item.lineId)?.attributes} />
                        </div>
                        <span className="whitespace-nowrap text-xs text-muted">× <span className="rounded-[var(--radius-sm)] bg-surface-strong px-1.5 py-0.5 text-fg">{item.quantity}</span></span>
                      </li>
                    ))}
                  </ul>
                </div>
              </section>
            ))}
            {unfulfilled && !cancelled && !imported && <FulfillPanel orderId={order.id} orderNumber={order.number} lines={toShip} email={order.email || null} />}
            {!imported && (
              <Suspense fallback={<CardSkeleton label="Loading fulfillments" />}>
                <FulfillmentSection
                  session={session}
                  orderId={order.id}
                  orderNumber={order.number}
                  initialFulfillmentOrders={orderRes.data.fulfillmentOrders as FulfillmentOrderView[] | undefined}
                  initialFulfillments={orderRes.data.fulfillments as unknown as FulfillmentView[] | undefined}
                  initialLocations={locationsRes.ok ? (allLocations as LocationOption[]) : undefined}
                />
              </Suspense>
            )}
            {!imported && (
              <Suspense fallback={<CardSkeleton label="Loading shipping labels" height="h-24" />}>
                <ShippingLabelsSection session={session} orderId={order.id} currency={order.currency} timeZone={timeZone}
                  fulfillments={labelFulfillments(shipments)} canBuy={!cancelled} />
              </Suspense>
            )}

            {orderReturns.length > 0 && (
              <section aria-label="Returns and exchanges" className="rounded-[var(--radius-lg)] border border-line bg-surface p-3">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-[13px] font-semibold text-fg">Returns &amp; exchanges</h2>
                  {!imported && returnable && fence.unitRefunds === null && <Link href={`/orders/${order.id}/return`} prefetch={false} className="text-xs font-medium text-fg hover:underline">Return items</Link>}
                </div>
                <ul className="mt-2 divide-y divide-line text-[13px]">
                  {orderReturns.map((ret) => {
                    const meta = returnStatusMeta(ret.status);
                    return (
                      <li key={ret.id} className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0">
                        <div className="min-w-0">
                          <Link href={`/returns/${ret.id}`} prefetch={false} className="font-medium text-fg hover:underline">{ret.name}</Link>
                          <p className="text-xs text-muted">
                            {ret.totalQuantity} {ret.totalQuantity === 1 ? "item" : "items"}
                            {ret.isExchange ? `, exchange for ${exchangeSummary(ret)}` : ""}
                            {` · ${formatNetBalance(ret)}`}
                          </p>
                        </div>
                        <span className="flex items-center gap-1.5">
                          {ret.isExchange && <PlainBadge label="Exchange" tone="info" />}
                          <PlainBadge label={meta.label} tone={meta.tone} />
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}

            <PostPurchaseOffersCard
              offers={postPurchaseOffers}
              currency={order.currency}
              lines={lines}
              timeZone={timeZone}
            />

            <section id="order-payment" tabIndex={-1} className="scroll-mt-36 rounded-[var(--radius-lg)] border border-line bg-surface">
              <h2 className="px-3 pt-3 text-[13px] font-semibold text-fg">{paymentTitle}</h2>
              <div className="m-3 rounded-[var(--radius-md)] border border-line text-[13px]">
                <dl className="space-y-1.5 px-3 py-2.5">
                  <div className={row}><dt>{changed ? "Original subtotal" : "Subtotal"}</dt>{!changed && <dd className={rowNote}>{itemCount} {itemCount === 1 ? "item" : "items"}</dd>}<dd>{money(order.totals.subtotalMinor)}</dd></div>
                  {hasDiscount && (
                    <div className={row}><dt>Discounts</dt><dd className={rowNote}>{discounts.map((d) => d.code ?? "Automatic discount").join(", ")}</dd><dd>-{money(order.totals.discountMinor)}</dd></div>
                  )}
                  <div className={row}><dt>{changed ? "Original shipping" : "Shipping"}</dt><dd className={rowNote}>{hasShipmentBreakdown(shippingLines) ? "" : (shippingMethod ?? "")}</dd><dd>{money(order.totals.shippingMinor)}</dd></div>
                  {hasShipmentBreakdown(shippingLines) && <ShippingBreakdown lines={shippingLines} currency={order.currency} />}
                  <div className={row}><dt>{changed ? "Original taxes" : "Taxes"}</dt><dd>{money(order.totals.taxMinor)}</dd></div>
                  {order.totals.tipMinor && BigInt(order.totals.tipMinor) > 0n && (
                    <div className={row}><dt>Tip</dt><dd>{money(order.totals.tipMinor)}</dd></div>
                  )}
                  <div className={`${row} font-semibold`}><dt>{changed ? "Original total" : "Total"}</dt><dd>{money(order.totals.totalMinor)}</dd></div>
                </dl>
                {changed && (
                  <dl className="space-y-1.5 border-t border-line px-3 py-2.5">
                    {order.currentShippingMinor != null && order.currentShippingMinor !== order.totals.shippingMinor && (
                      <div className={row}><dt>Shipping after edits</dt><dd>{money(order.currentShippingMinor)}</dd></div>
                    )}
                    {order.currentTaxMinor != null && order.currentTaxMinor !== order.totals.taxMinor && (
                      <div className={row}><dt>Taxes after edits</dt><dd>{money(order.currentTaxMinor)}</dd></div>
                    )}
                    <div className={`${row} font-semibold`}>
                      <dt>Current order total</dt>
                      <dd>{order.currentTotalMinor != null ? money(order.currentTotalMinor) : "Unavailable"}</dd>
                    </div>
                  </dl>
                )}
                <dl className="space-y-1.5 border-t border-line px-3 py-2.5">
                  {order.storeCreditMinor && BigInt(order.storeCreditMinor) > 0n && (
                    <div className={row}><dt>Store credit</dt><dd>{money(order.storeCreditMinor)}</dd></div>
                  )}
                  <div className={row}><dt>Paid</dt><dd>{money(order.totals.capturedMinor)}</dd></div>
                  {Number(order.totals.refundedMinor) > 0 && (
                    <>
                      <div className={row}><dt>Refunded</dt><dd>-{money(order.totals.refundedMinor)}</dd></div>
                      <div className={`${row} font-semibold`}><dt>Net payment</dt><dd>{money(netMinor)}</dd></div>
                    </>
                  )}
                  {pendingRefundMinor > 0 && (
                    <div className={row} data-testid="refund-pending"><dt>Refund pending</dt><dd className={rowNote}>Not settled yet, and not counted as refunded</dd><dd>-{money(pendingRefundMinor)}</dd></div>
                  )}
                </dl>
              </div>
              {order.financialStatus === "authorized" && (
                <AuthorizationPanel orderId={order.id} amount={order.authorizedMinor ? money(order.authorizedMinor) : null}
                  expiresAt={order.authorizationExpiresAt ?? null} readOnly={imported || cancelled || !order.captureMethod || order.captureMethod === "automatic"}
                  onFulfill={order.captureMethod === "manual_on_fulfill"} held={Boolean(order.hold && !order.hold.resolution)} />
              )}
            </section>
            {showSchedules && paymentSchedules && (
              <PaymentSchedules
                orderId={order.id}
                currency={paymentSchedules.currency || order.currency}
                remainingBalanceMinor={paymentSchedules.remainingBalanceMinor}
                schedules={paymentSchedules.schedules}
                timeZone={timeZone}
                readOnly={imported || cancelled}
              />
            )}
            {!imported && (
              <>
                {order.financialStatus !== "authorized" && <EditBalance orderId={order.id} currency={order.currency} owedMinor={owedMinor} refundableMinor={refundableByEditMinor} edit={edits.at(-1) ?? null} manualPending={manualPending} />}
                {order.status !== "cancelled" && (
                  <>
                    <CancelPanel orderId={order.id} orderNumber={order.number} hasSubscription={subLink.hasSubscription} staffName={session.principal.name} />
                    <ArchiveOrderPanel orderId={order.id} orderNumber={order.number} closed={order.status === "closed"} />
                  </>
                )}
              </>
            )}

            <section id="order-history" tabIndex={-1} className="scroll-mt-36" aria-label="Timeline">
              <h2 className="mb-2 text-[13px] font-semibold text-fg">Timeline</h2>
              {!imported && <CommentBox orderId={order.id} orderNumber={order.number} />}
              <div className="mt-3 border-l border-line pl-4">
                {days.map((day) => (
                  <div key={day.heading} className="mb-3">
                    <p className="mb-1.5 text-xs font-medium text-muted">{day.heading}</p>
                    <ol className="space-y-2.5">
                      {day.entries.map((entry, idx) => (
                        <li key={`${entry.at}-${idx}`} className="relative flex items-start justify-between gap-3 text-[13px]">
                          <span className="absolute -left-[21px] top-1.5 size-2 rounded-full bg-fg" aria-hidden="true" />
                          {entry.comment ? (
                            <div className="min-w-0 wrap-anywhere">
                              <p className="text-fg">{entry.label}</p>
                              <p className="whitespace-pre-wrap text-fg" data-testid="timeline-comment">{entry.detail}</p>
                            </div>
                          ) : (
                            <details open className="min-w-0 wrap-anywhere">
                              <summary className="cursor-pointer text-fg">{entry.label}</summary>
                              <p className="text-xs text-muted">{entry.detail}</p>
                            </details>
                          )}
                          <span className="shrink-0 text-xs text-muted">{clockTime(entry.at, timeZone)}</span>
                        </li>
                      ))}
                    </ol>
                  </div>
                ))}
              </div>
            </section>
          </>
        }
        aside={
          <RecordVersionProvider initialVersion={order.version}>
            {imported ? (
              <div className={sideCard}>
                <h2 className={sideTitle}>Notes</h2>
                <p className="text-xs text-muted">{order.note || "No notes from customer"}</p>
              </div>
            ) : (
              <OrderNotesCard orderId={order.id} initialNote={order.note} initialVersion={order.version} />
            )}
            {hasAdditionalDetails && (
              <div className={sideCard} data-testid="order-additional-details">
                <h2 className={sideTitle}>Additional details</h2>
                <Properties attributes={order.attributes} />
              </div>
            )}
            {!metafieldsRes.ok && metafieldsRes.status >= 500 && (
              <p role="status" className="text-xs text-muted">Could not load order metafields.</p>
            )}
            {metafields.length > 0 && (
              <div className={sideCard} data-testid="order-metafields">
                <h2 className={sideTitle}>Metafields</h2>
                <dl className="space-y-2 text-[13px]">
                  {metafields.map((field) => (
                    <div key={field.id} className="min-w-0 wrap-anywhere">
                      <dt className="font-mono text-xs text-muted">{field.namespace}.{field.key}</dt>
                      <dd dir="auto" className="whitespace-pre-wrap">{field.value}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            )}
            <div id="order-customer" tabIndex={-1} className={`${sideCard} scroll-mt-36 wrap-anywhere`}>
              <h2 className={sideTitle}>Customer</h2>
              {customer ? (
                <div className="space-y-2 text-[13px]">
                  <div>
                    <Link href={`/customers/${encodeURIComponent(customer.id)}`} prefetch={false} className="font-medium text-fg hover:underline">{customerName}</Link>
                  </div>
                  <div>
                    <p className="text-xs font-semibold text-fg">Contact information</p>
                    <p className="text-xs text-muted">{customer.email}</p>
                    {(customer.phone ?? order.phone) && <p className="text-xs text-muted">{customer.phone ?? order.phone}</p>}
                  </div>
                  {shippingAddress}
                  <div><p className="text-xs font-semibold text-fg">Billing address</p>{addr(order.billingAddress)}</div>
                </div>
              ) : (
                <div className="space-y-2 text-[13px]">
                  <p className="text-xs text-muted">{order.email} (guest checkout)</p>
                  {shippingAddress}
                  <div><p className="text-xs font-semibold text-fg">Billing address</p>{addr(order.billingAddress)}</div>
                </div>
              )}
            </div>
            <div className={sideCard} data-testid="order-conversion-summary">
              <h2 className={sideTitle}>Conversion summary</h2>
              {conversion.length > 0 ? (
                <dl className="space-y-2 text-[13px]">
                  {conversion.map((item) => (
                    <div key={item.id} className="min-w-0 wrap-anywhere">
                      <dt className="text-xs text-muted">{item.label}</dt>
                      <dd dir="auto" className="text-fg">{item.value}</dd>
                    </div>
                  ))}
                </dl>
              ) : (
                <p className="text-xs text-muted">There aren&apos;t any conversion details available for this order</p>
              )}
            </div>
            {!imported && (
              <div className={sideCard}>
                <h2 className={sideTitle}>Order risk</h2>
                <RiskCard orderId={order.id} risk={risk} />
              </div>
            )}
            {imported ? (
              <div className={sideCard}>
                <h2 className={sideTitle}>Tags</h2>
                <p className="text-xs text-muted">{tags.length ? tags.join(", ") : "No tags"}</p>
              </div>
            ) : (
              <OrderTagsCard orderId={order.id} initialTags={tags} initialVersion={order.version} />
            )}
            {subLink.hasSubscription && (
              <div className={sideCard}>
                <h2 className={sideTitle}>Subscription</h2>
                <ul className="space-y-1 text-xs">
                  {subLink.contractIds.map((cid) => (
                    <li key={cid}><Link href={`/subscriptions/${cid}`} prefetch={false} className="text-fg underline underline-offset-4">View subscription</Link></li>
                  ))}
                </ul>
              </div>
            )}
          </RecordVersionProvider>
        }
      />
    </Page>
  );
}
