import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DetailLayout } from "../../../../components/detail.tsx";
import { PlainBadge } from "../../../../components/badges.tsx";
import { Page } from "../../../../components/page.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { CustomerListResponse, DraftOrderDetail, ProductListResponse } from "../../../../lib/engine-types.ts";
import { taxLine } from "../../../../lib/draft-tax.ts";
import { addressLines, formatMoney } from "../../../../lib/format.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { longDateTime } from "../../../../lib/relative.ts";
import { getShopCountry } from "../../../../lib/shop-country.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import type { CustomerOption, VariantOption } from "../new/draft-order-form.tsx";
import { DraftDetailActions } from "./draft-detail-actions.tsx";
import { DraftPayment } from "./draft-payment.tsx";

export const metadata: Metadata = { title: "Draft order" };
export const dynamic = "force-dynamic";

const card = "rounded-[var(--radius-lg)] border border-line bg-surface";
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
  const completed = d.status === "completed";
  // A completed draft says what its order says: paid, or waiting for payment. It never guesses from a missing payment link.
  const [orderRes, productsRes, customersRes, defaultCountry] = await Promise.all([
    completed && d.orderId
      ? engineOrgFetch<{ order: { id: string; number: number; financialStatus: string; manualPayment?: boolean } }>(session, `/orders/${encodeURIComponent(d.orderId)}`)
      : Promise.resolve(null),
    !completed ? engineOrgFetch<ProductListResponse>(session, "/products?first=100&status=active") : Promise.resolve(null),
    !completed ? engineOrgFetch<CustomerListResponse>(session, "/customers?limit=100") : Promise.resolve(null),
    !completed ? getShopCountry(session) : Promise.resolve("US"),
  ]);
  const order = orderRes?.ok ? { id: orderRes.data.order.id, number: orderRes.data.order.number, financialStatus: orderRes.data.order.financialStatus, manualPayment: Boolean(orderRes.data.order.manualPayment) } : null;
  const options: VariantOption[] = (productsRes?.ok ? productsRes.data.products : []).flatMap((p) =>
    (p.variants ?? []).map((v) => ({ id: v.id, label: `${p.title} / ${v.title ?? "Default"}`, priceMinor: Number(v.priceMinor ?? 0) })),
  );
  const customers: CustomerOption[] = (customersRes?.ok ? customersRes.data.customers : [])
    .filter((c) => typeof c.email === "string" && c.email.trim().length > 0)
    .map((c) => ({
      id: c.id, email: c.email, name: [c.firstName, c.lastName].filter(Boolean).join(" "),
    }));
  const money = (minor: string | number) => formatMoney(minor, d.currency);
  const tax = taxLine(d, money);
  const shipTo = addressLines(d.shippingAddress);
  const billTo = addressLines(d.billingAddress);
  return (
    <Page
      title={d.name}
      breadcrumb={[{ label: "Drafts", href: "/drafts" }]}
      badges={<PlainBadge label={completed ? "Completed" : "Open"} tone={completed ? "neutral" : "warning"} />}
      subtitle={longDateTime(d.created, timeZone)}
    >
      <DetailLayout
        main={
          <>
            {!completed && (
              <DraftDetailActions
                draft={d}
                options={options}
                customers={customers}
                defaultCountry={defaultCountry}
              />
            )}
            <section className={card} aria-label="Products">
              <h2 className="px-3 pt-3 text-[13px] font-semibold text-fg">Products</h2>
              <ul className="m-3 divide-y divide-line rounded-[var(--radius-md)] border border-line">
                {d.lines.map((l, i) => (
                  <li key={`${l.title}-${i}`} className="flex items-center gap-3 px-3 py-2 text-[13px]" data-testid="draft-detail-line">
                    <div className="min-w-0 flex-1">
                      <p className="font-medium text-fg">{l.title}</p>
                      <p className="text-xs text-muted">{[l.variantTitle && l.variantTitle !== "Default Title" ? l.variantTitle : null, l.sku].filter(Boolean).join(" · ") || (l.variantId ? "" : "Custom item")}</p>
                    </div>
                    <span className="whitespace-nowrap text-xs text-muted">{money(l.unitPriceMinor)} × {l.quantity}</span>
                    <span className="w-20 text-right">{money(Number(l.unitPriceMinor) * l.quantity)}</span>
                  </li>
                ))}
              </ul>
            </section>
            <section className={card} aria-label="Payment">
              <h2 className="px-3 pt-3 text-[13px] font-semibold text-fg">Payment</h2>
              <dl className="m-3 space-y-1.5 rounded-[var(--radius-md)] border border-line px-3 py-2.5 text-[13px]">
                <div className={row}><dt>Subtotal</dt><dd>{money(d.totals.subtotalMinor)}</dd></div>
                {Number(d.totals.discountMinor) > 0 && <div className={row}><dt>Discount</dt><dd>-{money(d.totals.discountMinor)}</dd></div>}
                <div className={row}><dt>Shipping</dt><dd className="mr-auto pl-6 text-muted">{d.shippingTitle ?? ""}</dd><dd>{money(d.totals.shippingMinor)}</dd></div>
                <div className={row}><dt>Estimated tax</dt><dd data-testid="draft-tax">{tax.value}</dd></div>
                <div className={`${row} font-semibold`}><dt>Total</dt><dd>{money(d.totals.totalMinor)}</dd></div>
              </dl>
              {tax.note && <p className="mx-3 mb-3 text-xs text-muted" data-testid="draft-tax-note">{tax.note}</p>}
              <DraftPayment draftId={d.id} version={d.version} email={d.email} completed={completed} orderId={d.orderId} order={order} paymentUrl={d.paymentUrl} totalLabel={money(d.totals.totalMinor)} variantTitles={Object.fromEntries(d.lines.filter((l) => l.variantId).map((l) => [l.variantId!.toLowerCase(), l.variantTitle && l.variantTitle !== "Default Title" ? `${l.title} (${l.variantTitle})` : l.title]))} />
            </section>
          </>
        }
        aside={
          <>
            <div className={`${card} p-3`}>
              <h2 className="mb-1.5 text-[13px] font-semibold text-fg">Customer</h2>
              {d.email ? (
                <div className="text-[13px]">
                  {d.customerId ? <Link href={`/customers/${encodeURIComponent(d.customerId)}`} className="font-medium text-fg hover:underline">{d.email}</Link> : <p className="text-fg">{d.email}</p>}
                </div>
              ) : <p className="text-xs text-muted">No customer</p>}
            </div>
            <div className={`${card} p-3`}>
              <h2 className="mb-1.5 text-[13px] font-semibold text-fg">Shipping address</h2>
              {shipTo.length ? <address className="text-[13px] not-italic text-fg">{shipTo.map((l) => <span key={l} className="block">{l}</span>)}</address> : <p className="text-xs text-muted">No shipping address</p>}
            </div>
            <div className={`${card} p-3`}>
              <h2 className="mb-1.5 text-[13px] font-semibold text-fg">Billing address</h2>
              {billTo.length ? <address className="text-[13px] not-italic text-fg">{billTo.map((l) => <span key={l} className="block">{l}</span>)}</address> : <p className="text-xs text-muted">No billing address</p>}
            </div>
            <div className={`${card} p-3`}>
              <h2 className="mb-1.5 text-[13px] font-semibold text-fg">Notes</h2>
              <p className="text-xs text-muted">{d.note || "No notes"}</p>
            </div>
            <div className={`${card} p-3`}>
              <h2 className="mb-1.5 text-[13px] font-semibold text-fg">Tags</h2>
              <p className="text-xs text-muted">{d.tags.length ? d.tags.join(", ") : "No tags"}</p>
            </div>
          </>
        }
      />
    </Page>
  );
}
