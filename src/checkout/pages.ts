// The pages Archway hosts around a checkout: the shared page shell and order summary (the checkout page and the thank-you page, in
// thanks-page.ts, both use them), and the refusal, payment-not-completed and unknown-order pages. Server-rendered HTML with one first-party
// stylesheet and no scripts of their own.
import { decimal } from "../format.ts";
import { escapeHtml } from "../http/html.ts";
import { visibleLineAttributes } from "../line-attributes.ts";
import type { LineAttribute } from "../line-attributes.ts";
import type { CheckoutLayout } from "./theme.ts";
import { assetUrl } from "./asset-names.ts";

export const esc = (value: unknown) => escapeHtml(String(value ?? ""));

const MAX_MONEY_FORMATS = 256;
const moneyFormats = new Map<string, Intl.NumberFormat>();

export function formatMoney(minor: bigint, currency: string): string {
  let format = moneyFormats.get(currency);
  if (!format) {
    format = new Intl.NumberFormat("en", { style: "currency", currency });
    if (moneyFormats.size < MAX_MONEY_FORMATS) moneyFormats.set(currency, format);
  }
  return format.format(Number(decimal(minor, currency)));
}

/** Where this server serves the checkout stylesheet and script. */
export { ASSET_PATH } from "./asset-names.ts";

/** What a page's header shows of the shop: its name, and its logo when it has one the page may show (safeLogoUrl). */
export type Brand = { shopName?: string | null; logoUrl?: string | null };
type Shell = Brand & { homeUrl: string; head?: string; bodyClass?: string; cartUrl?: string; layout?: CheckoutLayout };

/** A logo address a page may show: https, with no user name or password in it. Null for anything else. */
export function safeLogoUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
}

/** The image host a page's policy must allow for the shop's logo, or none. */
export const logoHosts = (logoUrl: string | null | undefined): string[] => {
  const safe = safeLogoUrl(logoUrl);
  return safe ? [new URL(safe).origin] : [];
};

export function siteHeader(shell: Shell): string {
  const name = esc(shell.shopName || "Checkout");
  const logo = safeLogoUrl(shell.logoUrl);
  const inline = shell.layout?.headerLayout === "inline" ? " inline" : "";
  const center = shell.layout?.logoAlignment === "center" ? " center" : "";
  const cart = shell.layout?.cartLinkStyle;
  const link = !shell.cartUrl || cart === "hidden" ? "" : cart === "icon"
    ? `<a class="back bag" href="${esc(shell.cartUrl)}" aria-label="Return to cart"><svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M4 7h16l1 14H3L4 7Z"/><path d="M8 9V6a4 4 0 0 1 8 0v3"/></svg></a>`
    : `<a class="back" href="${esc(shell.cartUrl)}">Return to cart</a>`;
  const brand = logo ? `<img class="logo" src="${esc(logo)}" alt="${name}">` : name;
  return `<header class="site-header${inline}${center}"><a class="brand" href="${esc(shell.homeUrl)}">${brand}</a>${link}</header>`;
}

/** Inline checkout puts the same header inside the two-column layout, above the form. */
export function page(title: string, body: string, shell: Shell): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title>
<link rel="stylesheet" href="${assetUrl("checkout.css")}">${shell.head ?? ""}
</head><body class="${esc(shell.bodyClass ?? "plain")}"><a class="skip" href="#main">Skip to main content</a>
${shell.layout?.headerLayout === "inline" ? "" : siteHeader(shell)}
${body}</body></html>`;
}

/** `cartUrl`: urls.cartUrl (src/checkout/config.ts); the storefront URL's /cart when absent. */
export const refusalPage = (
  message: string,
  storefrontUrl: string,
  brand: Brand = {},
  cartUrl = `${storefrontUrl}/cart`,
  actionLabel = "Back to your cart",
) =>
  page("Checkout unavailable", `<main id="main" class="narrow"><div class="card"><h1>We could not start your checkout</h1><p role="alert">${esc(message)}</p>
