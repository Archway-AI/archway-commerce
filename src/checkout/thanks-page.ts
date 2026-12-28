// The pages a shopper sees after paying: the thank-you page (order confirmation and summary before optional signup) and
// the "confirming your payment" page that stands in for it until the order exists. Server-rendered HTML, one stylesheet, and a script only where
// noted (the analytics hook on a paid order's page, the loader on the pending page).
import { addressLines } from "../orders/address.ts";
import type { MailingAddress } from "../orders/address.ts";
import { displayOrderName } from "../orders/name.ts";
import { describePaymentMethod } from "./payment-method.ts";
import type { PaymentMethod } from "./payment-method.ts";
import { ASSET_PATH, esc, formatMoney, page, summaryHtml, warningIcon } from "./pages.ts";
import { subtractMinor, sumMinor } from "../money/money.ts";
import type { Brand } from "./pages.ts";
import type { AnalyticsCheckout } from "./analytics-data.ts";
import type { LineAttribute } from "../line-attributes.ts";
import type { PagePixels } from "../pixels/custom.ts";

export type ThanksOrder = {
  number: number;
  displayName?: string | null;
  /** Null for an order whose paid session carried no email (db/0033). */
  email: string | null;
  phone?: string | null;
  currency: string;
  subtotalMinor: bigint;
  discountMinor: bigint;
  shippingMinor: bigint;
  taxesIncluded?: boolean;
  taxMinor: bigint;
  tipMinor?: bigint;
  totalMinor: bigint;
  financialStatus: string;
  /** `cancelled` once the order was ended (a failed payment, or a held order marked refunded). */
  status: string;
  /** The money records: what the order took and what has gone back. */
  capturedMinor: bigint;
  refundedMinor: bigint;
  /** A refund of this order is in flight at Stripe: its success is told to the shopper by email. Read only for a cancelled order. */
  refundPending?: boolean;
  /** Set while a person has to look at the payment before the order is confirmed. */
  holdReason?: string | null;
  /** Null when none was collected. */
  shippingAddress?: MailingAddress | null;
  billingAddress?: MailingAddress | null;
  /** `{ title, amountMinor }` of the rate the shopper chose. */
  shippingMethod?: unknown;
  paymentMethod?: PaymentMethod | null;
  /** The gift cards that paid part or all of `capturedMinor`, each with what it paid. The rest went through Stripe. */
  giftCards?: { lastCharacters: string; amountMinor: bigint }[];
  /** Store credit redeemed toward this order. */
  storeCreditMinor?: bigint;
  /** Gift cards this order bought (gift card products): the code is shown to the buyer here once the order is paid. */
  purchasedGiftCards?: { code: string; amountMinor: bigint }[];
  discountCodes?: string[];
  /** Signed download links of the order's digital files (src/digital/store.ts buyerLinks); empty or absent when it owes none. */
  downloads?: { filename: string; byteSize: number; url: string; remaining: number | null; expiresAt: string | null }[];
  lines: { title: string; variantTitle: string; quantity: number; unitPriceMinor: bigint; discountMinor: bigint; imageUrl?: string | null; imageAlt?: string | null; attributes?: LineAttribute[] }[];
};

export type ThanksContext = {
  storefrontUrl: string;
  shopName?: string | null;
  /** The shop's logo (src/checkout/checkout-page.ts shopBrand); the header shows the name when there is none. */
  logoUrl?: string | null;
  analytics?: AnalyticsCheckout;
  /** True only when a confirmation email will really go to the order's address (see wouldSendTo). Otherwise the page just shows the address. */
  emailOnItsWay?: boolean;
  /** Where "Contact us" goes: a `mailto:` of the shop's address, or the shop's contact page. Null when the shop has set neither. */
  contact?: string | null;
  receiptUrl?: string;
  /** ARCHWAY_DEV_ASSUME_CONSENT off a live deployment (src/ops/deployment.ts): the tracker assumes consent while no consent signal exists. */
  assumeConsent?: boolean;
  /** The shop's checkout theme as one style element (src/checkout/theme.ts themeRender); empty for the default look. */
  themeStyle?: string;
  blocks?: import("./block-page.ts").BlockPage;
  /** privacy.defaultConsentMode; only opt_out is written on the page (data-consent-mode). */
  consentMode?: "opt_in" | "opt_out";
  /** The shop's connected custom pixels (src/pixels/store.ts pagePixelsFor), only beside analytics; null or absent leaves the page unchanged. */
  pixels?: PagePixels | null;
};

