import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ProductThumb } from "../../../../components/inv-ui/product-thumb.tsx";
import { DetailLayout } from "../../../../components/detail.tsx";
import { PlainBadge } from "../../../../components/badges.tsx";
import { Page } from "../../../../components/page.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { DraftOrderDetail, MailingAddress } from "../../../../lib/engine-types.ts";
import { taxLine } from "../../../../lib/draft-tax.ts";
import { addressLines, formatMoney } from "../../../../lib/format.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { shortDateTime } from "../../../../lib/relative.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import { OrderShippingAddress } from "../../orders/[id]/order-panels.tsx";
import { DraftPayment } from "./draft-payment.tsx";

export const metadata: Metadata = { title: "Draft order" };
export const dynamic = "force-dynamic";

const card = "min-w-0 wrap-anywhere rounded-[var(--radius-lg)] border border-line bg-[var(--ds-card)]";
const row = "flex items-baseline justify-between gap-3";

/** The draft page groups products and payment on the left and customer details, addresses, notes and tags on the right. */
export default async function DraftDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireServerSession();
  const { id } = await params;
  const [res, timeZone] = await Promise.all([engineOrgFetch<{ draftOrder: DraftOrderDetail }>(session, `/draft-orders/${encodeURIComponent(id)}`), getShopTimezone(session)]);
  if (!res.ok && (res.status === 404 || res.status === 400)) notFound();
  if (!res.ok) {
    return <div role="alert" className="banner banner-err">Could not load the draft order: {res.error}</div>;
  }
  const d = res.data.draftOrder;
  const completed = d.status === "completed" || Boolean(d.orderId);
  // A completed draft says what its order says: paid, or waiting for payment. It never guesses from a missing payment link.
  const orderRes = d.status === "completed" && d.orderId ? await engineOrgFetch<{ order: { id: string; number: number; financialStatus: string; manualPayment?: boolean } }>(session, `/orders/${encodeURIComponent(d.orderId)}`) : null;
  const order = orderRes?.ok && orderRes.data.order.id === d.orderId ? { id: orderRes.data.order.id, number: orderRes.data.order.number, financialStatus: orderRes.data.order.financialStatus, manualPayment: Boolean(orderRes.data.order.manualPayment) } : null;
  const money = (minor: string | number) => formatMoney(minor, d.currency);
  const tax = taxLine(d, money);
  const billTo = addressLines(d.billingAddress);
  const shipping = d.shippingAddress;
  const sameAddress = shipping && d.billingAddress && Object.keys({ ...shipping, ...d.billingAddress }).every(key =>
    shipping[key as keyof MailingAddress] === d.billingAddress?.[key as keyof MailingAddress]);
  return (
    <Page
      title={d.name.startsWith("#") ? d.name : `#${d.name}`}
      breadcrumb={[{ label: "Drafts", href: "/drafts" }]}
      badges={<PlainBadge label={completed ? "Converted" : "Open"} tone={completed ? "success" : "warning"} />}
      more={[
        { label: "Shipping address", href: "#draft-shipping", action: "drafts.shipping" },
        { label: "Billing address", href: "#draft-billing", action: "drafts.billing" },
        ...(order ? [{ label: "Open order", href: `/orders/${order.id}`, action: "orders.view" }] : []),
      ]}
      subtitle={`Created ${shortDateTime(d.created, timeZone)}`}
    >
      <DetailLayout
        main={
          <>
            <section className={card} aria-label="Products">
              <h2 className="border-b border-line px-4 py-3 text-sm font-medium text-fg">Products</h2>
              <div aria-hidden className="mx-4 mt-3 hidden grid-cols-[1fr_5rem_5rem_5rem] gap-3 border-b border-line pb-2 text-right text-xs text-dim sm:grid">
                <span className="text-left">Product</span><span>Each</span><span>Quantity</span><span>Total</span>
              </div>
              <ul className="mx-4 mb-3 divide-y divide-line">
                {d.lines.map((l, i) => (
                  <li key={`${l.title}-${i}`} className="grid grid-cols-3 items-center gap-3 py-2 text-sm sm:grid-cols-[1fr_5rem_5rem_5rem]" data-testid="draft-detail-line">
                    <div className="col-span-full flex min-w-0 items-center gap-2 wrap-anywhere sm:col-span-1">
                      <ProductThumb url={null} showPlaceholderIcon={false} />
                      <div>
                      <p className="font-medium text-fg">{l.title}</p>
                      <p className="text-[13px] text-muted">{[l.variantTitle && l.variantTitle !== "Default Title" ? l.variantTitle : null, l.sku].filter(Boolean).join(" · ") || (l.variantId ? "" : "Custom item")}</p>
                    </div></div>
                    <span className="text-right tabular-nums"><span className="sr-only">Each </span>{money(l.unitPriceMinor)}</span>
                    <span className="text-right tabular-nums"><span className="sm:sr-only">× </span>{l.quantity}</span>
                    <span className="w-20 text-right">{money(Number(l.unitPriceMinor) * l.quantity)}</span>
                  </li>
                ))}
              </ul>
            </section>
            <section className={card} aria-label="Payment">
              <h2 className="border-b border-line px-4 py-3 text-sm font-medium text-fg">Payment</h2>
              <dl className="m-4 space-y-3 text-[13px] [&_dt]:text-muted [&_dd]:text-sm">
                <div className={row}><dt>Subtotal</dt><dd>{money(d.totals.subtotalMinor)}</dd></div>
                {Number(d.totals.discountMinor) > 0 && <div className={row}><dt>Discount</dt><dd>-{money(d.totals.discountMinor)}</dd></div>}
                <div className={row}><dt>Shipping{d.shippingTitle ? `, ${d.shippingTitle}` : ""}</dt><dd>{money(d.totals.shippingMinor)}</dd></div>
                <div className={row}><dt>Estimated tax</dt><dd data-testid="draft-tax">{tax.value}</dd></div>
                <div className={`${row} text-sm font-medium [&_dt]:text-fg!`}><dt>Total</dt><dd>{money(d.totals.totalMinor)}</dd></div>
              </dl>
              {tax.note && <p className="mx-4 mb-3 text-[13px] text-muted" data-testid="draft-tax-note">{tax.note}</p>}
              <DraftPayment draftId={d.id} version={d.version} email={d.email} completed={completed} orderId={d.orderId} order={order} paymentUrl={d.paymentUrl} totalLabel={money(d.totals.totalMinor)} variantTitles={Object.fromEntries(d.lines.filter((l) => l.variantId).map((l) => [l.variantId!.toLowerCase(), l.variantTitle && l.variantTitle !== "Default Title" ? `${l.title} (${l.variantTitle})` : l.title]))} />
            </section>
          </>
        }
        aside={
          <>
            <div className={`${card} px-4 py-3`}>
              <h2 className="-mx-4 mb-3 border-b border-line px-4 pb-3 text-sm font-medium text-fg">Customer</h2>
              {d.email ? (
                <div className="text-[13px]">
                  {d.customerId ? <Link href={`/customers/${d.customerId}?email=${encodeURIComponent(d.email)}`} className="font-medium text-fg hover:underline">{d.email}</Link> : <p className="text-fg">{d.email}</p>}
                </div>
              ) : <p className="text-[13px] text-muted">No customer</p>}
            </div>
            <div id="draft-shipping" tabIndex={-1} className={`${card} px-4 py-3`}>
              <OrderShippingAddress key={d.version} draft orderId={d.id} orderLabel={d.name} address={d.shippingAddress}
                initialVersion={d.version} editable={!completed && d.status === "open" && session.principal.role !== "agent"}
                fallbackCountry={d.billingAddress?.countryCode ?? ""} />
            </div>
            <div id="draft-billing" tabIndex={-1} className={`${card} px-4 py-3`}>
              <h2 className="-mx-4 mb-3 border-b border-line px-4 pb-3 text-sm font-medium text-fg">Billing address</h2>
              {sameAddress && billTo.length ? <p className="text-[13px] text-muted">Same as shipping address</p> : billTo.length ? <address className="text-[13px] leading-6 not-italic text-fg">{billTo.map((l) => <span key={l} className="block">{l}</span>)}</address> : <p className="text-[13px] text-muted">No billing address</p>}
            </div>
            <div className={`${card} px-4 py-3`}>
              <h2 className="-mx-4 mb-3 border-b border-line px-4 pb-3 text-sm font-medium text-fg">Notes</h2>
              <p className="text-[13px] text-muted">{d.note || "No notes"}</p>
            </div>
            <div className={`${card} px-4 py-3`}>
              <h2 className="-mx-4 mb-3 border-b border-line px-4 pb-3 text-sm font-medium text-fg">Tags</h2>
              <p className="text-[13px] text-muted">{d.tags.length ? d.tags.join(", ") : "No tags"}</p>
            </div>
          </>
        }
      />
    </Page>
  );
}