<p><a class="button" href="${esc(cartUrl)}">${esc(actionLabel)}</a></p></div></main>`, { ...brand, homeUrl: storefrontUrl });

/** A paid cart's link when its order's page cannot be shown (resolveSession refuses it): the cart is done, and nothing is to be paid again. */
export const paidCartPage = (message: string, storefrontUrl: string, brand: Brand = {}) =>
  page("Order already placed", `<main id="main" class="narrow"><div class="card"><h1>Your order is already placed</h1><p role="status">${esc(message)} Your order confirmation email has its details.</p>
<p><a class="button" href="${esc(storefrontUrl)}">Continue shopping</a></p></div></main>`, { ...brand, homeUrl: storefrontUrl });

export type SummaryLine = { title: string; variantTitle: string; quantity: number; lineMinor: bigint; purchaseLabel?: string; imageUrl?: string | null; imageAlt?: string | null; attributes?: LineAttribute[] };
export type Summary = {
  currency: string;
  lines: SummaryLine[];
  subtotalMinor: bigint;
  discountMinor: bigint;
  discountCodes?: string[];
  giftCardMinor?: bigint;
  storeCreditMinor?: bigint;
  storeCredit?: { availableMinor: bigint; applied: boolean };
  shippingMinor: bigint;
  taxesIncluded?: boolean;
  tipMinor?: bigint;
  taxMinor: bigint;
  totalMinor: bigint;
  /** Optional override for the final total row label (e.g. "Due today" on the zero-due review screen). */
  totalLabel?: string;
  /**
   * The checkout page's own parts (the thank-you page has none of them): the item count beside Subtotal, "Estimated taxes" until the shopper's
   * address is known (checkout.js says "Taxes" once the Session has it), and the discount code box with a Remove button per applied code.
   */
  checkout?: { estimatedTax: boolean; compact?: boolean; subscription?: boolean;
    /** A pre-order's balance, charged later (src/subscriptions/deferred.ts): the total is then what is due today, and this row follows it. */
    deferred?: { remainingMinor: bigint; due: string };
  };
};

const itemCount = (lines: SummaryLine[]) => {
  const n = lines.reduce((sum, l) => sum + l.quantity, 0);
  return `${n} ${n === 1 ? "item" : "items"}`;
};

/** The discount code box (src/checkout/discount.ts answers it; checkout.js posts it). Each applied code has its own Remove button. */
function discountForm(codes: string[], compact?: boolean): string {
  const applied = codes.length
    ? `\n<ul class="codes" aria-label="Applied discount codes">${codes.map((code) => `<li><span class="code">${esc(code)}</span> <button type="button" class="link" data-remove-code="${esc(code)}" aria-label="Remove discount code ${esc(code)}">Remove</button></li>`).join("")}</ul>`
    : "";
  return `<form class="discount-form" id="discount-form" novalidate aria-label="Discount code">
<div class="discount-row"><label for="f-discount" class="sr-only">Discount code</label><input type="text" id="f-discount" name="discountCode" placeholder="Discount code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="255"><button type="submit" class="button secondary" id="discount-apply"${compact ? " disabled" : ""}>Apply</button></div>
<p class="field-error" id="e-discount" role="alert"></p>${applied}
</form>
`;
}

/** The order summary: line items with thumbnail and quantity badge, then the totals. Every text value is escaped here. */
export function summaryHtml(s: Summary): string {
  const m = (v: bigint) => esc(formatMoney(v, s.currency));
  const lines = s.lines.map((l) => {
    const variant = l.variantTitle && l.variantTitle !== "Default Title" ? `<span class="variant">${esc(l.variantTitle)}</span>` : "";
    const props = visibleLineAttributes(l.attributes).map((a) => `<span class="prop">${esc(a.key)}: ${esc(a.value)}</span>`).join("");
    const image = l.imageUrl ? `<img src="${esc(l.imageUrl)}" alt="${esc(l.imageAlt ?? "")}" width="64" height="64" loading="lazy">` : `<span class="noimg" aria-hidden="true"></span>`;
    return `<li class="line"><span class="thumb">${image}<span class="qty"><span class="sr-only">Quantity </span>${l.quantity}</span></span>
