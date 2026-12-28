import { addressLines, type MailingAddress } from "../orders/address.ts";
// The screens of the hosted account portal (account-portal.ts) as HTML. Pure: each function takes what the route read and returns the
// inside of the page frame. Every value from the database or a form goes through esc(). There is no script on any page.
import { CurrencyError } from "../money/currencies.ts";
import { fromMinor, multiplyMinor, sumMinor, toMinor } from "../money/money.ts";
import { countryList } from "./zones.ts";
import { esc, warningIcon } from "../checkout/pages.ts";
import type { AddressRow, UserError } from "./addresses.ts";

export const BASE = "/account";

/** Money as the account loaders give it (src/format.ts money). */
export type Amount = { amount: string; currencyCode: string };
const formats = new Map<string, Intl.NumberFormat>();
export function amount(m: Amount): string {
  if (!m.amount.trim() || !Number.isFinite(Number(m.amount)) || !/^[a-z]{3}$/i.test(m.currencyCode)) return "Not known";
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
export const day = (d: Date | string | null | undefined) => (d ? esc(new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: new Date(d).getUTCFullYear() === new Date().getUTCFullYear() ? undefined : "numeric", timeZone: "UTC" })) : "");

export const STYLE = `<style>
.portal { max-width: 42.5rem; margin: auto; padding: 2.5rem 1.25rem; overflow-wrap: anywhere; display: flex; flex-direction: column; }
.portal > h1 { order: -1; }
.portal .tile { margin-block: .65rem; }
.portal .tile > h2:first-child { margin-top: 0; }
.portal .pair { display: flex; justify-content: space-between; align-items: center; gap: .75rem; flex-wrap: wrap; margin: .5rem 0; }
.portal .saved-address { position: relative; }
.portal .saved-address > h2 { padding-right: 5rem; }
.portal .saved-address > details > summary { position: absolute; top: .6rem; right: 1rem; border: 1px solid var(--line); border-radius: var(--radius); padding: .3rem .6rem; }
.portal .pair h2 { margin: 0; }
.portal .button { font-size: .8125rem; min-height: 2.5rem; }
.portal nav.tabs { border-bottom: 1px solid var(--line); }
.portal nav.tabs a { color: var(--muted); text-decoration: none; padding-block: .55rem; }
.portal nav.tabs a[aria-current] { border-bottom: 2px solid; color: var(--ink); }
.portal th { color: var(--muted); font-size: .85rem; }
.portal td:first-child a { color: inherit; }
.portal .row > :nth-child(n+3) { grid-column: 1 / -1; }
.portal .row.address > :is(:nth-child(4), :nth-child(5)) { grid-column: auto; }
.portal .address + .check { margin-top: .75rem; }
.portal .address [aria-invalid=true] { border-color: var(--danger); outline-color: var(--danger); }
.portal .address .field-error { display: block; margin-top: .25rem; }
.portal .address + .check + .actions button { width: 100%; }
.portal input { color: var(--ink); background: var(--paper); }
.portal .field select { height: 2.25rem; min-height: 2.25rem; padding-right: 2.25rem; }
.portal .saved-address > details > summary::before { display: none; }
.portal .saved-address > h2:first-child { padding-right: 5rem; }
.portal > ul { margin: 0; }
.portal .tile > p { margin-block: .6rem; }
.portal h1 { margin: 0 0 1.25rem; font-size: 1.5rem; } .portal h2 { margin: 1.5rem 0 .5rem; font-size: 1.1rem; }
.portal nav.tabs { display: flex; flex-wrap: wrap; gap: .5rem 1rem; align-items: center; margin: 0 0 1rem; }
.portal nav.tabs a[aria-current] { font-weight: 500; text-decoration: none; }

.portal table { width: 100%; border-collapse: collapse; font-size: .95rem; }
.portal th, .portal td { text-align: left; padding: .5rem .4rem; border-bottom: 1px solid var(--line); vertical-align: top; }
.portal td.num, .portal .money { white-space: nowrap; }
.portal td.num, .portal th.num { text-align: right; }
.portal summary { display: flex; align-items: center; gap: .4rem; list-style: none; cursor: pointer; }
.portal summary::-webkit-details-marker { display: none; }
.portal summary::before { content: ""; width: .42rem; height: .42rem; border: solid currentColor; border-width: 0 1px 1px 0; transform: rotate(45deg); }
.portal details[open] > summary::before { transform: rotate(225deg); }
.portal .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: 1rem; }
.portal .tile { border: 1px solid var(--line); border-radius: var(--radius); padding: .85rem 1rem; }
.portal .row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .5rem; }
.portal label { display: block; font-weight: 400; font-size: .85rem; margin: .25rem 0; }
.portal label.check { display: flex; gap: .5rem; align-items: center; font-weight: 400; }
.portal select, .portal input[type=text], .portal input[type=tel] { width: 100%; padding: .4rem .65rem; border: 1px solid var(--muted); border-radius: 6px; font: inherit; }
.portal .actions { display: flex; flex-wrap: wrap; gap: .5rem; margin-top: .75rem; } .portal .actions form { margin: 0; }
.portal .notice { border-left: 2px solid #c58a00; padding-left: .65rem; margin: 0 0 1rem; }
.portal .error { border-left: 2px solid #b3261e; padding-left: .65rem; margin: 0 0 1rem; }
.portal .muted { color: var(--muted); font-size: .9rem; }
@media (max-width: 40rem) { .portal .row { grid-template-columns: 1fr; } .portal table.stack thead { display: none; } .portal table.stack td { display: block; border: 0; padding: .15rem 0; } .portal table.stack tr { display: block; border-bottom: 1px solid var(--line); padding: .5rem 0; } .portal table.stack td.num { text-align: left; } .portal table { font-size: .83rem; } .portal td, .portal th { padding: .55rem .2rem; } }
.portal { font-size: .9rem; padding-top: 3.5rem; }
.portal .tile { border-radius: .75rem; }
.portal .tile > :is(h2,.pair:has(h2)):first-child { margin: 0 -1rem .75rem; padding: 0 1rem .8rem; border-bottom: 1px solid var(--line); }
.portal h2 { font-weight: 500; font-size: .95rem; }
.portal .button { min-height: 2rem; padding: .35rem .8rem; }
.portal .tile .button.primary { min-height: 2.5rem; }
.portal th { font-weight: 400; }
.portal .pair, .portal dt { color: var(--muted); }
.portal .pair :is(h2,span,dd) { color: var(--ink); }
.portal .pair a, .portal td a { text-decoration: none; }
.portal .pair a:hover, .portal td a:hover { text-decoration: underline; }
.portal details > summary { color: var(--muted); font-size: .85rem; }
.portal .actions:empty { display: none; }
.portal .tile > table { width: calc(100% + 2rem); margin-inline: -1rem; }
.portal .tile > table:first-child { margin-top: -.85rem; }
.portal .tile > table:last-child { margin-bottom: -.85rem; }
.portal .tile > h2 + table { margin-top: -.75rem; }
.portal th, .portal td { padding: .7rem 1rem; vertical-align: middle; }
.portal th { font-size: .75rem; padding-block: .5rem; }
.portal .tile:has(> table) { overflow: hidden; }
.portal table:last-child tbody tr:last-child td { border-bottom: none; }
@media (min-width: 41rem) {
  .portal .order-lines th:last-child { width: 6.875rem; }
  .portal .order-lines th:nth-child(2) { width: 4rem; }
  .portal .order-lines td { padding-block: .5rem; }
  .portal .orders th:first-child { width: 40%; }
  .portal .orders th:nth-child(2) { width: 17%; }
}
.portal table ~ .muted { display: block; padding-top: .75rem; }
#main.portal:has([data-currency]) h1 { font-weight: 600; }
.portal [data-currency] > .tile:first-child { padding: .75rem 1.25rem; }
.portal [data-currency] > .tile:first-child .muted { font-size: .8125rem; }
#main.portal [data-currency] h2, .portal [data-currency] table { font-size: .875rem; }
.portal [data-currency] th { color: light-dark(#78716c, #a8a29e); }
#main.portal [data-currency] + .logout .button:not(:hover) { color: var(--muted); text-decoration: none; }
.portal [data-currency] > .tile + .tile { margin-top: 1.35rem; }
.portal .logout { text-align: center; margin-top: 1rem; }
.portal .logout .button { background: transparent; border: none; color: var(--muted); text-decoration: underline; }
#main.portal:has(> .profile) h1 { font-weight: 600; }
#main .profile h2, .portal .profile, .portal .profile .check { font-size: .875rem; }
.portal .profile .muted { font-size: .8125rem; }
.portal .profile .row label { font-size: .8125rem; font-weight: 500; }
.portal .profile .check { margin-top: .75rem; }
#main .profile + .logout .button { color: var(--muted); text-decoration: none; }
#main .profile + .logout .button:is(:hover, :focus-visible) { text-decoration: underline; }
.portal .address .field { margin: 0; gap: 0; }
.portal .address .field label { color: var(--ink); }
.portal .pair a:not(.button), .portal .badge { color: var(--muted); }
.portal .saved-address > details > summary { background: var(--paper); color: var(--ink); }
.portal .order-facts { margin-top: 1.5rem; color: var(--muted); font-size: .875rem; }
.portal .order-facts h2 { margin: 1rem 0 .25rem; font-size: inherit; }
.portal .order-facts :is(td, th) { padding: .35rem 0; }
.portal .order-facts a { text-decoration: underline; }
.portal [data-testid=shipments] { list-style: none; padding: 0; }
.portal:has(.order-lines) nav.tabs, .portal .partial { margin-bottom: 1.5rem; }
.portal .tile:has(> .order-lines) { margin-top: 0; }
.portal .order-item { display: flex; align-items: center; gap: .5rem; }
.portal .order-item img { flex: none; object-fit: cover; border-radius: 6px; }
.portal .partial { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; padding: .6rem .8rem; background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); font-size: .875rem; }
.portal .partial .button { padding-inline: .55rem; font-size: .8rem; }
.portal .partial svg { width: 1rem; height: 1rem; color: #ae741e; }
.portal .partial span { flex: 1 1 14rem; font-weight: 500; }
.portal .partial small { color: var(--muted); font-size: .8125rem; font-weight: 400; }
@media (max-width: 30rem) {
  .portal th, .portal td { padding: .6rem .35rem; font-size: .8rem; }
  .portal .tile > table { table-layout: fixed; }
}
</style>`;