/**
 * The first lines of the page, from the order's money records only. A sentence says "charged" only when money was captured, and then
 * only for an order that is not held, not cancelled and not refunded in full: while the payment is processing, or a person is checking
 * it, or it captured nothing, the page claims no payment, and it never says "not charged" of an order that took money.
 * Every state names the order number.
 */
export function thanksLead(order: ThanksOrder): string {
  const n = `<strong id="order-number">${esc(displayOrderName(order))}</strong>`;
  const m = (minor: bigint) => esc(formatMoney(minor, order.currency));
  const email = order.email ? esc(order.email) : "the address on your order";
  const { capturedMinor: captured, refundedMinor: refunded } = order;
  if (captured > 0n && refunded >= captured) return `Order ${n} was refunded. Your payment of ${m(captured)} was returned.`;
  if (order.status === "cancelled") {
    // Money was taken and is not all back. Promise a return and an email only while a refund is in flight (its success sends the email). When the
    // refunds failed (the bank sent one back, say) nothing is on its way and nothing will be sent, so the shopper is told to ask.
    if (order.refundPending) return `Order ${n} was cancelled. Your payment of ${m(captured)} is being returned, and we will email you at ${email} when it is.`;
    const back = refunded > 0n ? `${m(refunded)} of your payment of ${m(captured)} was returned. The rest, ${m(captured - refunded)}, has not been returned: the refund did not go through.` : `Your payment of ${m(captured)} has not been returned: the refund did not go through.`;
    return `Order ${n} was cancelled. ${back} Please contact the shop and quote this order number.`;
  }
  if (order.holdReason) {
    return captured > 0n
      ? `Order ${n} is under review, so it is not confirmed yet. We will email you at ${email} when the review is done.`
      : `Order ${n} is under review, so it is not confirmed yet. We have not confirmed a payment for it. We will email you at ${email} when we have.`;
  }
  if (order.financialStatus === "pending") return `Order ${n} is received. Your payment is processing: your bank has not confirmed it yet. We will email you at ${email} when it is.`;
  if (captured > 0n) {
    return `Order ${n} is confirmed. Your payment of ${m(captured)} was charged${refunded > 0n ? `, and ${m(refunded)} of it was refunded` : ""}.`;
  }
  return order.financialStatus === "paid" ? `Order ${n} is confirmed. No payment was due.` : `Order ${n} is received.`;
}

/** What the order is, for the title of the box under the heading. Follows the same records as `thanksLead`, in the same order. */
export function thanksStage(order: ThanksOrder): "refunded" | "cancelled" | "review" | "processing" | "confirmed" | "received" {
  const { capturedMinor: captured, refundedMinor: refunded } = order;
  if (captured > 0n && refunded >= captured) return "refunded";
  if (order.status === "cancelled") return "cancelled";
  if (order.holdReason) return "review";
  if (order.financialStatus === "pending") return "processing";
  return captured > 0n || order.financialStatus === "paid" ? "confirmed" : "received";
}

const STAGE_TITLE = {
  refunded: "Your order was refunded",
  cancelled: "Your order was cancelled",
  review: "Your order is under review",
  processing: "Your payment is processing",
  confirmed: "Your order is confirmed",
  received: "Your order is received",
} as const;

// ---- addresses ----------------------------------------------------------------------------------

/** The state is compared only when both sides have one: the billing address Stripe keeps may lack it. */
function sameAddress(a: MailingAddress | null | undefined, b: MailingAddress | null | undefined): boolean {
  if (!a || !b) return false;
  const norm = (v?: string | null) => (v ?? "").trim().toLowerCase();
  const fields = ["address1", "address2", "city", "zip", "countryCode"] as const;
  if (fields.some((f) => norm(a[f]) !== norm(b[f]))) return false;
  if (a.provinceCode && b.provinceCode && norm(a.provinceCode) !== norm(b.provinceCode)) return false;
  return !(a.name && b.name) || norm(a.name) === norm(b.name);
}

const lines = (values: string[]) => values.map(esc).join("<br>");

