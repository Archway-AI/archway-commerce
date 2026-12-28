import { refundBalance } from "../../../../lib/refund-balance.ts";
import { TriangleAlert } from "lucide-react";
import { Disclosure } from "@archwayai/ui/ui";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DetailLayout } from "../../../../components/detail.tsx";
import { ProductThumb } from "../../../../components/inv-ui/product-thumb.tsx";
import { RecordVersionProvider } from "../../../../components/record-version.tsx";
import { HistoryEvent, OrderDetails, OrderSectionLinks, PrintOrder } from "./order-panels.tsx";
import { Page } from "../../../../components/page.tsx";
import { FulfillmentBadge, PaymentBadge, PlainBadge } from "../../../../components/badges.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { FinanceDisputeListResponse, MailingAddress, OrderDetailResponse, OrderListResponse, PaymentSchedulesResponse, SubscriptionContractView } from "../../../../lib/engine-types.ts";
import { awaitsEvidence, canViewFinance, disputeHref, disputeStatus, disputeTypeLabel, evidenceDueText, formatMoneyV2 } from "../../../../lib/finance.ts";
import { financeRead } from "../../../../lib/finance-reads.ts";
import { extractConversionSummary } from "../../../../lib/conversion-summary.ts";
import { clockTime, dayHeading, longDateTime } from "../../../../lib/relative.ts";
import { addressLines, formatMoney, linkedSubscriptionsForOrder, neighbours } from "../../../../lib/format.ts";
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
import { ArchiveOrderPanel, CancelPanel, ReturnPanel, CommentBox, FulfillActions, FulfillPanel, HoldPanel, OrderNotesCard, OrderShippingAddress, OrderTagsCard } from "./order-panels.tsx";

export const metadata: Metadata = { title: "Order detail" };
export const dynamic = "force-dynamic";