const TABS = [["", "Orders"], ["/addresses", "Addresses"], ["/profile", "Profile"], ["/store-credit", "Store credit"], ["/subscriptions", "Subscriptions"]] as const;
export type Tab = (typeof TABS)[number][0];

export const frameBody = (active: Tab, body: string) => `<main id="main" class="portal">
<nav class="tabs" aria-label="Account">${TABS.map(([path, label]) => `<a href="${BASE}${path}"${path === active ? ' aria-current="page"' : ""}>${label}</a>`).join("")}
</nav>
${body}${body.includes(signOut()) ? "" : `<div class="logout">${signOut()}</div>`}</main>`;

export const notice = (text?: string | null) => (text ? `<p class="notice" role="status">${esc(text)}</p>` : "");
export const errorList = (errors: { message: string }[]) => (errors.length ? `<div class="error" role="alert"><ul>${errors.map((e) => `<li>${esc(e.message)}</li>`).join("")}</ul></div>` : "");
const postButton = (action: string, label: string, primary = false) =>
  `<form method="post" action="${esc(action)}"><button class="button${primary ? " primary" : ""}" type="submit">${esc(label)}</button></form>`;

const signOut = () => postButton(`${BASE}/logout`, "Sign out");

// ---- overview --------------------------------------------------------------------------------------------