/** The shopper's first word of the name they gave for delivery, else for billing. Null when there is none. */
function firstName(order: ThanksOrder): string | null {
  for (const a of [order.shippingAddress, order.billingAddress]) {
    const first = a?.firstName?.trim();
    if (first) return first;
  }
  return null;
}

// ---- the thank-you page -------------------------------------------------------------------------

function detailsHtml(order: ThanksOrder, stage: ReturnType<typeof thanksStage>): string {
  const m = (minor: bigint) => esc(formatMoney(minor, order.currency));
  const row = (label: string, value: string, cls = "") => `<div${cls ? ` class="${cls}"` : ""}><dt>${label}</dt><dd>${value}</dd></div>`;
  // The contact row spans both columns on a wide screen (checkout.css), so an ordinary email is not broken across lines.
  const rows = [row("Contact information", lines([...(order.email ? [order.email] : []), ...(order.phone ? [order.phone] : [])]), "contact")];
  const shipTo = addressLines(order.shippingAddress);
  if (shipTo.length) rows.push(row("Shipping address", lines(shipTo)));
  const method = order.shippingMethod as { title?: string; amountMinor?: string } | null | undefined;
  if (method?.title) {
    const amount = method.amountMinor;
    const cost = amount && /^\d+$/.test(amount) ? (BigInt(amount) === 0n ? "Free" : m(BigInt(amount))) : "Not known";
    rows.push(row("Shipping method", `${esc(method.title)} &middot; ${cost}`));
  }
  // The payment: each tender, what it was made with when we know, and what it took. Nothing is said of money that was not taken.
  const gifts = order.giftCards ?? [];
  const storeCredit = order.storeCreditMinor ?? 0n;
  const charged = subtractMinor(order.capturedMinor, sumMinor([...gifts.map((g) => g.amountMinor), storeCredit]));
  const tenders = gifts.map((g) => `Gift card ending in ${esc(g.lastCharacters)} &middot; ${m(g.amountMinor)}`);
  if (storeCredit > 0n) tenders.push(`Store credit &middot; ${m(storeCredit)}`);
  if (charged > 0n || order.paymentMethod) {
    const how = order.paymentMethod ? esc(describePaymentMethod(order.paymentMethod)) : "";
    tenders.push([how, charged > 0n ? m(charged) : ""].filter(Boolean).join(" &middot; "));
  }
  if (tenders.length) {
    const amountLabel = stage === "confirmed" ? "Amount charged" : "Amount";
    rows.push(row(order.paymentMethod || gifts.length || storeCredit ? "Payment method" : amountLabel, tenders.join("<br>")));
  }
  const bought = order.purchasedGiftCards ?? [];
  if (bought.length) rows.push(row("Gift cards you bought", bought.map((g) => `<code>${esc(g.code)}</code> &middot; ${m(g.amountMinor)}`).join("<br>")));
  const billTo = addressLines(order.billingAddress);
  if (billTo.length) rows.push(row("Billing address", sameAddress(order.shippingAddress, order.billingAddress) ? "Same as shipping address" : lines(billTo)));
  return `<dl class="details">${rows.join("")}</dl>`;
}

/** The buyer's downloads: one link per file, with what is left of its cap and when it lapses. Shared by the thank-you and order status pages. */
export function downloadsHtml(downloads: ThanksOrder["downloads"], id = "downloads-h"): string {
  if (!downloads?.length) return "";
  const size = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
  const items = downloads.map((d) => `<li data-testid="download"><a href="${esc(d.url)}" rel="nofollow noopener" download>${esc(d.filename)}</a> <span class="muted">(${size(d.byteSize)}${d.remaining === null ? "" : `, ${d.remaining} download${d.remaining === 1 ? "" : "s"} left`}${d.expiresAt ? `, available until ${esc(d.expiresAt.slice(0, 10))}` : ""})</span></li>`);
  return `<section class="box" aria-labelledby="${id}"><h2 id="${id}">Your downloads</h2><ul class="plain-list" data-testid="downloads">${items.join("")}</ul></section>`;
}

