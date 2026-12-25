// The screens of the hosted account portal (account-portal.ts) as HTML. Pure: each function takes what the route read and returns the
// inside of the page frame. Every value from the database or a form goes through esc(). There is no script on any page.
import { esc } from "../checkout/pages.ts";
import type { AddressRow, UserError } from "./addresses.ts";

export const BASE = "/account";

/** Money as the account loaders give it (src/format.ts money). */
export type Amount = { amount: string; currencyCode: string };
const formats = new Map<string, Intl.NumberFormat>();
export function amount(m: Amount): string {
  let format = formats.get(m.currencyCode);
  if (!format) {
    format = new Intl.NumberFormat("en", { style: "currency", currency: m.currencyCode });
    if (formats.size < 64) formats.set(m.currencyCode, format);
  }
  return format.format(Number(m.amount));
}

/** "PARTIALLY_REFUNDED" as "Partially refunded". */
export const humanize = (value: string | null | undefined) => {
  const words = (value ?? "").toLowerCase().replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};
const TONE: Record<string, string> = {
  PAID: "ok", FULFILLED: "ok", ACTIVE: "ok", REFUNDED: "warn", PARTIALLY_REFUNDED: "warn", PARTIALLY_FULFILLED: "warn", PAUSED: "warn",
  PENDING: "warn", UNFULFILLED: "", VOIDED: "err", CANCELLED: "err", FAILED: "err", EXPIRED: "err",
};
export const badge = (status: string | null | undefined) => `<span class="badge ${TONE[status ?? ""] ?? ""}">${esc(humanize(status))}</span>`;
export const day = (d: Date | string | null | undefined) => (d ? esc(new Date(d).toISOString().slice(0, 10)) : "");

export const STYLE = `<style>
.portal { max-width: 56rem; }
.portal h1 { margin: 0 0 .5rem; font-size: 1.5rem; } .portal h2 { margin: 1.5rem 0 .5rem; font-size: 1.1rem; }
.portal nav.tabs { display: flex; flex-wrap: wrap; gap: .5rem 1rem; align-items: center; margin: 0 0 1rem; }
.portal nav.tabs a[aria-current] { font-weight: 700; text-decoration: none; }
.portal nav.tabs form { margin-left: auto; }
.portal table { width: 100%; border-collapse: collapse; font-size: .95rem; }
.portal th, .portal td { text-align: left; padding: .5rem .4rem; border-bottom: 1px solid #e1e4e8; vertical-align: top; }
.portal td.num, .portal th.num { text-align: right; }
.portal .badge { display: inline-block; padding: .1rem .55rem; border-radius: 999px; font-size: .78rem; font-weight: 600; background: #e8ebef; color: #333; }
.portal .badge.ok { background: #dff3e4; color: #17692e; } .portal .badge.warn { background: #fdf0d2; color: #7a5200; } .portal .badge.err { background: #fdecea; color: #8f2a20; }
.portal .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: 1rem; }
.portal .tile { border: 1px solid #e1e4e8; border-radius: 8px; padding: .85rem 1rem; }
.portal .row { display: grid; grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr)); gap: .6rem; }
.portal label { display: block; font-weight: 600; font-size: .85rem; margin: .5rem 0 .25rem; }
.portal label.check { display: flex; gap: .5rem; align-items: center; font-weight: 400; }
.portal input[type=text], .portal input[type=tel] { width: 100%; padding: .5rem .65rem; border: 1px solid #bbb; border-radius: 6px; font: inherit; }
.portal .actions { display: flex; flex-wrap: wrap; gap: .5rem; margin-top: .75rem; } .portal .actions form { margin: 0; }
.portal .notice { border-left: 4px solid #c58a00; background: #fdf6e3; padding: .6rem .85rem; margin: 0 0 1rem; }
.portal .error { border-left: 4px solid #b3261e; background: #fdecea; padding: .6rem .85rem; margin: 0 0 1rem; }
.portal .muted { color: #555; font-size: .9rem; }
@media (max-width: 40rem) { .portal table.stack thead { display: none; } .portal table.stack td { display: block; border: 0; padding: .15rem 0; } .portal table.stack tr { display: block; border-bottom: 1px solid #e1e4e8; padding: .5rem 0; } .portal td.num { text-align: left; } }
</style>`;

const TABS = [["", "Overview"], ["/addresses", "Addresses"], ["/profile", "Profile"], ["/store-credit", "Store credit"], ["/subscriptions", "Subscriptions"]] as const;
export type Tab = (typeof TABS)[number][0];

export const frameBody = (active: Tab, body: string) => `<main id="main" class="portal">
<nav class="tabs" aria-label="Account">${TABS.map(([path, label]) => `<a href="${BASE}${path}"${path === active ? ' aria-current="page"' : ""}>${label}</a>`).join("")}
<form method="post" action="${BASE}/logout"><button class="button" type="submit">Sign out</button></form></nav>
${body}</main>`;