export type OrderSummary = { number: number; name: string; placedAt: string; financial: string; fulfillment: string; total: Amount; cancelled: boolean };
export function overviewBody(v: {
  name: string; email: string; credit: { currency: string; balance: Amount }[]; activeSubscriptions: number;
  orders: OrderSummary[]; olderCursor: string | null; paged: boolean;
}): string {
  const rows = v.orders.map((o) => `<tr><td><a href="${BASE}/orders/${o.number}">${esc(o.name)}</a></td><td>${day(o.placedAt)}</td>
<td>${o.cancelled ? badge("CANCELLED") : badge(o.fulfillment)}${!o.cancelled && o.financial !== "PAID" ? ` ${badge(o.financial)}` : ""}</td><td class="num"><span class="money">${esc(amount(o.total))}</span></td></tr>`).join("");
  return `<h1>Orders</h1><section class="tile">${v.orders.length ? `<table class="orders" data-testid="orders"><thead><tr><th>Order</th><th>Date</th><th>Status</th><th class="num">Total</th></tr></thead><tbody>${rows}</tbody></table>`
    : "<p>You have no orders yet.</p>"}
<p class="actions">${v.paged ? `<a href="${BASE}">Newest orders</a>` : ""}${v.olderCursor ? `<a href="${BASE}?after=${encodeURIComponent(v.olderCursor)}">Older orders</a>` : ""}</p>
${v.orders.length ? `<span class="muted">${v.orders.length} ${v.orders.length === 1 ? "order" : "orders"}${v.paged || v.olderCursor ? " on this page" : ""}</span>` : ""}</section>
<section class="tile"><div class="pair"><h2>Account</h2>${signOut()}</div>
<p class="pair">Email <span>${esc(v.email)}</span></p>
<p class="pair" data-testid="store-credit"><a href="${BASE}/store-credit">Store credit</a><span>${v.credit.map((a) => `<span class="money">${esc(amount(a.balance))}</span>`).join(" · ") || "None"}</span></p>
${v.name ? `<p class="pair">Name <span>${esc(v.name)}</span></p>` : ""}
<p class="pair" data-testid="subscriptions"><a href="${BASE}/subscriptions">Subscriptions</a><span>${v.activeSubscriptions} active</span></p></section>`;
}

