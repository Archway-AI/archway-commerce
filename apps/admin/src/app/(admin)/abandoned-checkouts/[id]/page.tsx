import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Mail } from "lucide-react";
import { PlainBadge } from "../../../../components/badges.tsx";
import { DetailLayout } from "../../../../components/detail.tsx";
import { Page } from "../../../../components/page.tsx";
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
import { longDateTime } from "../../../../lib/relative.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import { CopyCheckoutUrlButton } from "./copy-checkout-url.tsx";
import { AbandonedRecoveryActions } from "./recovery-actions.tsx";
import { AbandonedOpsCard } from "./staff-note-card.tsx";

export const metadata: Metadata = { title: "Abandoned checkout" };
export const dynamic = "force-dynamic";

const card = "rounded-[var(--radius-lg)] border border-line bg-surface p-4";
const cardTitle = "text-[13px] font-semibold text-fg";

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
      secondary={[
        ...(cartRecoveryUrl ? [<CopyCheckoutUrlButton key="copy-url" url={cartRecoveryUrl} />] : []),
        ...(session.principal.role !== "agent"
          ? [{ label: "Create checkout link", action: "checkout_links.create", href: "/checkout-links/new" }]
          : []),
      ]}
      badges={
        <>
          <PlainBadge label={recovery.label} tone={recovery.tone} />
          <PlainBadge label={`Email: ${email.label}`} tone={email.tone} />
          <PlainBadge label={`Session: ${sessionBadge.label}`} tone={sessionBadge.tone} />
          {checkout.blocked && <PlainBadge label="Blocked" tone="critical" />}
          {checkout.archived && <PlainBadge label="Archived" tone="neutral" />}
        </>
      }
      subtitle={`Last activity ${longDateTime(checkout.lastActivityAt, timeZone)}${recovery.detail ? ` · ${recovery.detail}` : ""}`}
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
              <div className="flex items-center justify-between gap-2">
                <h2 id="abandoned-items-heading" className={cardTitle}>
                  Checkout details
                </h2>
                <span className="text-xs text-muted">
                  {checkout.itemCount} {checkout.itemCount === 1 ? "item" : "items"}
                </span>
              </div>
              {checkout.lines.length === 0 ? (
                <p className="mt-3 text-sm text-muted">No line items were captured on this checkout snapshot.</p>
              ) : (
                <div className="mt-3 divide-y divide-line">
                  {checkout.lines.map((line, index) => {
                    const lineMinor = BigInt(line.unitMinor) * BigInt(line.quantity) - BigInt(line.discountMinor || "0");
                    return (
                      <div key={`${line.variantId}-${index}`} className="flex items-start justify-between gap-4 py-2.5 text-sm">
                        <div className="min-w-0">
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
                            <div className="mt-0.5 text-xs text-muted">
                              {[line.variantTitle, line.sku ? `SKU ${line.sku}` : null].filter(Boolean).join(" · ")}
                            </div>
                          )}
                        </div>
                        <div className="shrink-0 text-right tabular-nums">
                          <div className="text-fg">{money(String(lineMinor))}</div>
                          <div className="text-xs text-muted">
                            {money(line.unitMinor)} × {line.quantity}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              <dl className="mt-4 space-y-1.5 border-t border-line pt-3 text-sm">
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-muted">Subtotal</dt>
                  <dd className="tabular-nums text-fg">{money(checkout.subtotalMinor)}</dd>
                </div>
                {BigInt(checkout.discountMinor || "0") > 0n && (
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-muted">
                      Discount{checkout.discountCodes.length > 0 ? ` (${checkout.discountCodes.join(", ")})` : ""}
                    </dt>
                    <dd className="tabular-nums text-fg">−{money(checkout.discountMinor)}</dd>
                  </div>
                )}
                {checkout.shippingMinor !== null && (
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-muted">Shipping</dt>
                    <dd className="tabular-nums text-fg">{money(checkout.shippingMinor)}</dd>
                  </div>
                )}
                {checkout.taxMinor !== null && (
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-muted">Tax</dt>
                    <dd className="tabular-nums text-fg">{money(checkout.taxMinor)}</dd>
                  </div>
                )}
                <div className="flex items-baseline justify-between gap-3 border-t border-line pt-2 font-semibold">
                  <dt className="text-fg">Total</dt>
                  <dd className="tabular-nums text-fg">{money(checkout.totalMinor)}</dd>
                </div>
              </dl>
            </section>

            <section className={card} aria-labelledby="abandoned-recovery-heading">
              <div className="mb-3 flex items-center justify-between gap-2">
                <h2 id="abandoned-recovery-heading" className={cardTitle}>
                  Payment &amp; order recovery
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
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Mail className="size-4 text-muted" aria-hidden />
                  <h2 id="abandoned-email-heading" className={cardTitle}>
                    Recovery email automation
                  </h2>
                </div>
                <PlainBadge label={email.label} tone={email.tone} />
              </div>
              <div className="mt-2 space-y-1.5 text-sm text-muted">
                {checkout.emailStatus === "sent" && checkout.emailDeliveredAt && (
                  <p>Reminder delivered on {longDateTime(checkout.emailDeliveredAt, timeZone)}.</p>
                )}
                {checkout.emailStatus === "scheduled" && checkout.emailQueuedAt && (
                  <p>Reminder queued on {longDateTime(checkout.emailQueuedAt, timeZone)} and awaiting delivery.</p>
                )}
                {checkout.emailStatus === "failed" && (
                  <p className="text-danger">
                    Last reminder delivery failed{checkout.emailLastError ? `: ${checkout.emailLastError}` : "."}
                  </p>
                )}
                {checkout.emailStatus === "not_sent" && (
                  <p>
                    No automated reminder has been queued for this cart yet. Reminders are deduplicated to one per cart
                    when abandoned checkout automation is enabled.
                  </p>
                )}
              </div>
              <div className="mt-3">
                <Link
                  href="/settings/notifications/abandoned_checkout"
                  className="text-xs font-medium text-fg underline underline-offset-2 hover:text-muted"
                >
                  Edit abandoned checkout email template
                </Link>
              </div>
            </section>
          </div>
        }
        aside={
          <div className="space-y-4">
            <AbandonedOpsCard
              checkoutId={checkout.id}
              initialNote={checkout.staffNote ?? null}
              initialArchived={Boolean(checkout.archived)}
              principalRole={session.principal.role}
              principalKind={session.principal.kind}
            />

            <section className={card} aria-labelledby="abandoned-customer-heading">
              <h2 id="abandoned-customer-heading" className={cardTitle}>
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
                <h2 id="abandoned-address-heading" className={cardTitle}>
                  Delivery address
                </h2>
                <address className="mt-2 not-italic text-sm text-muted">
                  {addressLines.map((line, i) => (
                    <div key={i}>{line}</div>
                  ))}
                </address>
              </section>
            )}

            <section className={card} aria-labelledby="abandoned-meta-heading">
              <h2 id="abandoned-meta-heading" className={cardTitle}>
                Session timeline
              </h2>
              <dl className="mt-2 space-y-2 text-xs">
                <div>
                  <dt className="text-muted">Started</dt>
                  <dd className="text-fg">{longDateTime(checkout.createdAt, timeZone)}</dd>
                </div>
                <div>
                  <dt className="text-muted">Last activity</dt>
                  <dd className="text-fg">{longDateTime(checkout.lastActivityAt, timeZone)}</dd>
                </div>
                <div>
                  <dt className="text-muted">Hold expires</dt>
                  <dd className="text-fg">{longDateTime(checkout.expiresAt, timeZone)}</dd>
                </div>
                <div>
                  <dt className="text-muted">Cart ID</dt>
                  <dd className="break-all font-mono text-[11px] text-fg">{checkout.cartId}</dd>
                </div>
                {checkout.stripeSessionId && (
                  <div>
                    <dt className="text-muted">Payment session</dt>
                    <dd className="break-all font-mono text-[11px] text-fg">{checkout.stripeSessionId}</dd>
                  </div>
                )}
                {cartRecoveryUrl && (
                  <div>
                    <dt className="text-muted">Storefront cart URL</dt>
                    <dd className="mt-0.5">
                      <CopyCheckoutUrlButton url={cartRecoveryUrl} compact />
                    </dd>
                  </div>
                )}
              </dl>
              {checkout.note && (
                <div className="mt-3 border-t border-line pt-2 text-xs">
                  <div className="text-muted">Cart note</div>
                  <p className="mt-1 whitespace-pre-wrap text-fg">{checkout.note}</p>
                </div>
              )}
            </section>
          </div>
        }
      />
    </Page>
  );
}