export function thanksPage(order: ThanksOrder, ctx: ThanksContext): string {
  const stage = thanksStage(order);
  const name = firstName(order);
  const signup = stage === "confirmed" && ctx.blocks?.html.thank_you_after_details?.includes(" data-sms=");
  const total = esc(formatMoney(order.totalMinor, order.currency));
  const summary = summaryHtml({
    currency: order.currency,
    lines: order.lines.map((l) => ({ title: l.title, variantTitle: l.variantTitle, quantity: l.quantity, lineMinor: l.unitPriceMinor * BigInt(l.quantity), imageUrl: l.imageUrl, imageAlt: l.imageAlt ?? l.title, attributes: l.attributes })),
    subtotalMinor: order.subtotalMinor, discountMinor: order.discountMinor, discountCodes: order.discountCodes, shippingMinor: order.shippingMinor, taxesIncluded: order.taxesIncluded, taxMinor: order.taxMinor, storeCreditMinor: order.storeCreditMinor, tipMinor: order.tipMinor, totalMinor: order.totalMinor,
  }).replace(' id="order-total" data-total', ' id="order-total"');
  // Only a confirmed order is mailed a confirmation, and only when this server really sends mail to that address.
  const mail = stage === "confirmed"
    ? `<p>${!order.email ? "" : ctx.emailOnItsWay ? `A confirmation email is on its way to <strong>${esc(order.email)}</strong>.` : `Order email: ${esc(order.email)}`}</p>`
    : "";
  const help = ctx.contact
    ? `Need help? <a href="${esc(ctx.contact)}">Contact us</a>`
    : `Need help? Contact the shop and quote order ${esc(displayOrderName(order))}.`;
  const pixels = ctx.analytics && ctx.pixels?.pixels.length ? ctx.pixels : null;
  const analytics = ctx.blocks?.events.length ? { ...ctx.analytics, blockPlacements: ctx.blocks.events } : ctx.analytics;
  const afterDetails = ctx.blocks?.html.thank_you_after_details ?? "";
  const body = `<div class="layout thanks" id="thanks-root"${ctx.analytics ? ` data-analytics="${esc(JSON.stringify(analytics))}" data-email="${esc(order.email ?? "")}"${ctx.assumeConsent ? ` data-assume-consent="1"` : ""}${ctx.consentMode === "opt_out" ? ` data-consent-mode="opt_out"` : ""}${pixels ? ` data-pixels="${esc(JSON.stringify(pixels))}"` : ""}` : ""}>
<main id="main" class="form-col"><div class="thanks-col">
${signup ? `<h1>Thank you for your order</h1>
<section class="box"><h2>Order ${esc(displayOrderName(order))}</h2><dl class="totals">
<div><dt>Payment</dt><dd class="confirmed">Confirmed</dd></div><div><dt>Total</dt><dd>${total}</dd></div></dl>
<p class="hint">${thanksLead(order)}</p>${mail}</section>${afterDetails}` : `<section class="box receipt-status" aria-labelledby="status-h">
<h1>${name ? `Thank you, ${esc(name)}!` : "Thank you!"}</h1>
<h2 id="status-h">${STAGE_TITLE[stage]}</h2>
<p>Confirmation ${esc(displayOrderName(order))}</p><p class="lead">${thanksLead(order)}</p>${mail}</section>`}
<aside class="summary" data-archway-slot="order-summary" aria-label="Order summary">
${signup ? "" : `<input type="checkbox" id="summary-check" checked class="summary-check sr-only"><label for="summary-check" class="summary-toggle"><span class="toggle-label"><span class="when-closed">Show order summary</span><span class="when-open">Hide order summary</span></span><strong>${total}</strong></label>`}
<div class="summary-body"><h2${signup ? ' class="sr-only"' : ""}>Order summary</h2>${summary}</div>
</aside>
<section class="box" aria-labelledby="details-h"><h2 id="details-h">Order details</h2>${detailsHtml(order, stage)}${ctx.receiptUrl ? `<p><a href="${esc(ctx.receiptUrl)}">Print receipt</a></p>` : ""}</section>${downloadsHtml(order.downloads)}${signup ? "" : afterDetails}
<div class="thanks-foot"><p class="help">${help}</p><a class="button ${signup ? "secondary" : "primary"}" href="${esc(ctx.storefrontUrl)}">Continue shopping</a></div>
</div></main>

</div>`;
  return page(`Order ${displayOrderName(order)}`, body, {
    shopName: ctx.shopName, logoUrl: ctx.logoUrl, homeUrl: ctx.storefrontUrl, shopNavigation: signup ? "guest" : undefined, bodyClass: "checkout",
    // pixels.js first: module scripts run in order, so its listener is there for the event thanks.js sends as it starts.
    head: `${pixels ? `<script type="module" src="${ASSET_PATH}/pixels.js"></script>` : ""}${ctx.analytics || ctx.blocks?.interactive ? `<script type="module" src="${ASSET_PATH}/thanks.js"></script>` : ""}${ctx.themeStyle ?? ""}${ctx.blocks?.style ?? ""}`,
  });
}