// ---- order -----------------------------------------------------------------------------------------------

export type OrderView = {
  number: number; name: string; placedAt: string; financial: string; fulfillment: string; cancelled: boolean;
  total: Amount; statusUrl: string; partial?: { skipped: string[]; checkoutUrl: string };
  lines: { image?: string | null; title: string; variantTitle: string | null; sku: string | null; quantity: number; price: Amount; total: Amount }[];
  shipTo: MailingAddress | null; billTo: MailingAddress | null;
  shipments: { status: string; tracking: { company: string | null; number: string | null; url: string | null }[] }[];
  totals: [label: string, value: string][];
  receiptUrl: string; returnUrl: string | null;
};
export function orderBody(o: OrderView, message?: string | null): string {
  const lines = o.lines.map((l) => `<tr><td><div class="order-item">${l.image ? `<img src="${esc(l.image)}" alt="" width="36" height="36">` : ""}<span>${esc(l.title)}${l.variantTitle && l.variantTitle !== "Default Title" ? `<br><span class="muted">${esc(l.variantTitle)}</span>` : ""}</span></div></td>
<td class="num">${l.quantity}</td><td class="num">${esc(amount(l.total))}</td></tr>`).join("");
  const track = (t: OrderView["shipments"][number]["tracking"][number]) => {
    const text = [t.company, t.number].filter(Boolean).map((s) => esc(s)).join(" ");
    return t.url ? `<a href="${esc(t.url)}" rel="noopener noreferrer">${text || "Track"}</a>` : text;
  };
  const shipments = o.shipments.length
    ? `<ul data-testid="shipments">${o.shipments.map((s) => `<li>${badge(s.status)} ${s.tracking.map(track).join(", ")}</li>`).join("")}</ul>` : "<p>No shipments yet.</p>";
  const address = (title: string, value: MailingAddress | null) => {
    const lines = addressLines(value, { company: true });
    if (value?.phone) lines.push(value.phone);
    return lines.length ? `<div><h2>${title}</h2><p>${lines.map(line => esc(line)).join("<br>")}</p></div>` : "";
  };
  const partial = o.partial;
  return `<h1>Order ${esc(o.name)}</h1>${notice(message)}
${partial ? `<aside class="partial" role="status">${warningIcon}<span>Some items could not be added <small data-testid="skipped">(${partial.skipped.map(s => esc(s)).join(", ")}). Checkout recalculates prices.</small></span>
<a class="button" href="${esc(partial.checkoutUrl)}" data-testid="checkout-link">Continue to checkout</a></aside>` : ""}
<section class="tile"><h2>Items</h2><table class="order-lines" data-testid="lines"><thead><tr><th>Item</th><th class="num">Qty</th><th class="num">Total</th></tr></thead><tbody>${lines}</tbody></table></section>
<section class="tile"><div class="pair"><h2>Delivery and payment</h2><a class="button" href="${esc(o.statusUrl)}">View order status</a></div>
<p class="pair">Delivery ${badge(o.cancelled ? "CANCELLED" : o.fulfillment)}</p>
<p class="pair">${o.financial === "PAID" ? "Paid" : `Order total · ${esc(humanize(o.financial))}`} <span><span class="money">${esc(amount(o.total))}</span></span></p></section>
<div class="actions">${postButton(`${BASE}/orders/${o.number}/reorder`, "Buy again", true)}
${o.returnUrl ? `<a class="button" href="${esc(o.returnUrl)}" data-testid="return-link">Request a return</a>` : ""}</div>
<section class="order-facts">
<div class="pair">Placed ${day(o.placedAt)} <a href="${esc(o.receiptUrl)}" data-testid="receipt-link">Print receipt</a></div>
${o.lines.map(l => `<p class="pair">${esc(l.title)} ${esc(l.sku)} <span><span class="money">${esc(amount(l.price))}</span> each</span></p>`).join("")}
<table data-testid="totals"><tbody>${o.totals.map(([label, value]) => `<tr><th>${esc(label)}</th><td class="num">${esc(value)}</td></tr>`).join("")}</tbody></table>
<h2>Shipments</h2>${shipments}
<div class="grid">${address("Shipping address", o.shipTo)}${address("Billing address", o.billTo)}</div>
<a href="${BASE}">Back to your account</a></section>`;
}

