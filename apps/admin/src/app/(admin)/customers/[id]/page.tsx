import { TriangleAlert } from "lucide-react";
import { CustomerOrders } from "./customer-orders.tsx";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import Link from "next/link";
import { DetailLayout } from "../../../../components/detail.tsx";
import { RecordVersionProvider } from "../../../../components/record-version.tsx";
import { Page } from "../../../../components/page.tsx";
import { Card } from "../../../../components/ui.tsx";
import type { CustomerRecord } from "../../../../lib/customer-form-helpers.ts";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { OrderListResponse, SubscriptionContractView } from "../../../../lib/engine-types.ts";
import { formatDateShort, formatMoney, neighbours } from "../../../../lib/format.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { relativeDate, safeTimeZone } from "../../../../lib/relative.ts";
import { loadCustomers } from "../../../../lib/reads.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import { fullName, type EngineCustomer, type PrivacyRequestRecord } from "../customer-data.ts";
import { AccountCard } from "./account-card.tsx";
import { AddressBook } from "./address-book.tsx";
import { ConsentTaxCard } from "./consent-tax-card.tsx";
import { CustomerHeaderActions, customerName } from "./customer-depth.tsx";
import { CustomerTools, CustomerPanel, CustomerNotesCard, CustomerTagsCard, PrivacyActions } from "./customer-actions.tsx";
import {
  CustomerMetafieldsCard,
  type CustomerMetafieldDefinition,
  type CustomerMetafieldItem,
} from "./customer-metafields-card.tsx";
import { CustomerSummary, StoreCreditCard } from "./store-credit-card.tsx";
import { TimelineCard } from "./timeline-card.tsx";

export const metadata: Metadata = { title: "Customer" };
export const dynamic = "force-dynamic";

type SavedPaymentMethodView = {
  id: string;
  provider: string;
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
  cardholderName: string | null;
  revokedAt: string | null;
  createdAt: string;
};

type CustomerDetailPayload =
  | (EngineCustomer & Partial<CustomerRecord> & { paymentMethods?: SavedPaymentMethodView[] })
  | { id: string; redacted: true; redactedAt?: string | null; version?: number };

function asCustomerRecord(data: CustomerDetailPayload | null): CustomerRecord | null {
  if (!data || ("redacted" in data && data.redacted)) return null;
  if (!("emailMarketingConsent" in data) || !data.emailMarketingConsent) return null;
  return data as CustomerRecord;
}

