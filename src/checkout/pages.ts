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
type Shell = Brand & { initials?: string; shopNavigation?: "guest" | "account"; homeUrl: string; head?: string; bodyClass?: string; cartUrl?: string; layout?: CheckoutLayout };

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
  const navigation = shell.shopNavigation
    ? `<nav class="shop-links" aria-label="Shop"><a href="${esc(shell.homeUrl)}">Shop</a>${shell.shopNavigation === "account" ? `<a href="/account" aria-label="Account">${esc(shell.initials || "Account")}</a>` : ""}</nav>`
    : "";
  return `<header class="site-header${inline}${center}"><a class="brand" href="${esc(shell.homeUrl)}">${brand}</a>${navigation}${link}</header>`;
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
export const warningIcon = `<svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 3 2 21h20Z M12 9v5m0 2v2"/></svg>`;

const linkMessages = {
  disabled: "This checkout link has been turned off.",
  expired: "This checkout link has expired.",
  exhausted: "This link is sold out",
  missing: "This link is invalid",
};

export function unavailableLinkPage(reason: keyof typeof linkMessages, storefrontUrl: string, shopName?: string, cartUrl?: string) {
  const invalid = reason === "missing";
  const inactive = reason === "disabled" || reason === "expired";
  const target = invalid ? cartUrl ?? `${storefrontUrl.replace(/\/$/, "")}/cart` : storefrontUrl;
  return page("Checkout link", `<main id="main" class="narrow"><h1>Checkout link</h1>
<div class="checkout-refusal">${inactive ? "" : warningIcon}<p role="alert">${linkMessages[reason]}</p>
<a class="button" href="${esc(target)}">${invalid ? "Return to cart" : "Back to the shop"}</a></div></main>`,
  { homeUrl: storefrontUrl, shopName: shopName || (storefrontUrl.startsWith("http") ? new URL(storefrontUrl).hostname : "Shop"), shopNavigation: "guest",
    head: inactive ? `<style>
      .narrow:has(.checkout-refusal) h1 { font-size: 1.5rem; font-weight: 600; }
      .checkout-refusal { text-align: left; padding: 0; }
      .checkout-refusal [role="alert"] { margin-block: 1.5rem; font-size: .875rem; font-weight: 400; }
    </style>` : "" });
}

type SignInSummary = Pick<Summary, "lines" | "currency" | "subtotalMinor"> & {
  country: string; presets: readonly number[]; custom: boolean;
};

export function signInCheckoutPage(storefrontUrl: string, brand: Brand, cartUrl: string | undefined, orgId: string, cart?: SignInSummary) {
  const items = cart ? summaryItems(cart, true) : "";
  const tips = cart?.presets.map(bps => `<button class="button secondary">${bps / 100}%</button>`).join("") ?? "";
  return page("Checkout", `<div class="layout sign-in-required" id="checkout-root"><main id="main" class="form-col">
<h1>Checkout</h1>
<section class="step"><h2>Contact</h2><div class="shop-alert" role="alert">${warningIcon} Sign in to check out
<a class="button primary" href="/account/login?orgId=${encodeURIComponent(orgId)}">Sign in</a></div>
<p class="hint">Return to your cart after signing in.</p></section>
<section class="step"><h2>Delivery</h2>
<fieldset disabled class="locked-delivery"><label class="field">Address<input placeholder="Enter your address after signing in"></label>
<div class="row row-2"><label class="field">City<input></label><label class="field">Postal code<input></label></div>
<label class="field">Country<select><option>${esc(cart?.country ?? "Not known")}</option></select></label></fieldset></section>
<section class="step"><h2>Order summary</h2>${items}
<fieldset disabled class="locked-delivery"><label class="field">Discount code<input></label>
<div class="discount-row"><button class="button secondary">Apply</button><button class="button secondary">Use store credit</button></div>
${tips || cart?.custom ? `<div class="discount-row" role="group" aria-label="Tip">${tips}${cart?.custom ? '<button class="button secondary">Custom tip</button>' : ""}</div>` : ""}</fieldset>
<dl class="totals"><div><dt>Subtotal</dt><dd>${cart ? esc(formatMoney(cart.subtotalMinor, cart.currency)) : "—"}</dd></div>
<div><dt>Shipping</dt><dd>Enter an address</dd></div><div><dt>Total</dt><dd>—</dd></div></dl></section>
<section class="step"><h2>Payment</h2><label class="field">Payment method<select disabled><option>Card</option></select></label>
<button class="button secondary" disabled>Pay now</button></section>
<a href="${esc(cartUrl ?? storefrontUrl + "/cart")}">Back to your cart</a>
</main></div>`, { ...brand, homeUrl: storefrontUrl, shopNavigation: "guest" });
}

