import { notFound } from "next/navigation";
import type { Metadata } from "next";
import Link from "next/link";
import { DetailLayout } from "../../../../components/detail.tsx";
import { RecordVersionProvider } from "../../../../components/record-version.tsx";
import { Page } from "../../../../components/page.tsx";
import { FulfillmentBadge, PaymentBadge } from "../../../../components/badges.tsx";
import { Card } from "../../../../components/ui.tsx";
import type { CustomerRecord } from "../../../../lib/customer-form-helpers.ts";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { OrderListResponse, SubscriptionContractView } from "../../../../lib/engine-types.ts";
import { neighbours } from "../../../../lib/format.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { clockTime, customerFor, dayHeading, relativeDate, safeTimeZone } from "../../../../lib/relative.ts";
import { loadCustomers } from "../../../../lib/reads.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import { customerAmount, customerMinor, fullName, locationOf, shownOrderTotal, type EngineCustomer, type PrivacyRequestRecord } from "../customer-data.ts";
import { AccountCard } from "./account-card.tsx";
import { AddressBook } from "./address-book.tsx";
import { ConsentTaxCard } from "./consent-tax-card.tsx";
import { CustomerHeaderActions, customerName } from "./customer-depth.tsx";
import { CustomerNotesCard, CustomerTagsCard, PrivacyActions } from "./customer-actions.tsx";
import {
  CustomerMetafieldsCard,
  type CustomerMetafieldDefinition,
  type CustomerMetafieldItem,
} from "./customer-metafields-card.tsx";
import { StoreCreditCard } from "./store-credit-card.tsx";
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
  | { id: string; redacted: true; version?: number };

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
  if (!detailRes.ok) {
    if (detailRes.status === 404) notFound();
    return (
      <Page title="Customer" breadcrumb={[{ label: "Customers", href: "/customers" }]}>
        <div role="alert" className="banner banner-err">Could not load this customer. Reload the page to try again.</div>
      </Page>
    );
  }
  const customerMetafieldDefs = mfDefsRes.ok ? mfDefsRes.data.definitions : [];
  const customerMetafieldVals = mfValsRes.ok ? mfValsRes.data.metafields : [];
  const timeZone = safeTimeZone(rawTimeZone);
  const rawCustomer = detailRes.data;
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
  let orderPage = ordersByCustomerRes.ok ? ordersByCustomerRes.data : null;
  let rawOrders = orderPage?.orders ?? [];
  let matchedByEmail = false;
  if (rawOrders.length === 0 && email && (!ordersByCustomerRes.ok || (known?.ordersCount ?? 1) > 0)) {
    const emailOrdersRes = await engineOrgFetch<OrderListResponse>(session, `/orders?email=${encodeURIComponent(email)}&limit=50`);
    orderPage = emailOrdersRes.ok ? emailOrdersRes.data : null;
    if (emailOrdersRes.ok) {
      matchedByEmail = true;
      rawOrders = emailOrdersRes.data.orders.filter((o) => o.email.toLowerCase() === email.toLowerCase());
    }
  }
  const orders = rawOrders
    .filter((o) => o.status !== "cancelled")
    .sort((a, b) => b.created.localeCompare(a.created));
  const contracts = contractsRes.ok ? contractsRes.data.contracts : [];
  const truncated = orderPage?.pageInfo?.hasNextPage || Boolean(orderPage?.pageInfo?.nextCursor);
  const total = orderPage ? shownOrderTotal(orders) : "Unavailable";
  const emptyOrders = orderPage ? "No non-cancelled orders in these results." : "Order history is unavailable.";
  const since = known?.createdAt ?? known?.created;
  const address = customer?.defaultAddress ?? customer?.addresses?.find((a) => a.isDefault) ?? customer?.addresses?.[0] ?? null;
  const location = locationOf(address);
  const last = orders[0];

  const near = neighbours(list.items, (c) => c.id === id);
  const href = (c: { id: string }) => `/customers/${c.id}`;

  // Fallback timeline when the full customer record is unavailable (e.g. redacted).
  const timeline = [
    ...orders.map((o) => ({ at: o.created, text: <>Order <Link href={`/orders/${o.number}`} prefetch={false} className="font-medium underline">#{o.number}</Link> was placed. {customerAmount(customerMinor(o.totals?.totalMinor), o.currency)}</> })),
    ...(since ? [{ at: since, text: <>{name} became a customer.</> }] : []),
  ].sort((a, b) => b.at.localeCompare(a.at));
  const days: { heading: string; items: typeof timeline }[] = [];
  for (const e of timeline) {
    const heading = dayHeading(e.at, now, timeZone);
    const group = days.at(-1);
    if (group?.heading === heading) group.items.push(e);
    else days.push({ heading, items: [e] });
  }

  return (
    <Page
      title={name}
      primary={!redacted && <CustomerHeaderActions id={id} />}
      breadcrumb={[{ label: "Customers", href: "/customers" }]}
      subtitle={[location, since ? customerFor(since, now) : ""].filter(Boolean).join(" · ")}
      prevHref={near.prev ? href(near.prev) : undefined}
      nextHref={near.next ? href(near.next) : undefined}
    >
      <DetailLayout
        main={
          <>
            <Card>
              <dl className="grid gap-4 text-[13px] sm:grid-cols-3">
                <div><dt className="text-xs text-muted">Total of orders shown</dt><dd className="wrap-anywhere text-sm font-semibold tabular-nums">{total}</dd></div>
                <div><dt className="text-xs text-muted">Orders shown</dt><dd className="text-sm font-semibold tabular-nums">{orderPage ? orders.length : "Unavailable"}</dd></div>
                <div><dt className="text-xs text-muted">Customer since</dt><dd className="text-sm font-semibold">{since ? relativeDate(since, now, timeZone) : "No data"}</dd></div>
              </dl>
              {orderPage && (
                <p className="mt-2 text-xs text-muted">
                  These are order totals before refunds. Cancelled orders are excluded.
                  {matchedByEmail && " Only exact email matches are shown."}
                  {truncated && " More orders may exist beyond this page."}
                </p>
              )}
            </Card>

            <Card title="Latest order shown">
              {last ? (
                <div className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
                  <div className="space-y-0.5">
                    <p className="flex flex-wrap items-center gap-2">
                      <Link href={`/orders/${last.number}`} prefetch={false} className="font-semibold text-fg hover:underline">#{last.number}</Link>
                      <PaymentBadge status={last.financialStatus} />
                      <FulfillmentBadge status={last.fulfillmentStatus} />
                    </p>
                    <p className="text-xs text-muted">{relativeDate(last.created, now, timeZone)} · {last.itemCount ?? last.lineCount} {(last.itemCount ?? last.lineCount) === 1 ? "item" : "items"}</p>
                  </div>
                  <span className="wrap-anywhere font-medium tabular-nums">{customerAmount(customerMinor(last.totals?.totalMinor), last.currency)}</span>
                </div>
              ) : (
                <p className="text-[13px] text-muted">{emptyOrders}</p>
              )}
            </Card>

            {contracts.length > 0 && (
              <Card title="Subscriptions">
                <ul className="divide-y divide-line text-[13px]">
                  {contracts.map((c) => (
                    <li key={c.id} className="flex items-center justify-between gap-2 py-2">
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
                <AddressBook customerId={depth.id} addresses={depth.addresses} />
                <StoreCreditCard key={depth.id} customerId={depth.id} customerName={customerName(depth)} timeZone={timeZone} />
                <CustomerMetafieldsCard
                  customerId={depth.id}
                  definitions={customerMetafieldDefs}
                  values={customerMetafieldVals}
                  canEdit={session.principal.role === "owner" || session.principal.role === "staff"}
                />
                <TimelineCard customerId={depth.id} timeZone={timeZone} />
              </>
            ) : (
              <>
                {redacted && (
                  <div role="status" className="banner banner-warn">
                    <p className="font-medium text-fg">This customer&apos;s details are not available</p>
                    <p className="mt-0.5 text-xs text-muted">Their personal details were erased, or the customer was merged into another one.</p>
                  </div>
                )}
                <section aria-label="Timeline">
                  <h2 className="mb-2 text-sm font-semibold text-fg">Timeline</h2>
                  {days.length === 0 ? (
                    <p className="text-[13px] text-muted">{orderPage ? "No timeline entries to show." : "Order history is unavailable."}</p>
                  ) : (
                    <div className="space-y-3">
                      {days.map((g) => (
                        <div key={g.heading}>
                          <h3 className="mb-1 text-xs font-medium text-muted">{g.heading}</h3>
                          <ul className="space-y-1.5 border-l border-line pl-3">
                            {g.items.map((e, i) => (
                              <li key={i} className="flex items-start justify-between gap-3 text-[13px]">
                                <span>{e.text}</span>
                                <span className="shrink-0 text-xs text-muted">{clockTime(e.at, timeZone)}</span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </>
            )}
          </>
        }
        aside={
          <RecordVersionProvider initialVersion={customer?.version ?? known?.version ?? 1}>
            <Card title="Customer">
              <div className="space-y-1 text-[13px]">
                <h3 className="text-xs font-medium text-muted">Contact information</h3>
                {email ? <a href={`mailto:${email}`} className="block break-all text-fg underline">{email}</a> : <p className="text-muted">No email</p>}
                <p className="text-muted">{customer?.phone || "No phone number"}</p>
              </div>
            </Card>
            {depth && (
              <>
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
                <AccountCard
                  customerId={depth.id}
                  state={depth.state}
                  accountInvitedAt={depth.accountInvitedAt}
                  email={depth.email}
                  timeZone={timeZone}
                />
              </>
            )}
            {!redacted && (
              <>
                <CustomerTagsCard
                  customerId={id}
                  initialTags={customer?.tags ?? known?.tags ?? []}
                  initialVersion={customer?.version ?? known?.version ?? 1}
                />
                <CustomerNotesCard
                  customerId={id}
                  initialNote={customer?.note ?? known?.note ?? null}
                  initialVersion={customer?.version ?? known?.version ?? 1}
                />
                <Card title="Payment methods">
                  {paymentMethods.length === 0 ? (
                    <p className="text-xs text-muted">No saved payment methods on file.</p>
                  ) : (
                    <ul className="divide-y divide-line text-[13px]" data-testid="customer-payment-methods">
                      {paymentMethods.map((pm) => (
                        <li key={pm.id} className="flex items-center justify-between gap-2 py-2 first:pt-0 last:pb-0">
                          <div className="min-w-0">
                            <p className="font-medium text-fg">
                              {pm.brand} •••• {pm.last4}
                            </p>
                            <p className="text-xs text-muted">
                              Expires {String(pm.expMonth).padStart(2, "0")}/{pm.expYear} · {pm.provider}
                            </p>
                          </div>
                          <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${pm.revokedAt ? "bg-surface-strong text-muted" : "bg-surface-strong text-fg"}`}>
                            {pm.revokedAt ? "Revoked" : "Active"}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>
              </>
            )}
            <PrivacyActions
              customerId={id}
              principalName={session.principal.name}
              requests={privacyRequests}
              redacted={redacted}
              canManagePrivacy={canManagePrivacy}
              timeZone={timeZone}
            />
          </RecordVersionProvider>
        }
      />
    </Page>
  );
}
