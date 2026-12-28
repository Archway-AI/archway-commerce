import { Disclosure } from "@archwayai/ui/ui";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PlainBadge } from "../../../../components/badges.tsx";
import { DetailLayout } from "../../../../components/detail.tsx";
import { BUTTON_OUTLINE, Page } from "../../../../components/page.tsx";
import {
  buildRecoveryCartUrl,
  checkoutStatusMeta,
  emailStatusMeta,
  recoveryStatusMeta,
} from "../../../../lib/abandoned-checkouts.ts";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { AbandonedCheckoutDetailResponse } from "../../../../lib/engine-types.ts";
import { formatMoney } from "../../../../lib/format.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { shortDateTime } from "../../../../lib/relative.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import { AbandonedRecoveryActions } from "./recovery-actions.tsx";
import { AbandonedOpsCard } from "./staff-note-card.tsx";

export const metadata: Metadata = { title: "Abandoned checkout" };
export const dynamic = "force-dynamic";

const card = "rounded-[var(--radius-lg)] border border-line bg-[var(--ds-card)] p-4";
const cardTitle = "text-sm font-medium text-fg";
const heading = "-mx-4 -mt-4 flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3";

function formatAddressLines(address: Record<string, unknown> | null): string[] {
  if (!address) return [];
  const fields = [
    [address.firstName, address.lastName].filter((x) => typeof x === "string" && x.trim()).join(" "),
    typeof address.address1 === "string" ? address.address1 : typeof address.line1 === "string" ? address.line1 : "",
    typeof address.address2 === "string" ? address.address2 : typeof address.line2 === "string" ? address.line2 : "",
    [address.city, address.province ?? address.state, address.zip ?? address.postalCode]
      .filter((x) => typeof x === "string" && x.trim())
      .join(", "),
    typeof address.country === "string" ? address.country : "",
  ];
  return fields.filter((line) => line.trim().length > 0);
}