// ---- addresses -------------------------------------------------------------------------------------------

export const ADDRESS_FIELDS = [
  ["firstName", "First name"], ["lastName", "Last name"], ["address1", "Address"],
  ["city", "City"], ["zip", "Postal code"], ["countryCode", "Country"], ["zoneCode", "Province or state"],
  ["company", "Company"], ["address2", "Apartment, suite, etc."], ["phoneNumber", "Phone"],
] as const;
export type AddressValues = Partial<Record<(typeof ADDRESS_FIELDS)[number][0], string | null>>;
export const valuesOf = (a: AddressRow): AddressValues => ({
  firstName: a.firstName, lastName: a.lastName, company: a.company, address1: a.address1, address2: a.address2, city: a.city, zoneCode: a.zoneCode,
  zip: a.zip, countryCode: a.countryCode, phoneNumber: a.phone,
});

const countries = countryList();
function addressField(name: keyof AddressValues, label: string, values: AddressValues, prefix: string, errors: UserError[], focus: boolean) {
  const value = values[name] ?? "";
  const errorId = `${prefix}-${name}-error`;
  const attrs = `id="${prefix}-${name}" name="${name}"` +
    (errors.length ? ` aria-invalid="true" aria-describedby="${errorId}"${focus ? " autofocus" : ""}` : "");
  const message = errors.length ? `<span id="${errorId}" class="field-error" role="alert">${errors.map(e => esc(e.message)).join(" ")}</span>` : "";
  const savedCountry = name === "countryCode" && value && !countries.some(c => c.code === value.toUpperCase())
    ? `<option value="${esc(value)}" selected>${esc(value)}</option>` : "";
  const control = name === "countryCode"
    ? `<select ${attrs}><option value="">Choose a country</option>${savedCountry}${countries.map(({ code, name }) =>
      `<option value="${code}"${value.toUpperCase() === code ? " selected" : ""}>${esc(name)}</option>`).join("")}</select>`
    : `<input type="text" ${attrs} value="${esc(value)}">`;
  return `<div${name === "countryCode" ? ' class="field"' : ""}><label for="${prefix}-${name}">${label}</label>${control}${message}</div>`;
}

const addressForm = (action: string, values: AddressValues, prefix: string, submit: string, withDefault: boolean, errors: UserError[] = []) => {
  const fields = ADDRESS_FIELDS.map(([name, label]) => ({ name, label, errors: errors.filter(e => e.field.includes(name)) }));
  const firstInvalid = fields.find(field => field.errors.length);
  const controls = fields.map(field => addressField(field.name, field.label, values, prefix, field.errors, field === firstInvalid));
  return `<form method="post" action="${esc(action)}">
${errorList(errors.filter(e => !fields.some(field => field.errors.includes(e))))}
<div class="row address">${controls.join("")}</div>
${withDefault ? `<label class="check"><input type="checkbox" name="default" value="on"> Make this my default address</label>` : ""}
<div class="actions"><button class="button primary" type="submit">${submit}</button></div></form>`;
};