export const refusalPage = (message: string, storefrontUrl: string, brand: Brand = {}, cartUrl = `${storefrontUrl}/cart`) =>
  page("Checkout unavailable", `<main id="main" class="narrow"><h1>We could not start your checkout</h1><div class="checkout-refusal">${warningIcon}<p role="alert">${esc(message)}</p>
<p><a class="button" href="${esc(cartUrl)}">Back to your cart</a></p></div></main>`, { ...brand, homeUrl: storefrontUrl });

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
  /**
   * The checkout page's own parts (the thank-you page has none of them): the item count beside Subtotal, "Estimated taxes" until the shopper's
   * address is known (checkout.js says "Taxes" once the Session has it), and the discount code box with a Remove button per applied code.
   */
  checkout?: { estimatedTax: boolean; hasShippingRate?: boolean; compact?: boolean; subscription?: boolean;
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
<div class="discount-row"><label for="f-discount">Discount code</label><input type="text" id="f-discount" aria-describedby="e-discount" name="discountCode" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="255"></div>
<p class="field-error" id="e-discount" role="alert"></p><button type="submit" class="button secondary" id="discount-apply"${compact ? " disabled" : ""}>Apply</button>${applied}
</form>
`;
}

/** The order summary: line items with thumbnail and quantity badge, then the totals. Every text value is escaped here. */
export function summaryHtml(s: Summary): string {
  const { items, totals } = summaryParts(s);
  return items + totals;
}

function summaryItems(s: Pick<Summary, "lines" | "currency">, onCheckout: boolean, mode?: "status") {
  const m = (v: bigint) => esc(formatMoney(v, s.currency));
  const lines = s.lines.map((l) => {
    const variant = l.variantTitle && l.variantTitle !== "Default Title" ? `<span class="variant">${esc(l.variantTitle)}</span>` : "";
    const props = visibleLineAttributes(l.attributes).map((a) => `<span class="prop">${esc(a.key)}: ${esc(a.value)}</span>`).join("");
    const image = l.imageUrl ? `<img src="${esc(l.imageUrl)}" alt="${esc(l.imageAlt ?? "")}" width="64" height="64" loading="lazy">` : `<span class="noimg" aria-hidden="true"></span>`;
    const qty = `<span class="qty"><span class="sr-only">Quantity </span>${l.quantity}</span>`;
    return `<li class="line"><span class="thumb">${image}${mode ? "" : qty}</span>
<span class="what"><span class="name">${esc(l.title)}</span>${variant}${l.purchaseLabel ? `<span class="prop">${esc(l.purchaseLabel)}</span>` : ""}${props}</span>${mode ? qty : ""}<span class="price">${m(l.lineMinor)}</span></li>`;
  }).join("");
  return `${onCheckout ? '<div class="item-head"><span>Item</span><span>Total</span></div>' : ""}<ul class="lines" aria-label="Items in your order">${lines}</ul>`;
}

export function summaryParts(s: Summary, mode?: "status") {
  const m = (v: bigint) => esc(formatMoney(v, s.currency));
  const codes = s.discountCodes?.length ? ` <span class="code">${s.discountCodes.map(esc).join(", ")}</span>` : "";
  const onCheckout = s.checkout;
  const storeCreditBox = onCheckout && s.storeCredit && s.storeCredit.availableMinor > 0n
    ? `<div class="store-credit-box" id="store-credit-box"><button type="button" class="button secondary" id="store-credit-toggle" data-apply="${s.storeCredit.applied ? "0" : "1"}">${s.storeCredit.applied ? "Remove store credit" : `Use store credit (${m(s.storeCredit.availableMinor)} available)`}</button><p class="field-error" id="e-store-credit" role="alert"></p></div>\n`
    : "";

  const items = summaryItems(s, Boolean(onCheckout), mode);
  const totals = `
${onCheckout ? `<div class="adjustments">${discountForm(s.discountCodes ?? [], onCheckout.compact)}${storeCreditBox}</div>` : ""}<dl class="totals">
<div><dt>Subtotal${onCheckout ? ` &middot; ${itemCount(s.lines)}` : ""}</dt><dd>${m(s.subtotalMinor)}</dd></div>
${s.discountMinor > 0n ? `<div class="discount"><dt>Discount${codes}</dt><dd>&minus;${m(s.discountMinor)}</dd></div>` : ""}
<div><dt>Shipping</dt><dd data-row="shipping">${onCheckout?.hasShippingRate && s.shippingMinor === 0n ? "Free" : m(s.shippingMinor)}</dd></div>
<div><dt${onCheckout ? ` data-label="tax"` : ""}>${s.taxesIncluded ? "Included tax" : onCheckout?.estimatedTax ? "Estimated taxes" : "Taxes"}</dt><dd data-row="tax">${m(s.taxMinor)}</dd></div>
${s.giftCardMinor ? `<div><dt>Gift cards</dt><dd>&minus;${m(s.giftCardMinor)}</dd></div>` : ""}
${s.storeCreditMinor ? `<div><dt>Store credit</dt><dd>&minus;${m(s.storeCreditMinor)}</dd></div>\n` : ""}${s.tipMinor ? `<div><dt>Tip</dt><dd>${m(s.tipMinor)}</dd></div>` : ""}<div class="grand"><dt>${onCheckout?.subscription || onCheckout?.deferred ? "Due today" : "Total"}</dt><dd>${mode ? "<strong>" : `<span class="cur">${esc(s.currency)}</span> <strong id="order-total" data-total>`}${m(s.totalMinor)}</strong></dd></div>
${onCheckout?.deferred ? `<div class="remaining"><dt>Remaining balance due ${esc(onCheckout.deferred.due)}</dt><dd data-row="remaining">${m(onCheckout.deferred.remainingMinor)}</dd></div>
` : ""}</dl>`;
  return {
    items: mode ? `<div class="item-head"><span>Item</span><span>Qty</span><span>Total</span></div>${items}` : items,
    totals,
  };
}

/** The session expired unpaid or the payment failed before capture. */
export const notCompletedPage = (storefrontUrl: string, brand: Brand = {}, cartUrl = `${storefrontUrl}/cart`) => page("Payment was not completed",
  `<main id="main" class="narrow"><div class="card"><h1>Payment was not completed</h1><p role="alert">Your payment was cancelled or did not go through, and you have not been charged. Your order has not been placed.</p>
<p><a class="button" href="${esc(cartUrl)}">Back to your cart to try again</a></p></div></main>`,
  { ...brand, homeUrl: storefrontUrl, cartUrl });

export const unknownSessionPage = (storefrontUrl: string, brand: Brand = {}) => page("Order not found",
  `<main id="main" class="narrow"><div class="card"><h1>We could not find this order</h1><p>The link may be wrong or out of date.</p><p><a href="${esc(storefrontUrl)}">Back to the store</a></p></div></main>`,
  { ...brand, homeUrl: storefrontUrl });