export const notice = (text?: string | null) => (text ? `<p class="notice" role="status">${esc(text)}</p>` : "");
export const errorList = (errors: { message: string }[]) => (errors.length ? `<div class="error" role="alert"><ul>${errors.map((e) => `<li>${esc(e.message)}</li>`).join("")}</ul></div>` : "");
const postButton = (action: string, label: string, primary = false) =>
  `<form method="post" action="${esc(action)}"><button class="button${primary ? " primary" : ""}" type="submit">${esc(label)}</button></form>`;

// ---- overview --------------------------------------------------------------------------------------------

export type OrderSummary = { number: number; name: string; placedAt: string; financial: string; fulfillment: string; total: Amount; cancelled: boolean };
export function overviewBody(v: {
  name: string; email: string; credit: { currency: string; balance: Amount }[]; activeSubscriptions: number;
  orders: OrderSummary[]; olderCursor: string | null; paged: boolean;
}): string {
  const rows = v.orders.map((o) => `<tr><td><a href="${BASE}/orders/${o.number}">${esc(o.name)}</a></td><td>${day(o.placedAt)}</td>
<td>${o.cancelled ? badge("CANCELLED") : badge(o.financial)} ${badge(o.fulfillment)}</td><td class="num">${esc(amount(o.total))}</td></tr>`).join("");
  return `<h1>${esc(v.name || "Your account")}</h1><p class="muted">${esc(v.email)}</p>
<div class="grid"><div class="tile" data-testid="store-credit"><h2>Store credit</h2>${v.credit.map((a) => `<p>${esc(amount(a.balance))}</p>`).join("") || "<p>None</p>"}
<p><a href="${BASE}/store-credit">History</a></p></div>
<div class="tile" data-testid="subscriptions"><h2>Subscriptions</h2><p>${v.activeSubscriptions} active</p><p><a href="${BASE}/subscriptions">Manage</a></p></div></div>
<h2>Orders</h2>${v.orders.length ? `<table class="stack" data-testid="orders"><thead><tr><th>Order</th><th>Date</th><th>Status</th><th class="num">Total</th></tr></thead><tbody>${rows}</tbody></table>`
    : "<p>You have no orders yet.</p>"}
<p class="actions">${v.paged ? `<a href="${BASE}">Newest orders</a>` : ""}${v.olderCursor ? `<a href="${BASE}?after=${encodeURIComponent(v.olderCursor)}">Older orders</a>` : ""}</p>`;
}

// ---- order -----------------------------------------------------------------------------------------------

export type OrderView = {
  number: number; name: string; placedAt: string; financial: string; fulfillment: string; cancelled: boolean;
  lines: { title: string; variantTitle: string | null; sku: string | null; quantity: number; price: Amount; total: Amount }[];
  shipTo: string[]; billTo: string[];
  shipments: { status: string; tracking: { company: string | null; number: string | null; url: string | null }[] }[];
  totals: [label: string, value: string][];
  receiptUrl: string; returnUrl: string | null;
};
export function orderBody(o: OrderView, message?: string | null): string {
  const lines = o.lines.map((l) => `<tr><td>${esc(l.title)}${l.variantTitle && l.variantTitle !== "Default Title" ? `<br><span class="muted">${esc(l.variantTitle)}</span>` : ""}</td>
<td>${esc(l.sku ?? "")}</td><td class="num">${l.quantity}</td><td class="num">${esc(amount(l.price))}</td><td class="num">${esc(amount(l.total))}</td></tr>`).join("");
  const track = (t: OrderView["shipments"][number]["tracking"][number]) => {
    const text = [t.company, t.number].filter(Boolean).map((s) => esc(s)).join(" ");
    return t.url ? `<a href="${esc(t.url)}" rel="noopener noreferrer">${text || "Track"}</a>` : text;
  };
  const shipments = o.shipments.length
    ? `<ul data-testid="shipments">${o.shipments.map((s) => `<li>${badge(s.status)} ${s.tracking.map(track).join(", ")}</li>`).join("")}</ul>` : "<p>No shipments yet.</p>";
  const address = (title: string, lines: string[]) => (lines.length ? `<div class="tile"><h2>${title}</h2><p>${lines.map((l) => esc(l)).join("<br>")}</p></div>` : "");
  return `${notice(message)}<p><a href="${BASE}">Back to your account</a></p><h1>Order ${esc(o.name)}</h1>
<p class="muted">Placed ${day(o.placedAt)} · ${o.cancelled ? badge("CANCELLED") : badge(o.financial)} ${badge(o.fulfillment)}</p>
<div class="actions"><a class="button" href="${esc(o.receiptUrl)}" data-testid="receipt-link">Print receipt</a>
${o.returnUrl ? `<a class="button" href="${esc(o.returnUrl)}" data-testid="return-link">Request a return or exchange</a>` : ""}
${postButton(`${BASE}/orders/${o.number}/reorder`, "Buy again", true)}</div>
<h2>Items</h2><table class="stack" data-testid="lines"><thead><tr><th>Item</th><th>SKU</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Total</th></tr></thead><tbody>${lines}</tbody></table>
<table data-testid="totals"><tbody>${o.totals.map(([label, value]) => `<tr><th>${esc(label)}</th><td class="num">${esc(value)}</td></tr>`).join("")}</tbody></table>
<div class="grid">${address("Shipping address", o.shipTo)}${address("Billing address", o.billTo)}</div>
<h2>Shipments</h2>${shipments}`;
}