export function addressesBody(addresses: AddressRow[], failed?: { id: string | null; errors: UserError[]; values: AddressValues }): string {
  const items = addresses.map((a) => {
    const id = String(a.legacyId);
    const lines = [
      ["Name", [a.firstName, a.lastName].filter(Boolean).join(" ")], ["Company", a.company],
      ["Address", [a.address1, a.address2].filter(Boolean).join(", ")],
      ["City", [a.city, a.zoneCode, a.zip].filter(Boolean).join(" ")], ["Country", countries.find(c => c.code === a.countryCode)?.name ?? a.countryCode], ["Phone", a.phone],
    ];
    const mine = failed?.id === id ? failed : undefined;
    return `<li class="tile saved-address" data-address="${esc(id)}"><h2>${a.isDefault ? "Default address" : "Address"}</h2><dl>${lines.map(([label, value]) => value ? `<div class="pair"><dt>${label}</dt><dd>${esc(value)}</dd></div>` : "").join("")}</dl>
<div class="actions">${a.isDefault ? "" : postButton(`${BASE}/addresses/${id}/default`, "Make default")}${a.isDefault ? "" : postButton(`${BASE}/addresses/${id}/delete`, "Delete")}</div>
<details${mine ? " open" : ""}><summary>Edit</summary>${addressForm(`${BASE}/addresses/${id}/update`, mine?.values ?? valuesOf(a), `a${id}`, "Save address", false, mine?.errors)}</details></li>`;
  }).join("");
  const adding = failed && failed.id === null ? failed : undefined;
  return `<h1>Addresses</h1>${addresses.length ? `<ul style="list-style:none;padding:0">${items}</ul>` : "<p>You have no saved addresses.</p>"}
<section class="tile"><h2>Add address</h2>${addressForm(`${BASE}/addresses`, adding?.values ?? {}, "new", "Save address", true, adding?.errors)}</section>`;
}

// ---- profile ---------------------------------------------------------------------------------------------

export const profileBody = (p: { email: string; firstName: string | null; lastName: string | null; phone: string | null; acceptsMarketing: boolean }, opts: { errors?: UserError[]; saved?: boolean } = {}) =>
  `<h1>Profile</h1><section class="tile profile"><h2>Contact information</h2>${opts.saved ? notice("Your profile was saved.") : ""}${errorList(opts.errors ?? [])}<p class="muted">${esc(p.email)}</p>
<form method="post" action="${BASE}/profile"><div class="row">
<div><label for="firstName">First name</label><input type="text" id="firstName" name="firstName" autocomplete="given-name" value="${esc(p.firstName ?? "")}"></div>
<div><label for="lastName">Last name</label><input type="text" id="lastName" name="lastName" autocomplete="family-name" value="${esc(p.lastName ?? "")}"></div>
<div><label for="phone">Phone</label><input type="tel" id="phone" name="phone" autocomplete="tel" value="${esc(p.phone ?? "")}"></div></div>
<label class="check"><input type="checkbox" name="acceptsMarketing" value="on"${p.acceptsMarketing ? " checked" : ""}> Email me news and offers</label>
<div class="actions"><button class="button primary" type="submit">Save profile</button></div></form></section>`;

// ---- store credit ----------------------------------------------------------------------------------------

export type CreditAccount = {
  currencyCode: string; balance: Amount;
  credits: { amount: Amount; expiresAt: string | null; expired: boolean }[];
  entries: { kind: string; amount: Amount; createdAt: string; expiresAt: string | null }[];
};
export const creditBody = (accounts: CreditAccount[]) => `<h1>Store credit</h1>${accounts.map((a) => {
  const expired = a.credits.filter((c) => c.expired);
  return `<section data-currency="${esc(a.currencyCode)}"><div class="tile"><span class="muted">Available${accounts.length > 1 ? ` · ${esc(a.currencyCode)}` : ""}</span><div style="font-size:1.5rem;font-weight:600"><span class="money">${esc(amount(a.balance))}</span></div></div><div class="tile"><h2>Activity</h2>