// ---- while the order does not exist yet ---------------------------------------------------------

/** What a shopper is told while the order does not exist yet. Each wording is only used for the Stripe state it describes. */
type PollKind = "paid" | "processing" | "unknown";
export type PendingKind = PollKind | "confirming";
export const PENDING: Record<PollKind, { title: string; text: string }> = {
  paid: { title: "Confirming your payment", text: "Your payment went through and we are creating your order." },
  processing: { title: "Your payment is processing", text: "Your bank has not confirmed the payment yet. We will create your order when it does." },
  unknown: { title: "Checking your payment", text: "We are waiting for confirmation of your payment. If you have just paid, this page will update in a moment." },
};
/**
 * What the loader says when it stops asking (about a minute). It never says more than the last answer allows.
 * pending.js carries a copy of both tables, for the changes of wording it makes in the page; thanks-page.test.ts fails when the two differ.
 */
export const GAVE_UP: Record<PollKind, { title: string; text: string }> = {
  paid: { title: "Your order is taking longer than usual", text: "Your payment went through, but we have not finished creating your order. You do not need to pay again. Reload this page in a minute." },
  processing: { title: "Your payment is processing", text: "Your bank has not confirmed the payment yet. We will create your order when it does. You can close this page and reload it later." },
  unknown: { title: "We could not check your payment", text: "We could not check your payment, so we cannot say that it went through. Reload this page to try again." },
};

const PAGE_COPY = {
  ...PENDING,
  confirming: { title: "Confirming your payment", text: PENDING.unknown.text },
};

/**
 * Stands in for the thank-you page while the order does not exist yet. The loader (pending.js) asks /orders/status and swaps the thank-you page
 * in; without scripts the page keeps its honest text and a link that reloads it.
 */
export const pendingPage = (storefrontUrl: string, brand: Brand, kind: PendingKind, sessionId: string, cartUrl = `${storefrontUrl}/cart`, themeStyle = "") => page(PAGE_COPY[kind].title,
  `<main id="main" class="narrow"><div class="card" id="pending-root" data-session-id="${esc(sessionId)}">
<h1>${kind === "confirming" ? "Confirm your payment" : "Payment status"}</h1>
<div class="shop-alert">${kind === "processing" ? "" : warningIcon}<strong id="pending-title">${esc(PAGE_COPY[kind].title)}</strong>
<a class="button" href="?${/^[a-f0-9]{64}$/.test(sessionId) ? "checkout_handle" : "session_id"}=${esc(encodeURIComponent(sessionId))}">Check again</a></div>
<p id="pending-text" role="status">${esc(PAGE_COPY[kind].text)}</p>
${kind === "paid" ? `<dl class="totals"><div><dt>Status</dt><dd id="pending-status">Paid</dd></div></dl>` : ""}
<p id="pending-auto" class="hint" hidden>This page updates by itself.</p>
${kind === "paid" ? "" : `<section class="box"><h2>Items</h2><p>Not known</p></section>
<section class="box"><h2>Payment</h2><dl class="totals"><div><dt>Amount</dt><dd>Not known</dd></div>
<div><dt>Status</dt><dd id="pending-status">Awaiting confirmation</dd></div></dl></section>`}
<p id="pending-cart"${kind === "confirming" || kind === "unknown" ? "" : " hidden"}><a href="${esc(cartUrl)}">Return to cart</a></p>
<p><a href="${esc(storefrontUrl)}">Continue shopping</a></p></div></main>`,
  { ...brand, homeUrl: storefrontUrl, shopNavigation: "guest", head: `<script type="module" src="${ASSET_PATH}/pending.js"></script>${themeStyle}` });