/** Some of an order's items could not be added: say which, and let the shopper go on to the checkout with the rest. */
export const reorderPartialBody = (orderName: string, skipped: string[], checkoutUrl: string) => `<h1>Buy again: order ${esc(orderName)}</h1>
<div class="notice" role="status"><p>These items are no longer available and were left out:</p><ul data-testid="skipped">${skipped.map((s) => `<li>${esc(s)}</li>`).join("")}</ul></div>
<p class="actions"><a class="button primary" href="${esc(checkoutUrl)}" data-testid="checkout-link">Continue to checkout</a><a class="button" href="${BASE}">Back to your account</a></p>`;

// ---- addresses -------------------------------------------------------------------------------------------

export const ADDRESS_FIELDS = [
  ["firstName", "First name"], ["lastName", "Last name"], ["company", "Company"], ["address1", "Address"], ["address2", "Apartment, suite, etc."],
  ["city", "City"], ["zoneCode", "Province or state code"], ["zip", "Postal code"], ["countryCode", "Country code"], ["phoneNumber", "Phone"],
] as const;
export type AddressValues = Partial<Record<(typeof ADDRESS_FIELDS)[number][0], string | null>>;
export const valuesOf = (a: AddressRow): AddressValues => ({
  firstName: a.firstName, lastName: a.lastName, company: a.company, address1: a.address1, address2: a.address2, city: a.city, zoneCode: a.zoneCode,
  zip: a.zip, countryCode: a.countryCode, phoneNumber: a.phone,
});

const addressForm = (action: string, values: AddressValues, prefix: string, submit: string, withDefault: boolean) => `<form method="post" action="${esc(action)}">
<div class="row">${ADDRESS_FIELDS.map(([name, label]) => `<div><label for="${prefix}-${name}">${label}</label><input type="text" id="${prefix}-${name}" name="${name}" value="${esc(values[name] ?? "")}"></div>`).join("")}</div>
${withDefault ? `<label class="check"><input type="checkbox" name="default" value="on"> Make this my default address</label>` : ""}
<div class="actions"><button class="button primary" type="submit">${submit}</button></div></form>`;

export function addressesBody(addresses: AddressRow[], failed?: { id: string | null; errors: UserError[]; values: AddressValues }): string {
  const items = addresses.map((a) => {
    const id = String(a.legacyId);
    const lines = [[a.firstName, a.lastName].filter(Boolean).join(" "), a.company, a.address1, a.address2, [a.city, a.zoneCode, a.zip].filter(Boolean).join(" "), a.countryCode, a.phone].filter(Boolean);
    const mine = failed?.id === id ? failed : undefined;
    return `<li class="tile" data-address="${esc(id)}"><p>${lines.map((l) => esc(l)).join("<br>")}</p>${a.isDefault ? badge("DEFAULT") : ""}
<div class="actions">${a.isDefault ? "" : postButton(`${BASE}/addresses/${id}/default`, "Make default")}${a.isDefault ? "" : postButton(`${BASE}/addresses/${id}/delete`, "Delete")}</div>
<details${mine ? " open" : ""}><summary>Edit</summary>${mine ? errorList(mine.errors) : ""}${addressForm(`${BASE}/addresses/${id}/update`, mine?.values ?? valuesOf(a), `a${id}`, "Save address", false)}</details></li>`;
  }).join("");
  const adding = failed && failed.id === null ? failed : undefined;
  return `<h1>Addresses</h1>${addresses.length ? `<ul class="grid" style="list-style:none;padding:0">${items}</ul>` : "<p>You have no saved addresses.</p>"}
<h2>Add an address</h2>${adding ? errorList(adding.errors) : ""}${addressForm(`${BASE}/addresses`, adding?.values ?? {}, "new", "Add address", true)}`;
}

// ---- profile ---------------------------------------------------------------------------------------------