${a.entries.length ? `<table><thead><tr><th>Date</th><th>Activity</th><th>Expires</th><th class="num">Amount</th></tr></thead><tbody>${a.entries.map((e) => `<tr><td>${day(e.createdAt)}</td>
<td>${e.kind === "credit" ? "Store credit added" : "Store credit used"}</td><td>${day(e.expiresAt) || (e.kind === "credit" ? "Never" : "—")}</td><td class="num">${e.kind === "credit" ? "+" : ""}${esc(amount(e.amount))}</td></tr>`).join("")}</tbody></table>` : "<p>No entries yet.</p>"}
${expired.length ? `<p class="muted">Expired: ${expired.map((c) => `<span class="money">${esc(amount(c.amount))}</span> on ${day(c.expiresAt)}`).join(", ")}</p>` : ""}</div></section>`;
}).join("")}`;

// ---- subscriptions ---------------------------------------------------------------------------------------

export type SubscriptionView = {
  id: string; status: string; interval: string; count: number; nextBillingAt: Date | null; lines: { title: string; variantTitle: string | null; quantity: number; price: Amount }[];
  shipTo: string[]; payment: string | null; canPause: boolean; canResume: boolean; canSkip: boolean;
};
function subscriptionItems(lines: SubscriptionView["lines"]): string {
  const currencyCode = lines[0]?.price.currencyCode;
  if (!currencyCode || lines.some(line => line.price.currencyCode !== currencyCode)) return "Not known";
  try {
    const subtotal = sumMinor(lines.map(line => multiplyMinor(toMinor(line.price.amount.replace(/\.0+$/, ""), currencyCode), BigInt(line.quantity))));
    return amount({ amount: fromMinor(subtotal, currencyCode), currencyCode });
  } catch (error) {
    if (error instanceof CurrencyError) return "Not known";
    throw error;
  }
}

export const subscriptionsBody = (items: SubscriptionView[], message?: string | null, externalPortalUrl?: string | null) => `<h1>Subscriptions</h1>${notice(message)}${externalPortalUrl ? `<section class="tile" data-testid="external-subscription-portal"><h2>Manage your subscriptions</h2><p class="muted">This store manages subscription changes in its dedicated subscription portal.</p><p class="actions"><a class="button primary" href="${esc(externalPortalUrl)}" rel="noopener noreferrer">Manage subscriptions</a></p></section>` : ""}${items.length ? items.map((s) => {
  const buttons = `${s.canPause ? postButton(`${BASE}/subscriptions/${s.id}/pause`, "Pause", true) : ""}${s.canSkip ? postButton(`${BASE}/subscriptions/${s.id}/skip`, "Skip next order") : ""}${s.canResume ? postButton(`${BASE}/subscriptions/${s.id}/resume`, "Resume", true) : ""}`;
  const cadence = s.count === 1 ? s.interval.toLowerCase() : `${s.count} ${s.interval.toLowerCase()}s`;
  return `<section data-subscription="${esc(s.id)}"><div class="tile saved-address">
<h2>${esc(s.lines[0]?.title || `Subscription ${s.id}`)}</h2><p class="pair">Status ${badge(s.status)}</p>
<p class="pair">Every ${esc(cadence)} <span class="money">Items ${esc(subscriptionItems(s.lines))}</span></p>
${s.nextBillingAt ? `<p class="pair">Next charge <span>${day(s.nextBillingAt)}</span></p>` : ""}
<details><summary>Manage</summary><p>Subscription ${esc(s.id)}</p>
<ul>${s.lines.map((l) => `<li>${l.quantity} × ${esc(l.title)}${l.variantTitle && l.variantTitle !== "Default Title" ? ` (${esc(l.variantTitle)})` : ""}, <span class="money">${esc(amount(l.price))}</span> each</li>`).join("")}</ul>
${s.shipTo.length ? `<p class="muted">Ships to ${s.shipTo.map((l) => esc(l)).join(", ")}</p>` : ""}${s.payment ? `<p class="muted">Paid with ${esc(s.payment)}</p>` : ""}
</details></div>
${buttons ? `<div class="actions">${buttons}</div>` : ""}</section>`;
}).join("")
  : "<p>You have no subscriptions.</p>"}`;