export default async function OrderDetailPage({
  params, searchParams,
}: {
  searchParams?: Promise<{ packingSlips?: string }>;
  params: Promise<{ id: string }>;
}) {
  const session = await requireServerSession();
  const { id } = await params;
  const printFailed = (await searchParams)?.packingSlips === "failed";

  const [orderRes, listRes, commentsRes, locationsRes, timeZone, disputesRead, editSessionsRes] = await Promise.all([
    engineOrgFetch<OrderDetailResponse>(session, `/orders/${encodeURIComponent(id)}`),
    engineOrgFetch<OrderListResponse>(session, "/orders?limit=50"),
    engineOrgFetch<{ comments: { id: string; author: { name: string }; message: string; createdAt: string }[] }>(session, `/orders/${encodeURIComponent(id)}/comments?first=100`),
    engineOrgFetch<{ locations: (LocationLike & { fulfillsOnlineOrders?: boolean })[] }>(session, "/locations"),
    getShopTimezone(session),
    // Show order chargebacks only to staff with finance access.
    canViewFinance(session.principal) ? financeRead<FinanceDisputeListResponse>(session, "disputes", { limit: "100" }) : Promise.resolve(null),
    engineOrgFetch<{ calculatedOrders?: { id: string }[] }>(session, `/orders/${encodeURIComponent(id)}/edit-sessions`),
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
  const [contractsRes, metafieldsRes, schedulesRes] = await Promise.all([
    engineOrgFetch<{ contracts: SubscriptionContractView[] }>(session, `/subscription-contracts?originOrderId=${encodeURIComponent(order.id)}&limit=50`),
    engineOrgFetch<{ metafields: OrderMetafieldView[] }>(session, `/metafields?ownerType=ORDER&ownerId=${encodeURIComponent(order.id)}`),
    // Only an order placed with a deposit has instalments: one part-paid, or one still waiting for its first charge.
    order.financialStatus === "partially_paid" || order.financialStatus === "pending"
      ? engineOrgFetch<PaymentSchedulesResponse>(session, `/orders/${encodeURIComponent(order.id)}/payment-schedules`)
      : Promise.resolve(null),
  ]);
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
  const { pendingRefundMinor, refundableMinor } = refundBalance(orderRes.data);

  // Build chronological timeline from order events, payments, holds, and refunds.
  const timeline: TimelineEntry[] = [
    {
      at: order.placedAt,
      label: customer ? `${customer.firstName || customer.email} placed the order` : `Order #${order.number} placed`,
      detail: `By ${order.email || "Not known"} for ${formatMoney(order.totals.totalMinor, order.currency)}`,
    },
  ];
  for (const tx of paymentTransactions) {
    const captured = tx.kind === "capture" && tx.status === "succeeded";
    const providerLabel = tx.provider === "store_credit" ? " · Store credit" : tx.provider === "gift_card" ? " · Gift card" : "";
    timeline.push({
      at: tx.created,
      label: captured ? `Payment of ${formatMoney(tx.amountMinor, tx.currency)} taken${providerLabel}` : `Payment ${tx.kind} ${tx.status}`,
      detail: captured ? "" : `${formatMoney(tx.amountMinor, tx.currency)}${providerLabel}`,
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

  // The list is newest first, so the previous record is the newer order and the next is the older one.
  const near = neighbours(listRes.ok ? listRes.data.orders : [], (o) => o.id === order.id);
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

  const labels = (!imported && (
              <ShippingLabelsSection orderNumber={order.number} session={session} orderId={order.id} currency={order.currency} timeZone={timeZone}
                fulfillments={labelFulfillments(shipments)} canBuy={!cancelled} />
            ));
  const PAYMENT_TITLE: Record<string, string> = {
    paid: "Paid",
    pending: "Payment pending",
    authorized: "Payment authorized",
    partially_paid: "Partially paid",
    partially_refunded: "Partially refunded",
    refunded: "Refunded",
    voided: "Payment voided",
  };
  const taxReview = /tax review/i.test(fence.unitRefunds ?? "");
  const paymentTitle = PAYMENT_TITLE[order.financialStatus] ?? "Payment";
  const money = (minor: string | number) => formatMoney(minor, order.currency);
  const netMinor = Number(order.totals.capturedMinor) - Number(order.totals.refundedMinor);
  const itemCount = lines.reduce((n, l) => n + l.quantity, 0);
  const tags = order.tags ?? [];
  const customerName = customer ? ([customer.firstName, customer.lastName].filter(Boolean).join(" ") || customer.email) : null;
  const orderCount = listRes.ok && customer ? listRes.data.orders.filter((o) => o.email === customer.email).length : 0;
  const hasDiscount = Number(order.totals.discountMinor) > 0 || discounts.length > 0;
  const row = "flex items-baseline justify-between gap-3";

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
      orderLabel={`Order ${order.number} · ${customerName ?? order.email}`}
      fallbackCountry={order.billingAddress?.countryCode ?? "US"}
    />
  );
  const sideCard = "rounded-[var(--radius-lg)] border border-line bg-[var(--ds-card)] p-4";
  const readyToPack = !imported && !cancelled && !held && order.status === "open" && order.financialStatus === "paid" && order.fulfillmentStatus === "unfulfilled" && unfulfilled;
  const sideTitle = "mb-1.5 text-sm font-semibold text-fg";

  return (
    <Page
      title={String(order.number)}
      breadcrumb={[{ label: "Orders", href: "/orders" }]}
      badges={
        <span className="flex flex-wrap items-center gap-1.5">
          {readyToPack && <span className="flex items-center gap-1 text-xs sm:hidden"><span className="size-1.5 rounded-full bg-warning" />Pack</span>}
          {!readyToPack && <>
            <PaymentBadge status={order.financialStatus} />
            <FulfillmentBadge status={cancelled ? "cancelled" : order.fulfillmentStatus} />
          </>}
          {order.status === "closed" && <PlainBadge label="Archived" />}
          {held && <PlainBadge label="On hold" tone="warning" />}
          {subLink.hasSubscription && <PlainBadge label="Subscription" tone="info" />}
          {risk && risk.riskLevel !== "LOW" && <PlainBadge label={`${risk.riskLevel === "HIGH" ? "High" : "Medium"} risk`} tone={risk.riskLevel === "HIGH" ? "critical" : "warning"} />}
        </span>
      }
      compactActions
      phoneActions={<OrderSectionLinks />}
      secondary={[
        ...(imported ? [] : [
          // The refund page collects items, shipping, a reason and the amount per payment.
          { label: "Refund", variant: "outline" as const, action: "cm.payment.refund", href: `/orders/${order.id}/refund`, disabled: refundableMinor <= 0 || (taxReview && !cancelled) },
        ]),
        <PrintOrder failed={printFailed} key="print" number={order.number} imported={imported} />,
      ]}
      more={imported || order.status === "cancelled" ? [] : [
        ...(taxReview && refundableMinor > 0 ? [{ label: "Refund by amount", action: "cm.payment.refund", href: `/orders/${order.id}/refund` }] : []),
        ...(!hasOpenEditDraft ? [{ label: "Edit", action: "cm.order_edit.begin", href: `/orders/${order.id}/edit`, disabled: fence.edits !== null }] : []),
        ...(returnable && fence.unitRefunds === null ? [{ label: "Return items", action: "cm.return.request", href: `/orders/${order.id}/return` }] : []),
        { label: "Billing address", action: "orders.view", href: "#billing-address" },
        { label: "Order notes", action: "cm.order.update", href: "#order-notes" },
        { label: "Tags", action: "cm.order.update", href: "#order-tags" },
        { label: order.status === "closed" ? "Unarchive order" : "Archive order", action: order.status === "closed" ? "cm.order.open" : "cm.order.close", href: "#archive" },
        { label: "Cancel order", action: "cm.order.cancel", href: "#cancel", tone: "danger" },
      ]}
      prevHref={near.prev ? `/orders/${near.prev.number}` : undefined}
      nextHref={near.next ? `/orders/${near.next.number}` : undefined}
    >
      <div id="warehouse-notices" className="mb-3 empty:hidden" />
            {!imported && taxReview && fence.edits === "Tax review required." && fence.unitRefunds === fence.edits ? (
              <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface-subtle p-3 text-sm">
                <TriangleAlert size={15} aria-hidden /><strong>Tax review needed</strong>
                Editing, item refunds and returns are unavailable until the tax review is complete.
              </div>
            ) : !imported && ((!cancelled && fence.edits) || fence.unitRefunds) && (
              <div role="status" className="banner banner-warn">
                {fence.edits && !cancelled && <p>Editing unavailable. {fence.edits}</p>}
                {fence.unitRefunds && <p>Item refunds and returns unavailable. {fence.unitRefunds}</p>}
              </div>
            )}
            {printFailed && <div role="alert" className="mb-3 flex items-center justify-between rounded-lg border border-line bg-surface-subtle p-3 text-sm">
              <TriangleAlert size={15} aria-hidden /><strong className="mr-auto ml-2 font-medium">Packing slips could not load</strong>
              <a className="rounded border border-line bg-surface px-3 py-1.5 text-[13px] font-medium" href={`/api/packing-slips?orders=${order.number}&fromOrder=1`}>Try again</a>
            </div>}
            {schedulesRes && !schedulesRes.ok && <p role="alert" className="banner banner-warn">Payment schedule unavailable. Reload before collecting a payment.</p>}
            {imported && (
              <section aria-label="Shopify history" className="rounded-[var(--radius-lg)] border border-line bg-surface p-3">
                <h2 className="text-sm font-semibold text-fg">Shopify history</h2>
                <p className="mt-1 text-xs text-muted">This imported order is read-only.</p>
              </section>
            )}
            {!imported && refundableByEditMinor > 0 && (
              <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface-subtle p-3 text-sm">
                <TriangleAlert size={15} aria-hidden />
                <strong>Refund due from edit</strong>
                <span className="text-[13px] text-muted">The customer paid {money(refundableByEditMinor)} more than the updated total.</span>
                {pendingRefundMinor > 0 && " Check the pending refund before sending more."}
              </div>
            )}
      <DetailLayout
        main={
          <>
            {(orderDisputes.length > 0 || order.attentionReason || (hasOpenEditDraft && !imported && order.status !== "cancelled")) && (
              <section aria-label="Needs attention" className="divide-y divide-line rounded-lg border border-line bg-surface-subtle px-3">
                {orderDisputes.map((d) => {
                  const due = awaitsEvidence(d.status) ? evidenceDueText(d.evidenceDueBy, new Date()) : "";
                  return (
                    <div key={d.id} role="status" data-testid="order-dispute" className="flex flex-wrap items-baseline justify-between gap-2 py-2 text-[13px]">
                      <p className="flex items-center gap-2 font-semibold text-fg"><TriangleAlert size={15} aria-hidden />{disputeTypeLabel(d.type)} of {formatMoneyV2(d.amount)}: {disputeStatus(d.status).label}</p>
                      <p className="mt-0.5 text-xs text-muted">
                        {due ? `${due}. ` : ""}<Link href={disputeHref(d.id)} prefetch={false} className="inline-block rounded border border-line bg-surface px-3 py-1.5 font-medium">View {disputeTypeLabel(d.type).toLowerCase()}</Link>
                      </p>
                    </div>
                  );
                })}
                {order.attentionReason ? <div role="status" className="banner banner-warn">{order.attentionReason}</div> : null}
                {hasOpenEditDraft && !imported && order.status !== "cancelled" && (
                  <div role="status" data-testid="open-edit-draft-banner" className="flex flex-wrap items-center justify-between gap-2 py-2 text-[13px]">
                    <p className="flex items-center gap-2 font-semibold text-fg"><TriangleAlert size={15} aria-hidden />Unfinished order edit</p>
                    <Link href={`/orders/${order.id}/edit`} prefetch={false} className="rounded border border-line bg-surface px-3 py-1.5 text-[13px] font-medium text-fg">
                      Resume edit
                    </Link>
                  </div>
                )}
              </section>
            )}
            {hasOpenEditDraft && !imported && !cancelled && (
              <nav aria-label="Order details" className="grid divide-y divide-line rounded-lg border border-line px-4 text-sm font-medium sm:hidden">
                <a className="py-3" href="#order-payment">Payment details</a>
                <a className="py-3" href="#order-history">History</a>
                <a className="py-3" href="#order-customer">Customer</a>
                <a className="py-3" href="#order-tags">Tags</a>
              </nav>
            )}
            {held && !imported && <HoldPanel captured={money(order.totals.capturedMinor)} reason={order.hold?.reason} orderId={order.id} orderNumber={order.number} staffName={session.principal.name} />}

            {(unfulfilled || shipments.length === 0) && (
            <section className={`rounded-[var(--radius-lg)] border border-line bg-[var(--ds-card)] ${readyToPack ? "max-sm:-mx-4 max-sm:-mt-4 max-sm:rounded-none max-sm:border-0 max-sm:[&_ul]:divide-y max-sm:[&_ul]:divide-line" : ""}`}>
              <div className={`items-center justify-between gap-2 px-4 pt-4 ${readyToPack ? "hidden sm:flex" : "flex"}`}>
                {cancelled
                  ? <h2 className="flex items-center gap-1.5 text-sm font-semibold text-fg"><FulfillmentBadge status="cancelled" /></h2>
                  : <h2 className="text-sm font-semibold text-fg">{unfulfilled ? "To ship" : order.fulfillmentStatus === "fulfilled" ? "Fulfilled" : "Items"}</h2>}
                {location && <span data-testid="unfulfilled-location" className="text-right text-[13px] text-muted wrap-anywhere">From {location}</span>}
              </div>
              <div className="flex flex-col pb-3">
                <ul>
                  {shownLines.map(({ line, quantity }) => (
                    <li key={line.id} className={`${line.sku ? "grid grid-cols-[2.25rem_minmax(0,1fr)] sm:flex" : "flex"} items-center gap-x-3 gap-y-1.5 px-4 py-3 text-sm`}>
                      <ProductThumb url={line.imageUrl ? mediaPreviewUrl(line.imageUrl) : null} alt={line.productTitle} size={40} showPlaceholderIcon={false} />
                      <div className="min-w-0 flex-1 wrap-anywhere">
                        {line.productId ? (
                          <Link href={`/products/${line.productId}?title=${encodeURIComponent(line.productTitle)}`} prefetch={false} className="font-semibold text-fg hover:underline">{line.productTitle}</Link>
                        ) : (
                          <span className="font-semibold text-fg">{line.productTitle}</span>
                        )}
                        <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[13px] text-muted">
                          {line.variantTitle && line.variantTitle !== "Default Title" && <span className="text-muted">{line.variantTitle}<span className="sm:hidden">, {quantity}</span></span>}
                          {(!line.variantTitle || line.variantTitle === "Default Title") && <span className="sm:hidden">Quantity {quantity}</span>}
                          {line.sku && <span>{line.sku}</span>}
                        </p>
                        <Properties attributes={line.attributes} />
                      </div>
                      <div className="col-span-full flex flex-wrap items-baseline justify-end gap-x-3 gap-y-1 sm:shrink-0">
                        <span className="hidden whitespace-nowrap text-sm text-fg sm:inline" title={`${money(line.unitPriceMinor)} each`}><span className="rounded-[var(--radius-sm)] px-1.5 py-0.5 text-muted">{quantity}</span></span>
                        <span className="min-w-20 text-right text-sm font-medium sm:w-20">{money(Number(line.unitPriceMinor) * quantity)}</span>
                      </div>
                    </li>
                  ))}
                </ul>
                {!imported && (
                  <div className="flex flex-wrap items-center gap-2 px-4 pt-2 max-sm:flex-col max-sm:items-stretch max-sm:[&_button[data-archway-action]]:min-h-11">
                    <div className="min-w-0 space-y-2 text-sm wrap-anywhere sm:hidden">
                      <div className="flex justify-between border-y border-line py-3"><span>Total, {paymentTitle.toLowerCase()}</span><span>{money(order.totals.totalMinor)}</span></div>
                      <p>{customerName ?? order.email}</p>
                      <p className="text-xs text-muted">{addressLines(order.shippingAddress).filter(line => line !== customerName).join(", ")}</p>
                    </div>
                    <FulfillActions unfulfilled={unfulfilled && !cancelled} />
                    {labels}
                  </div>
                )}
              </div>
            </section>
            )}
            {!unfulfilled && shipments.length > 0 && labels}
            {shipments.map((card) => (
              <section key={card.id} aria-label={`Fulfilled ${card.name}`} className="rounded-[var(--radius-lg)] border border-line bg-[var(--ds-card)]" data-testid="fulfillment-card">
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 pt-3">
                  <h2 className="text-sm font-semibold text-fg">{card.cancelled ? `Cancelled ${card.name}` : `Fulfilled ${card.name}`}</h2>
                  <span className="text-xs text-muted">{longDateTime(card.created, timeZone)}</span>
                </div>
                <div className="py-2">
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
                    {card.location && <span className="rounded-[var(--radius-sm)] px-1.5 py-0.5 text-fg">{card.location}</span>}
                  </div>
                  {card.emailRequested && <p data-testid="fulfillment-notice" className="border-b border-line px-3 py-2 text-xs text-muted">Shipment email requested</p>}
                  <ul className="divide-y divide-line">
                    {card.items.map((item) => (
                      <li key={item.lineId} className="flex items-center justify-between gap-3 px-3 py-2 text-[13px]">
                        <div className="min-w-0 wrap-anywhere">
                          <span className="font-medium text-fg">{item.title}</span>
                          {item.variantTitle && item.variantTitle !== "Default Title" && <span className="ml-1.5 rounded-[var(--radius-sm)] px-1.5 py-0.5 text-xs text-fg">{item.variantTitle}</span>}
                          <Properties attributes={lines.find((l) => l.id === item.lineId)?.attributes} />
                        </div>
                        <span className="whitespace-nowrap text-xs text-muted">× <span className="rounded-[var(--radius-sm)] px-1.5 py-0.5 text-fg">{item.quantity}</span></span>
                      </li>
                    ))}
                  </ul>
                </div>
              </section>
            ))}
            {unfulfilled && !cancelled && !imported && <FulfillPanel orderId={order.id} orderNumber={order.number} lines={toShip} email={order.email || null} />}
            {!imported && (
              <FulfillmentSection
                session={session}
                orderId={order.id}
                orderNumber={order.number}
                initialFulfillmentOrders={orderRes.data.fulfillmentOrders as FulfillmentOrderView[] | undefined}
                initialFulfillments={orderRes.data.fulfillments as unknown as FulfillmentView[] | undefined}
                initialLocations={locationsRes.ok ? (allLocations as LocationOption[]) : undefined}
              />
            )}
            {orderReturns.length > 0 && (
              <section aria-label="Returns and exchanges" className="rounded-[var(--radius-lg)] border border-line bg-[var(--ds-card)] p-3">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-semibold text-fg">Returns &amp; exchanges</h2>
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

            <OrderDetails id="order-payment" initiallyOpen={!readyToPack || pendingRefundMinor > 0 || showSchedules || owedMinor > 0 || refundableByEditMinor > 0}>
            <section className="rounded-[var(--radius-lg)] border border-line bg-[var(--ds-card)]">
              <h2 className="px-4 pt-3 text-sm font-semibold text-fg">Payment <span className="float-right text-xs font-normal">{order.financialStatus === "paid" ? <PlainBadge label="Paid" tone="success" /> : <PaymentBadge status={order.financialStatus} />}</span></h2>
              <div className="text-sm [&_dt]:text-[13px] [&_dt]:text-muted [&_.font-semibold_dt]:text-fg">
                <dl className="space-y-3 px-3 py-4">
                  <div className={row}><dt>Items</dt><dd className="sr-only">{itemCount} {itemCount === 1 ? "item" : "items"}</dd><dd>{money(order.totals.subtotalMinor)}</dd></div>
                  {hasDiscount && (
                    <div className={row}><dt>Discounts</dt><dd className="mr-auto pl-8 text-muted">{discounts.map((d) => d.code ?? "Automatic discount").join(", ")}</dd><dd>-{money(order.totals.discountMinor)}</dd></div>
                  )}
                  <div className={row}><dt>Shipping</dt><dd className="mr-auto pl-8 text-muted">{hasShipmentBreakdown(shippingLines) ? "" : (shippingMethod ?? "")}</dd><dd>{money(order.currentShippingMinor ?? order.totals.shippingMinor)}</dd></div>
                  {hasShipmentBreakdown(shippingLines) && <ShippingBreakdown lines={shippingLines} currency={order.currency} />}
                  <div className={row}><dt>Tax</dt><dd>{money(order.totals.taxMinor)}</dd></div>
                  {order.totals.tipMinor && BigInt(order.totals.tipMinor) > 0n && (
                    <div className={row}><dt>Tip</dt><dd>{money(order.totals.tipMinor)}</dd></div>
                  )}
                  {(order.financialStatus !== "paid" || order.totals.totalMinor !== order.totals.capturedMinor) && (
                    <div className={`${row} font-semibold`}><dt className="text-sm!">Order total</dt><dd>{money(order.totals.totalMinor)}</dd></div>
                  )}
                </dl>
                <dl className="space-y-1.5 border-t border-line px-3 py-2.5">
                  {order.storeCreditMinor && BigInt(order.storeCreditMinor) > 0n && (
                    <div className={row}><dt>Store credit</dt><dd>{money(order.storeCreditMinor)}</dd></div>
                  )}
                  {(imported || order.financialStatus === "authorized" || refundableByEditMinor <= 0 || Number(order.totals.refundedMinor) > 0) && (
                    <div className={`${row} font-semibold`}><dt>Paid</dt><dd>{money(order.totals.capturedMinor)}</dd></div>
                  )}
                  {Number(order.totals.refundedMinor) > 0 && (
                    <>
                      <div className={row}><dt>Refunded</dt><dd>-{money(order.totals.refundedMinor)}</dd></div>
                      <div className={`${row} font-semibold`}><dt>Net payment</dt><dd>{money(netMinor)}</dd></div>
                    </>
                  )}
                  {pendingRefundMinor > 0 && (
                    <div className={row} data-testid="refund-pending"><dt>Refund pending</dt><dd className="mr-auto pl-8 text-muted">Not settled yet, and not counted as refunded</dd><dd>-{money(pendingRefundMinor)}</dd></div>
                  )}
                </dl>
              </div>
              {order.financialStatus === "authorized" && (
                <AuthorizationPanel orderNumber={order.number} orderId={order.id} amount={order.authorizedMinor ? money(order.authorizedMinor) : null}
                  expiresAt={order.authorizationExpiresAt ?? null} readOnly={imported || cancelled || !order.captureMethod || order.captureMethod === "automatic"}
                  onFulfill={order.captureMethod === "manual_on_fulfill"} held={Boolean(order.hold && !order.hold.resolution)} />
              )}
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
              {!imported && order.financialStatus !== "authorized" && <EditBalance paidMinor={netMinor} totalMinor={order.totals.totalMinor} orderId={order.id} currency={order.currency} owedMinor={owedMinor} refundableMinor={refundableByEditMinor} canRefund={refundableMinor > 0} edit={edits.at(-1) ?? null} manualPending={manualPending} />}
            </section>
            </OrderDetails>
            {!imported && (
              <>
                <CancelPanel orderId={order.id} orderNumber={order.number} hasSubscription={subLink.hasSubscription} staffName={session.principal.name} cancelled={cancelled} />
                {!cancelled && <ArchiveOrderPanel orderId={order.id} orderNumber={order.number} closed={order.status === "closed"} />}
                {returnable && fence.unitRefunds === null && (
                  <ReturnPanel orderId={order.id} orderNumber={order.number}
                    lines={lines.filter(line => !line.addedByReturn).map(line => ({
                      id: line.id, title: line.productTitle, quantity: line.quantity,
                    }))} />
                )}
              </>
            )}

            <OrderDetails id="order-history">
            <section aria-label="Timeline" className="rounded-lg border border-line bg-[var(--ds-card)] p-4">
              <h2 className="mb-2 text-sm font-semibold text-fg">History</h2>
              <div className="mt-3">
                {days.map((day) => (
                  <div key={day.heading} className="mb-3">
                    {days.length > 1 && <p className="mb-1.5 text-xs font-medium text-muted">{day.heading}</p>}
                    <ol className="space-y-3">
                      {day.entries.map((entry, idx) => (
                        <li key={`${entry.at}-${idx}`} className="relative flex items-start justify-between gap-3 text-sm">
                          {entry.comment ? (
                            <div className="min-w-0 wrap-anywhere">
                              <p className="text-fg">{entry.label}</p>
                              <p className="whitespace-pre-wrap text-fg" data-testid="timeline-comment">{entry.detail}</p>
                            </div>
                          ) : (
                            <HistoryEvent label={entry.label} detail={entry.detail} />
                          )}
                          <time dateTime={entry.at} title={longDateTime(entry.at, timeZone)} className="shrink-0 text-right text-[13px] leading-5 text-muted tabular-nums">{clockTime(entry.at, timeZone)}</time>
                        </li>
                      ))}
                    </ol>
                  </div>
                ))}
              </div>
              {!imported && <CommentBox orderId={order.id} orderNumber={order.number} />}
            </section>
            </OrderDetails>
          </>
        }
        aside={
          <OrderDetails id="order-customer" initiallyOpen={!readyToPack || !!order.note || risk?.riskLevel !== "LOW"}>
          <RecordVersionProvider initialVersion={order.version}>
            <div className="space-y-5">
            <div className={sideCard}>
              <h2 className={sideTitle}>Customer</h2>
              {customer ? (
                <div className="space-y-4 text-[13px]">
                  <div className="flex items-center gap-3">
                    <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-full bg-surface-subtle text-[11px] font-semibold text-muted">
                      {([customer.firstName, customer.lastName].map(name => name?.[0]).join("") || customer.email[0])?.toUpperCase()}
                    </span>
                    <div>
                      <Link href={`/customers/${customer.id}?email=${encodeURIComponent(customer.email)}`} prefetch={false} className="text-sm font-semibold wrap-anywhere text-fg hover:underline">{customerName}</Link>
                      <p className="text-xs text-muted">{orderCount > 0 ? `${orderCount} ${orderCount === 1 ? "order" : "orders"} shown` : "Orders · Not known"}</p>
                    </div>
                  </div>
                  <dl className="space-y-3">
                    <div className={row}><dt className="text-[13px] text-muted">Email</dt><dd className="text-right text-sm wrap-anywhere">{customer.email}</dd></div>
                    <div className={row}><dt className="text-[13px] text-muted">Phone</dt><dd>{customer.phone ?? order.phone ?? "Not known"}</dd></div>
                  </dl>
                </div>
              ) : (
                <div className="space-y-2 text-[13px]">
                  <p className="text-xs text-muted">Email (guest checkout)</p><p className="wrap-anywhere">{order.email}</p>
                  {order.phone && <div><p className="text-xs text-muted">Phone</p>{order.phone}</div>}
                </div>
              )}
            </div>
            <div className={sideCard}>
              {shippingAddress}
              <section id="billing-address" className={`mt-2 text-xs ${!imported && !cancelled ? "hidden target:block" : ""}`}>
                <h2 className={sideTitle}>Billing address</h2>{addr(order.billingAddress)}
              </section>
            </div>
            {!imported && (
              <div className={sideCard}>
                <h2 className={sideTitle}>Risk</h2>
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
            {conversion.length > 0 && (
              <Disclosure className={sideCard} data-testid="order-conversion-summary" summary="Conversion summary">
                <dl className="space-y-2 text-[13px]">
                  {conversion.map((item) => (
                    <div key={item.id} className="min-w-0 wrap-anywhere">
                      <dt className="text-[13px] text-muted">{item.label}</dt>
                      <dd dir="auto" className="text-fg">{item.value}</dd>
                    </div>
                  ))}
                </dl>
              </Disclosure>
            )}
            <section id="order-notes" className={`text-sm ${!order.note && !imported && !cancelled ? "hidden target:block focus-within:block" : ""}`}>
            <p className="text-xs text-muted">Placed {longDateTime(order.placedAt, timeZone)}{order.channel ? ` from ${order.channel}` : ""}</p>
            {imported ? (
              <div className={sideCard}>
                <h2 className={sideTitle}>Notes</h2>
                <p className="text-xs text-muted">{order.note || "No notes from customer"}</p>
              </div>
            ) : (
              <OrderNotesCard orderId={order.id} initialNote={order.note} initialVersion={order.version} />
            )}
            </section>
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
            </div>
          </RecordVersionProvider>
          </OrderDetails>
        }
      />
    </Page>
  );
}