export default async function CustomerDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireServerSession();
  const { id } = await params;
  const now = new Date();

  const [detailRes, ordersByCustomerRes, contractsRes, list, rawTimeZone, mfDefsRes, mfValsRes] = await Promise.all([
    engineOrgFetch<CustomerDetailPayload>(session, `/customers/${encodeURIComponent(id)}`),
    engineOrgFetch<OrderListResponse>(session, `/orders?customer_id=${encodeURIComponent(id)}&limit=50`),
    engineOrgFetch<{ contracts: SubscriptionContractView[] }>(session, `/subscription-contracts?customerId=${encodeURIComponent(id)}`),
    loadCustomers(session, {}),
    getShopTimezone(session),
    engineOrgFetch<{ definitions: CustomerMetafieldDefinition[] }>(session, "/metafield-definitions?ownerType=CUSTOMER"),
    engineOrgFetch<{ metafields: CustomerMetafieldItem[] }>(session, `/metafields?ownerType=CUSTOMER&ownerId=${encodeURIComponent(id)}`),
  ]);
  const customerMetafieldDefs = mfDefsRes.ok ? mfDefsRes.data.definitions : [];
  const customerMetafieldVals = mfValsRes.ok ? mfValsRes.data.metafields : [];
  const timeZone = safeTimeZone(rawTimeZone);
  if (!detailRes.ok && detailRes.status === 404) notFound();
  const rawCustomer = detailRes.ok ? detailRes.data : null;
  const erasedAt = rawCustomer && "redactedAt" in rawCustomer ? rawCustomer.redactedAt : null;
  const redacted = Boolean(rawCustomer && "redacted" in rawCustomer && rawCustomer.redacted);
  const customer: EngineCustomer | null = rawCustomer && !redacted ? (rawCustomer as EngineCustomer) : null;
  const depth = asCustomerRecord(rawCustomer);
  const privacyRequests: PrivacyRequestRecord[] = customer?.privacyRequests ?? [];
  const paymentMethods: SavedPaymentMethodView[] =
    rawCustomer && !redacted && "paymentMethods" in rawCustomer && Array.isArray(rawCustomer.paymentMethods)
      ? rawCustomer.paymentMethods
      : [];
  const canManagePrivacy = session.principal.role === "owner";
  const known: EngineCustomer | null = redacted ? null : customer ?? (list.items.find((c) => c.id === id) as EngineCustomer | undefined) ?? null;
  const email = known?.email ?? "";
  const name = known && !known.redacted ? fullName(known) : "Customer";
  // Use the parallel customer_id lookup when populated; fall back to email only for guest-placed orders or an older engine.
  let rawOrders = ordersByCustomerRes.ok ? ordersByCustomerRes.data.orders : [];
  if (rawOrders.length === 0 && email && (!ordersByCustomerRes.ok || (known?.ordersCount ?? 1) > 0)) {
    const emailOrdersRes = await engineOrgFetch<OrderListResponse>(session, `/orders?email=${encodeURIComponent(email)}&limit=50`);
    if (emailOrdersRes.ok) {
      rawOrders = emailOrdersRes.data.orders.filter((o) => o.email.toLowerCase() === email.toLowerCase());
    }
  }
  const orders = rawOrders
    .filter((o) => o.status !== "cancelled")
    .sort((a, b) => b.created.localeCompare(a.created));
  const contracts = contractsRes.ok ? contractsRes.data.contracts : [];
  const currency = orders[0]?.currency ?? known?.currency ?? session.principal.currency;
  const spent = orders.length > 0 ? orders.reduce((n, o) => n + BigInt(o.totals.totalMinor), 0n) : known?.totalSpentMinor == null ? null : BigInt(known.totalSpentMinor);
  const since = known?.createdAt ?? known?.created;


  const near = neighbours(list.items, (c) => c.id === id);
  const href = (c: { id: string }) => `/customers/${c.id}`;

  // Fallback timeline when the full customer record is unavailable (e.g. redacted).
  const timeline = [
    ...orders.map((o) => ({ at: o.created, text: <>Order <Link href={`/orders/${o.number}`} prefetch={false} className="font-medium underline">#{o.number}</Link> was placed for {formatMoney(o.totals.totalMinor, o.currency)}.</> })),
    ...(since ? [{ at: since, text: <>{name} became a customer.</> }] : []),
  ].sort((a, b) => b.at.localeCompare(a.at));
  return (
    <Page
      title={name}
      secondary={redacted ? [] : [<CustomerHeaderActions key="edit" id={id} />]}
      breadcrumb={[{ label: "Customers", href: "/customers" }]}
      prevHref={near.prev ? href(near.prev) : undefined}
      nextHref={near.next ? href(near.next) : undefined}
    >
      {redacted && (
        <div role="status" className="mb-4 flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface-subtle p-3 text-sm">
          <TriangleAlert size={15} aria-hidden />
          <strong>Personal details erased</strong>
          <span>Orders are still available. This record may have been merged.</span>
        </div>
      )}
      <CustomerTools key={id} id={id} fullRecord={Boolean(depth)} redacted={redacted}>
      <CustomerSummary key={id} customerId={depth?.id} label={orders.length ? "Loaded customer orders" : "Customer summary"} items={[
        { label: orders.length ? `Spent, last ${orders.length} ${orders.length === 1 ? "order" : "orders"}` : "Spent", value: spent == null ? null : formatMoney(spent.toString(), currency) },
        { label: orders.length ? "Orders shown" : "Orders", value: orders.length || (known?.ordersCount ?? null) },
        { label: "Customer since", value: since ? new Date(since).toLocaleDateString("en", { month: "long", year: "numeric", timeZone }) : null },
      ]}>
        <DetailLayout
          main={
            <>
              {orders.length ? (
                <CustomerOrders rows={orders.map(o => ({
                  id: o.id, number: o.number, date: relativeDate(o.created, now, timeZone), count: o.itemCount ?? o.lineCount,
                  payment: o.financialStatus, fulfillment: o.fulfillmentStatus, total: formatMoney(o.totals.totalMinor, o.currency),
                }))} />
              ) : <Card title="Orders"><p className="text-sm text-muted">No orders to show.</p></Card>}

              {contracts.length > 0 && (
                <Card title="Subscriptions" flush>
                  <ul className="divide-y divide-line text-[13px]">
                    {contracts.map((c) => (
                      <li key={c.id} className="flex items-center justify-between gap-2 px-4 py-2">
                        <Link href={`/subscriptions/${c.id}`} prefetch={false} className="font-medium text-fg hover:underline">
                          Every {c.billing.intervalCount} {c.billing.interval.toLowerCase()}
                        </Link>
                        <span className="text-xs text-muted">{c.status.replace(/_/g, " ").toLowerCase()} · next billing {relativeDate(c.nextBillingAt, now, timeZone)}</span>
                      </li>
                    ))}
                  </ul>
                </Card>
              )}

              {depth ? (
                <>
                  <TimelineCard customerId={depth.id} timeZone={timeZone} />
                  <CustomerPanel inline customerId={id} title="Store credit">
                    <StoreCreditCard key={depth.id} customerId={depth.id} customerName={customerName(depth)} timeZone={timeZone} />
                  </CustomerPanel>
                  <CustomerPanel title="Custom fields" customerId={id}>
                    <CustomerMetafieldsCard
                      customerId={depth.id}
                      definitions={customerMetafieldDefs}
                      values={customerMetafieldVals}
                      canEdit={session.principal.role === "owner" || session.principal.role === "staff"}
                    />
                  </CustomerPanel>
                </>
              ) : (
                <>
                  <Card title="Notes and history" className="[&_[data-slot=card-title]]:font-semibold! [&_[data-slot=card-header]]:border-0! [&_[data-slot=card-content]]:pt-0!">
                    <ul aria-label="Timeline" className="space-y-3 text-[13px]">
                      {redacted && <li className="flex justify-between gap-3">
                        Personal details erased
                        <span className="shrink-0 text-xs text-muted">{erasedAt && Number.isFinite(Date.parse(erasedAt)) ? formatDateShort(erasedAt, timeZone) : "Not known"}</span>
                      </li>}
                      {!redacted && !timeline.length && <li className="text-muted">Nothing has happened yet.</li>}
                      {timeline.map((entry, index) => (
                        <li key={index} className="flex justify-between gap-3">
                          <span>{entry.text}</span>
                          <time dateTime={entry.at} className="shrink-0 text-xs text-muted">{relativeDate(entry.at, now, timeZone)}</time>
                        </li>
                      ))}
                    </ul>
                  </Card>
                </>
              )}
            </>
          }
          aside={
            <RecordVersionProvider initialVersion={customer?.version ?? known?.version ?? 1}>
              {!redacted && <Card title="Contact" className="[&_[data-slot=card-title]]:font-semibold! [&_[data-slot=card-header]]:border-0! [&_[data-slot=card-content]]:pt-0!">
                <div className="text-[13px]">
                  <dl className="space-y-3 [&_dt]:text-muted [&_dd]:text-sm">
                    <div className="flex justify-between gap-3">
                      <dt>Email</dt>
                      <dd className="min-w-0 text-right wrap-anywhere">{email ? <a href={`mailto:${email}`} className="hover:underline">{email}</a> : "No email"}</dd>
                    </div>
                    <div className="flex justify-between"><dt>Phone</dt><dd>{customer?.phone || "Not known"}</dd></div>
                    <div className="flex justify-between"><dt>Gets email</dt><dd>{depth?.emailMarketingConsent?.marketingState ? depth.emailMarketingConsent.marketingState === "SUBSCRIBED" ? "Yes" : "No" : "Not known"}</dd></div>
                    <div className="flex justify-between"><dt>Gets texts</dt><dd>{depth?.smsMarketingConsent?.marketingState ? depth.smsMarketingConsent.marketingState === "SUBSCRIBED" ? "Yes" : "No" : "Not known"}</dd></div>
                  </dl>
                </div>
              </Card>}
              {depth && <div id="address-book" tabIndex={-1}><AddressBook customerName={name} customerId={depth.id} addresses={depth.addresses} /></div>}
              {!redacted && (
                <Card title="Payment" className="[&_[data-slot=card-title]]:font-semibold! [&_[data-slot=card-header]]:border-0! [&_[data-slot=card-content]]:pt-0!">
                  {paymentMethods.length === 0 ? (
                    <p className="text-xs text-muted">No saved payment methods on file.</p>
                  ) : (
                    <ul className="divide-y divide-line text-sm" data-testid="customer-payment-methods">
                      {paymentMethods.map((pm) => (
                        <li key={pm.id} className="flex items-center justify-between gap-2 py-2 first:pt-0 last:pb-0">
                          <span className="min-w-0 wrap-anywhere" title={pm.provider}>
                            {pm.brand} ending {pm.last4}
                            {pm.revokedAt && <strong className="ml-2">Revoked</strong>}
                          </span>
                          <span className="shrink-0 text-xs text-muted">
                            Ends {String(pm.expMonth).padStart(2, "0")}/{String(pm.expYear).slice(-2)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>
              )}
              {depth && (
                <>
                  <CustomerPanel title="Marketing and tax" customerId={id}>
                    <ConsentTaxCard
                      customerId={depth.id}
                      version={depth.version}
                      email={depth.email}
                      phone={depth.phone}
                      emailConsent={depth.emailMarketingConsent}
                      smsConsent={depth.smsMarketingConsent}
                      taxExempt={depth.taxExempt}
                      taxExemptions={depth.taxExemptions}
                      timeZone={timeZone}
                    />
                  </CustomerPanel>
                  <CustomerPanel inline customerId={id} title="Account">
                    <AccountCard
                      storeName={session.principal.orgName}
                      customerId={depth.id}
                      state={depth.state}
                      accountInvitedAt={depth.accountInvitedAt}
                      email={depth.email}
                      timeZone={timeZone}
                    />
                  </CustomerPanel>
                </>
              )}
              {!redacted && (
                <CustomerPanel title="Notes and history" customerId={id}>
                  <CustomerNotesCard
                    customerId={id}
                    initialNote={customer?.note ?? known?.note ?? null}
                    initialVersion={customer?.version ?? known?.version ?? 1}
                  />
                  <CustomerTagsCard
                    customerId={id}
                    initialTags={customer?.tags ?? known?.tags ?? []}
                    initialVersion={customer?.version ?? known?.version ?? 1}
                  />
                </CustomerPanel>
              )}
              <CustomerPanel inline alwaysVisible={redacted || privacyRequests.length > 0} customerId={id} title="Privacy requests">
              <PrivacyActions
                customerLabel={name}
                customerId={id}
                principalName={session.principal.name}
                requests={privacyRequests}
                redacted={redacted}
                canManagePrivacy={canManagePrivacy}
                timeZone={timeZone}
              />
              </CustomerPanel>
            </RecordVersionProvider>
          }
        />
      </CustomerSummary>
      </CustomerTools>
    </Page>
  );
}