<span class="what"><span class="name">${esc(l.title)}</span>${variant}${l.purchaseLabel ? `<span class="prop">${esc(l.purchaseLabel)}</span>` : ""}${props}</span><span class="price">${m(l.lineMinor)}</span></li>`;
  }).join("");
  const codes = s.discountCodes?.length ? ` <span class="code">${s.discountCodes.map(esc).join(", ")}</span>` : "";
  const onCheckout = s.checkout;
  const storeCreditBox = onCheckout && s.storeCredit && s.storeCredit.availableMinor > 0n
    ? `<div class="store-credit-box" id="store-credit-box"><button type="button" class="button secondary" id="store-credit-toggle" data-apply="${s.storeCredit.applied ? "0" : "1"}">${s.storeCredit.applied ? "Remove store credit" : `Apply store credit (${m(s.storeCredit.availableMinor)} available)`}</button><p class="field-error" id="e-store-credit" role="alert"></p></div>\n`
    : "";
  const hasTender = Boolean(s.giftCardMinor || s.storeCreditMinor);
  return `<ul class="lines" aria-label="Items in your order">${lines}</ul>
${onCheckout ? discountForm(s.discountCodes ?? [], onCheckout.compact) : ""}${storeCreditBox}<dl class="totals">
<div><dt>Subtotal${onCheckout ? ` &middot; ${itemCount(s.lines)}` : ""}</dt><dd>${m(s.subtotalMinor)}</dd></div>
${s.discountMinor > 0n ? `<div class="discount"><dt>Discount${codes}</dt><dd>&minus;${m(s.discountMinor)}</dd></div>` : ""}
<div><dt>Shipping</dt><dd data-row="shipping">${m(s.shippingMinor)}</dd></div>
<div><dt${onCheckout ? ` data-label="tax"` : ""}>${s.taxesIncluded ? "Included tax" : onCheckout?.estimatedTax ? "Estimated taxes" : "Taxes"}</dt><dd data-row="tax">${m(s.taxMinor)}</dd></div>
${s.giftCardMinor ? `<div><dt>Gift cards</dt><dd>&minus;${m(s.giftCardMinor)}</dd></div>` : ""}
${s.storeCreditMinor ? `<div><dt>Store credit</dt><dd>&minus;${m(s.storeCreditMinor)}</dd></div>\n` : ""}${s.tipMinor ? `<div><dt>Tip</dt><dd>${m(s.tipMinor)}</dd></div>` : ""}<div class="grand"><dt>${s.totalLabel ? esc(s.totalLabel) : onCheckout?.subscription || onCheckout?.deferred ? "Due today" : hasTender ? "Amount due" : "Total"}</dt><dd><span class="cur">${esc(s.currency)}</span> <strong id="order-total" data-total>${m(s.totalMinor)}</strong></dd></div>
${onCheckout?.deferred ? `<div class="remaining"><dt>Remaining balance due ${esc(onCheckout.deferred.due)}</dt><dd data-row="remaining">${m(onCheckout.deferred.remainingMinor)}</dd></div>
` : ""}</dl>`;
}

/** The session expired unpaid or the payment failed before capture. */
export const notCompletedPage = (storefrontUrl: string, brand: Brand = {}, cartUrl = `${storefrontUrl}/cart`) => page("Payment was not completed",
  `<main id="main" class="narrow"><div class="card"><h1>Payment was not completed</h1><p role="alert">Your payment was cancelled or did not go through, and you have not been charged. Your order has not been placed.</p>
<p><a class="button" href="${esc(cartUrl)}">Back to your cart to try again</a></p></div></main>`,
  { ...brand, homeUrl: storefrontUrl, cartUrl });

export const unknownSessionPage = (storefrontUrl: string, brand: Brand = {}) => page("Order not found",
  `<main id="main" class="narrow"><div class="card"><h1>We could not find this order</h1><p>The link may be wrong or out of date.</p><p><a href="${esc(storefrontUrl)}">Back to the store</a></p></div></main>`,
  { ...brand, homeUrl: storefrontUrl });