export default async function AbandonedCheckoutDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const session = await requireServerSession();
  const { id } = await params;

  const [res, timeZone, domainsRes] = await Promise.all([
    engineOrgFetch<AbandonedCheckoutDetailResponse>(session, `/abandoned-checkouts/${encodeURIComponent(id)}`),
    getShopTimezone(session),
    engineOrgFetch<{ primary: string | null }>(session, "/domains?view=summary"),
  ]);

  if (!res.ok && res.status === 404) notFound();
  if (!res.ok) {
    return (
      <Page
        title="Abandoned checkout"
        breadcrumb={[{ label: "Abandoned checkouts", href: "/abandoned-checkouts" }]}
      >
        <div role="alert" className="banner banner-err">
          Could not load this abandoned checkout. {res.error}
        </div>
      </Page>
    );
  }

  const checkout = res.data.abandonedCheckout;
  const recovery = recoveryStatusMeta(checkout.recoveryStatus, checkout.recoveredVia);
  const email = emailStatusMeta(checkout.emailStatus);
  const sessionBadge = checkoutStatusMeta(checkout.checkoutStatus);
  const addressLines = formatAddressLines(checkout.deliveryAddress);
  const money = (minor: string) => formatMoney(minor, checkout.currency);
  const cartRecoveryUrl = buildRecoveryCartUrl(domainsRes.ok ? domainsRes.data.primary : null, checkout.checkoutNumber);

  return (
    <Page
      title={`Checkout ${checkout.checkoutNumber}`}
      breadcrumb={[{ label: "Abandoned checkouts", href: "/abandoned-checkouts" }]}
      badges={
        <span className="inline-flex flex-wrap items-center gap-2 lg:min-w-max">
          {!checkout.archived && <PlainBadge label={recovery.label} tone={recovery.tone} />}

          {checkout.blocked && <PlainBadge label="Blocked" tone="critical" />}
          {checkout.archived && <PlainBadge label="Archived" tone="neutral" />}
        </span>
      }
      subtitle={recovery.detail ?? undefined}
    >
      <DetailLayout
        main={
          <div className="space-y-4">
            {checkout.blocked && (
              <div role="status" className="banner banner-warn">
                <strong>Blocked:</strong>{" "}
                {checkout.blockedReason ?? "Recovery email delivery failed or this checkout was flagged as blocked."}
              </div>
            )}
            <section className={card} aria-labelledby="abandoned-items-heading">
              <h2 id="abandoned-items-heading" className={`${heading} ${cardTitle}`}>Checkout details</h2>
              {checkout.lines.length === 0 ? (
                <p className="mt-3 text-sm text-muted">No line items were captured on this checkout snapshot.</p>
              ) : (
                <div className="-mx-4">
                  <div className="min-w-0 max-w-full overflow-x-auto">
                    <table className="w-full text-left text-sm">
                      <thead className="text-[13px] text-muted [&_th]:font-normal">
                        <tr>
                          <th scope="col" className="px-4 py-2">Product</th>
                          <th scope="col" className="text-right">Quantity</th>
                          <th scope="col" className="px-4 text-right">Total</th>
                        </tr>
                      </thead>
                      <tbody>
                        {checkout.lines.map((line, index) => {
                          const lineMinor = BigInt(line.unitMinor) * BigInt(line.quantity) - BigInt(line.discountMinor || "0");
                          return (
                            <tr key={`${line.variantId}-${index}`} className="border-t border-line">
                              <td className="px-4 py-2.5 wrap-anywhere">
                                <div className="font-medium text-fg">
                                  {line.productId ? (
                                    <Link href={`/products/${line.productId}`} className="hover:underline">
                                      {line.productTitle}
                                    </Link>
                                  ) : (
                                    line.productTitle
                                  )}
                                </div>
                                {(line.variantTitle || line.sku) && (
                                  <div className="mt-0.5 text-[13px] text-muted">
                                    {[line.variantTitle, line.sku ? `SKU ${line.sku}` : null].filter(Boolean).join(" · ")}
                                  </div>
                                )}
                              </td>
                              <td className="text-right tabular-nums">{line.quantity}</td>
                              <td className="px-4 text-right tabular-nums" title={`${money(line.unitMinor)} each`}>{money(String(lineMinor))}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              <dl className="mt-2 space-y-1.5 text-[13px]">
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-[13px] text-muted">Subtotal</dt>
                  <dd className="tabular-nums text-fg">{money(checkout.subtotalMinor)}</dd>
                </div>
                {BigInt(checkout.discountMinor || "0") > 0n && (
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-[13px] text-muted">
                      Discount{checkout.discountCodes.length > 0 ? ` (${checkout.discountCodes.join(", ")})` : ""}
                    </dt>
                    <dd className="tabular-nums text-fg">−{money(checkout.discountMinor)}</dd>
                  </div>
                )}
                {checkout.shippingMinor !== null && (
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-[13px] text-muted">Shipping</dt>
                    <dd className="tabular-nums text-fg">{money(checkout.shippingMinor)}</dd>
                  </div>
                )}
                {checkout.taxMinor !== null && (
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-[13px] text-muted">Tax</dt>
                    <dd className="tabular-nums text-fg">{money(checkout.taxMinor)}</dd>
                  </div>
                )}
                <div className="flex items-baseline justify-between gap-3 pt-2 text-sm font-medium">
                  <dt className="text-fg">Total</dt>
                  <dd className="tabular-nums text-fg">{money(checkout.totalMinor)}</dd>
                </div>
              </dl>
            </section>

            <section className={card} aria-labelledby="abandoned-recovery-heading">
              <div className={`${heading} mb-3`}>
                <h2 id="abandoned-recovery-heading" className={cardTitle}>
                  Recover order from payment
                </h2>
                {checkout.recoveryAttempts > 0 && (
                  <span className="text-[13px] text-muted">
                    {checkout.recoveryAttempts} prior recovery {checkout.recoveryAttempts === 1 ? "attempt" : "attempts"}
                  </span>
                )}
              </div>
              <AbandonedRecoveryActions
                checkoutId={checkout.id}
                canRecoverPayment={checkout.canRecoverPayment}
                hasStripeSession={checkout.hasStripeSession}
                recoveredOrderNumber={checkout.recoveredOrder?.number ?? null}
                principalRole={session.principal.role}
                principalKind={session.principal.kind}
              />
            </section>

            <section className={card} aria-labelledby="abandoned-email-heading">
              <div className={heading}>
                <h2 id="abandoned-email-heading" className={cardTitle}>Reminder email</h2>
                <PlainBadge label={email.label} tone={email.tone} />
              </div>
              <div className="mt-3 flex flex-wrap justify-between gap-2 text-[13px] text-muted">
                <p>One reminder for each cart</p>
                {checkout.emailStatus === "sent" && checkout.emailDeliveredAt && (
                  <p>Reminder delivered on {shortDateTime(checkout.emailDeliveredAt, timeZone)}.</p>
                )}
                {checkout.emailStatus === "scheduled" && checkout.emailQueuedAt && (
                  <p>Queued {shortDateTime(checkout.emailQueuedAt, timeZone)} · Awaiting delivery</p>
                )}
                {checkout.emailStatus === "failed" && (
                  <p className="text-danger">
                    Last reminder delivery failed{checkout.emailLastError ? `: ${checkout.emailLastError}` : "."}
                  </p>
                )}
                {checkout.emailStatus === "not_sent" && (
                  <p>
                    No reminder queued yet.
                  </p>
                )}
              </div>
              <div className="mt-3">
                <Link
                  href="/settings/notifications/abandoned_checkout"
                  className={BUTTON_OUTLINE}
                >
                  Edit reminder email
                </Link>
              </div>
            </section>
            <AbandonedOpsCard
              orderNumber={checkout.recoveredOrder?.number ?? null}
              cartRecoveryUrl={cartRecoveryUrl}
              checkoutId={checkout.id}
              initialNote={checkout.staffNote ?? null}
              initialArchived={Boolean(checkout.archived)}
              principalRole={session.principal.role}
              principalKind={session.principal.kind}
            />
          </div>
        }
        aside={
          <div className="space-y-4">


            <section className={card} aria-labelledby="abandoned-customer-heading">
              <h2 id="abandoned-customer-heading" className={`${heading} ${cardTitle}`}>
                Customer
              </h2>
              <div className="mt-2 space-y-1 text-sm">
                {checkout.customerRedacted ? (
                  <p className="text-muted">Customer personal data has been erased and suppressed from reminders.</p>
                ) : (
                  <>
                    {checkout.customerName && (
                      <div className="font-medium text-fg">
                        {checkout.customerId ? (
                          <Link href={`/customers/${checkout.customerId}`} className="hover:underline">
                            {checkout.customerName}
                          </Link>
                        ) : (
                          checkout.customerName
                        )}
                      </div>
                    )}
                    <div className="text-muted">
                      {checkout.buyerEmail ?? "No email address recorded"}
                    </div>
                    {checkout.buyerPhone && <div className="text-muted">{checkout.buyerPhone}</div>}
                    {checkout.buyerCountry && <div className="text-[13px] text-muted">Country: {checkout.buyerCountry}</div>}
                  </>
                )}
              </div>
            </section>

            {addressLines.length > 0 && (
              <section className={card} aria-labelledby="abandoned-address-heading">
                <h2 id="abandoned-address-heading" className={`${heading} ${cardTitle}`}>
                  Delivery address
                </h2>
                <address className="mt-3 space-y-1.5 not-italic text-sm">
                  {addressLines.map((line, i) => (
                    <div key={i}>{line}</div>
                  ))}
                </address>
              </section>
            )}

            <section className={card} aria-labelledby="abandoned-meta-heading">
              <h2 id="abandoned-meta-heading" className={`${heading} ${cardTitle}`}>
                Session
              </h2>
              <dl className="mt-3 space-y-2 text-[13px] [&>div]:flex [&>div]:justify-between [&>div]:gap-2 [&_dd]:text-right">
                <div>
                  <dt className="text-[13px] text-muted">Status</dt>
                  <dd><PlainBadge label={sessionBadge.label} tone={sessionBadge.tone} /></dd>
                </div>
                <div>
                  <dt className="text-[13px] text-muted">Started</dt>
                  <dd className="text-fg">{shortDateTime(checkout.createdAt, timeZone)}</dd>
                </div>
                <div>
                  <dt className="text-[13px] text-muted">Last activity</dt>
                  <dd className="text-fg">{shortDateTime(checkout.lastActivityAt, timeZone)}</dd>
                </div>
                <div>
                  <dt className="text-[13px] text-muted">Hold expires</dt>
                  <dd className="text-fg">{shortDateTime(checkout.expiresAt, timeZone)}</dd>
                </div>
              </dl>
              {checkout.note && (
                <div className="mt-3 border-t border-line pt-2 text-xs">
                  <div className="text-muted">Cart note</div>
                  <p className="mt-1 whitespace-pre-wrap text-fg">{checkout.note}</p>
                </div>
              )}
            </section>
            <section className={card}>
              <h2 className={`${heading} ${cardTitle}`}>For developers</h2>
              <Disclosure className="mt-3 text-xs" summary="Cart ID, payment session">
                <dl className="mt-2 space-y-2">
                <div>
                  <dt className="text-[13px] text-muted">Cart ID</dt>
                  <dd className="break-all font-mono text-[11px] text-fg">{checkout.cartId}</dd>
                </div>
                {checkout.stripeSessionId && (
                  <div>
                    <dt className="text-[13px] text-muted">Payment session</dt>
                    <dd className="break-all font-mono text-[11px] text-fg">{checkout.stripeSessionId}</dd>
                  </div>
                )}
                </dl>
              </Disclosure>
            </section>
          </div>
        }
      />
    </Page>
  );
}