export const profileBody = (p: { email: string; firstName: string | null; lastName: string | null; phone: string | null; acceptsMarketing: boolean }, opts: { errors?: UserError[]; saved?: boolean } = {}) =>
  `<h1>Profile</h1>${opts.saved ? notice("Your profile was saved.") : ""}${errorList(opts.errors ?? [])}<p class="muted">Email: ${esc(p.email)}</p>
<form method="post" action="${BASE}/profile"><div class="row">
<div><label for="firstName">First name</label><input type="text" id="firstName" name="firstName" autocomplete="given-name" value="${esc(p.firstName ?? "")}"></div>
<div><label for="lastName">Last name</label><input type="text" id="lastName" name="lastName" autocomplete="family-name" value="${esc(p.lastName ?? "")}"></div>
<div><label for="phone">Phone</label><input type="tel" id="phone" name="phone" autocomplete="tel" value="${esc(p.phone ?? "")}"></div></div>
<label class="check"><input type="checkbox" name="acceptsMarketing" value="on"${p.acceptsMarketing ? " checked" : ""}> Email me news and offers</label>
<div class="actions"><button class="button primary" type="submit">Save</button></div></form>`;

// ---- store credit ----------------------------------------------------------------------------------------

export type CreditAccount = {
  currencyCode: string; balance: Amount;
  credits: { amount: Amount; expiresAt: string | null; expired: boolean }[];
  entries: { kind: string; amount: Amount; createdAt: string; expiresAt: string | null }[];
};
export const creditBody = (accounts: CreditAccount[]) => `<h1>Store credit</h1>${accounts.map((a) => {
  const expired = a.credits.filter((c) => c.expired);
  return `<section data-currency="${esc(a.currencyCode)}"><h2>${esc(a.currencyCode)}: ${esc(amount(a.balance))} available</h2>
${a.entries.length ? `<table class="stack"><thead><tr><th>Date</th><th>Entry</th><th class="num">Amount</th><th>Expires</th></tr></thead><tbody>${a.entries.map((e) => `<tr><td>${day(e.createdAt)}</td>
<td>${e.kind === "credit" ? "Credit" : "Used"}</td><td class="num">${esc(amount(e.amount))}</td><td>${day(e.expiresAt)}</td></tr>`).join("")}</tbody></table>` : "<p>No entries yet.</p>"}
${expired.length ? `<p class="muted">Expired: ${expired.map((c) => `${esc(amount(c.amount))} on ${day(c.expiresAt)}`).join(", ")}</p>` : ""}</section>`;
}).join("")}`;

// ---- subscriptions ---------------------------------------------------------------------------------------

export type SubscriptionView = {
  id: string; status: string; nextBillingAt: Date | null; lines: { title: string; variantTitle: string | null; quantity: number; price: Amount }[];
  shipTo: string[]; payment: string | null; canPause: boolean; canResume: boolean; canSkip: boolean;
};
export const subscriptionsBody = (items: SubscriptionView[], message?: string | null, externalPortalUrl?: string | null) => `<h1>Subscriptions</h1>${notice(message)}${externalPortalUrl ? `<section class="tile" data-testid="external-subscription-portal"><h2>Manage your subscriptions</h2><p class="muted">This store manages subscription changes in its dedicated subscription portal.</p><p class="actions"><a class="button primary" href="${esc(externalPortalUrl)}" rel="noopener noreferrer">Manage subscriptions</a></p></section>` : ""}${items.length ? items.map((s) => {
  const buttons = `${s.canPause ? postButton(`${BASE}/subscriptions/${s.id}/pause`, "Pause") : ""}${s.canSkip ? postButton(`${BASE}/subscriptions/${s.id}/skip`, "Skip next delivery") : ""}${s.canResume ? postButton(`${BASE}/subscriptions/${s.id}/resume`, "Resume", true) : ""}`;
  return `<section class="tile" data-subscription="${esc(s.id)}">
<h2>Subscription ${esc(s.id)} ${badge(s.status)}</h2>${s.nextBillingAt ? `<p>Next billing date: ${day(s.nextBillingAt)}</p>` : ""}
<ul>${s.lines.map((l) => `<li>${l.quantity} × ${esc(l.title)}${l.variantTitle && l.variantTitle !== "Default Title" ? ` (${esc(l.variantTitle)})` : ""}, ${esc(amount(l.price))} each</li>`).join("")}</ul>
${s.shipTo.length ? `<p class="muted">Ships to ${s.shipTo.map((l) => esc(l)).join(", ")}</p>` : ""}${s.payment ? `<p class="muted">Paid with ${esc(s.payment)}</p>` : ""}
${buttons ? `<div class="actions">${buttons}</div>` : ""}</section>`;
}).join("")
  : "<p>You have no subscriptions.</p>"}`;
