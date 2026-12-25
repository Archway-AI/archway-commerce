// The orders page: plain server-rendered HTML and CSS, no framework and no build. Everything goes through the `html`
// template, which escapes by default, so a hostile product name or address stays text.
import { decimal } from "../format.ts";
import { html, raw } from "../http/html.ts";
import { paymentsFor } from "../shop/payments.ts";
import type { Html } from "../http/html.ts";
import { addressLines } from "./address.ts";
import type { MailingAddress } from "./address.ts";
import { FINANCIAL_STATUSES } from "./queries.ts";
import type { OrderDetail, OrderSummary } from "./queries.ts";

/** Where Stripe's dashboard shows this shop's objects: the live dashboard for a live key (sk_ or rk_), else the test one. */
export const dashboardBase = (orgId: string): string => paymentsFor(orgId).dashboardBase;

const formats = new Map<string, Intl.NumberFormat>();
/** `2000`, `CAD` -> `CAD 20.00`. The code is spelled out so two currencies never look alike. */
export function money(minor: string, currency: string): string {
  const value = decimal(BigInt(minor), currency);
  try {
    let format = formats.get(currency);
    if (!format) formats.set(currency, format = new Intl.NumberFormat("en-US", { style: "currency", currency, currencyDisplay: "code" }));
    return format.format(value as unknown as number).replace(/ /g, " ");
  } catch {
    return `${currency} ${value}`;
  }
}

const when = (iso: string) => iso.replace("T", " ").replace(/:\d{2}(?:\.\d+)?Z$/, " UTC");

/** A Checkout Session id names its own mode (cs_test_, cs_live_), and that wins over the key. Other ids use `base`. */
export function stripeUrl(id: string | null | undefined, base: string): string | null {
  if (!id || !/^[a-z]{2,6}_[A-Za-z0-9_]+$/.test(id)) return null;
  if (id.startsWith("cs_")) {
    const mode = id.startsWith("cs_live_") ? "https://dashboard.stripe.com" : id.startsWith("cs_test_") ? "https://dashboard.stripe.com/test" : base;
    return `${mode}/checkout/sessions/${id}`;
  }
  if (id.startsWith("pi_") || id.startsWith("ch_")) return `${base}/payments/${id}`;
  if (id.startsWith("re_")) return `${base}/refunds/${id}`;
  return null;
}
const stripeLink = (id: string | null | undefined, base: string): Html => {
  if (!id) return html`<span class="muted">none</span>`;
  const url = stripeUrl(id, base);
  return url ? html`<a href="${url}" target="_blank" rel="noopener noreferrer">${id}</a>` : html`<code>${id}</code>`;
};

const CSS = raw(`
:root { color-scheme: light; --ink: #1a1d21; --muted: #626b76; --line: #dfe3e8; --bg: #f5f6f8; --card: #fff; --accent: #2a5bd7; }
* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--ink); background: var(--bg); }
header.bar { background: var(--card); border-bottom: 1px solid var(--line); padding: .75rem 1.5rem; display: flex; gap: 1rem; align-items: center; }
header.bar strong { font-size: 1rem; } header.bar .grow { flex: 1; }
header.bar form { margin: 0; }
main { max-width: 72rem; margin: 1.5rem auto; padding: 0 1.5rem 3rem; }
h1 { font-size: 1.4rem; margin: 0 0 1rem; } h2 { font-size: 1rem; margin: 1.5rem 0 .5rem; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
a { color: var(--accent); text-decoration: none; } a:hover { text-decoration: underline; }
.muted { color: var(--muted); } code { font: 13px ui-monospace, Menlo, monospace; word-break: break-all; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 1rem 1.25rem; }
table { width: 100%; border-collapse: collapse; background: var(--card); border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
th, td { text-align: left; padding: .55rem .8rem; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-size: .78rem; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); background: #fafbfc; }
tr:last-child td { border-bottom: 0; } td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
tr.attention td:first-child { box-shadow: inset 3px 0 0 #c43d2f; }
.badge { display: inline-block; padding: .05rem .55rem; border-radius: 999px; font-size: .78rem; font-weight: 600; background: #e8ebef; color: #3b434c; white-space: nowrap; }
.badge.paid { background: #dff3e4; color: #17692e; } .badge.pending, .badge.authorized { background: #fdf0d2; color: #7a5200; }
.badge.refunded, .badge.partially_refunded { background: #e6e3f7; color: #4b3a9a; } .badge.voided, .badge.cancelled { background: #f9dedb; color: #8f2a20; }
.flag { color: #8f2a20; font-weight: 600; }
.alert { background: #fdecea; border: 1px solid #f1b7b0; color: #6f1f17; border-radius: 8px; padding: .75rem 1rem; margin-bottom: 1rem; }
form.filters { display: flex; flex-wrap: wrap; gap: .75rem; align-items: end; margin-bottom: 1rem; }
label { display: grid; gap: .2rem; font-size: .8rem; color: var(--muted); }
input, select, button { font: inherit; padding: .4rem .6rem; border: 1px solid #c4cad2; border-radius: 6px; background: #fff; color: var(--ink); }
button { background: var(--ink); color: #fff; border-color: var(--ink); cursor: pointer; } button.plain { background: transparent; color: var(--accent); border: 0; padding: 0; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr)); gap: 1rem; }
dl { margin: 0; display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: .25rem 1rem; } dt { color: var(--muted); } dd { margin: 0; overflow-wrap: anywhere; }
.pager { margin-top: 1rem; display: flex; justify-content: space-between; }
.signin { max-width: 24rem; margin: 6rem auto; }
.signin form { display: grid; gap: .75rem; }
`);

export function layout(title: string, body: Html, opts: { signedIn?: boolean; shop?: string } = {}): Html {
  return html`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${title} · Archway orders</title><style>${CSS}</style></head>
<body><header class="bar"><strong>Archway orders</strong>${opts.shop ? html`<span class="muted">${opts.shop}</span>` : ""}<span class="grow"></span>
${opts.signedIn ? html`<form method="post" action="/admin/sign-out"><button class="plain" type="submit">Sign out</button></form>` : ""}</header>
<main>${body}</main></body></html>`;
}

export function signInPage(next: string, error?: string): Html {
  return layout("Sign in", html`<div class="signin card"><h1>Sign in</h1>
${error ? html`<div class="alert">${error}</div>` : ""}
<form method="post" action="/admin/sign-in"><input type="hidden" name="next" value="${next}">
<label>Your key (owner or staff)<input type="password" name="key" autocomplete="current-password" required autofocus></label>
<button type="submit">Sign in</button></form></div>`);
}

export function messagePage(title: string, message: string, shop?: string): Html {
  return layout(title, html`<h1>${title}</h1><p>${message}</p><p><a href="/admin/orders">Back to orders</a></p>`, { signedIn: true, shop });
}

const statusBadge = (status: string) => html`<span class="badge ${status}">${status.replace(/_/g, " ")}</span>`;

export type ListView = {
  shop: string; orders: OrderSummary[]; nextCursor: string | null; orgQuery: string;
  filters: { query: string; financialStatus: string; from: string; to: string };
};

export function listPage(v: ListView): Html {
  const link = (extra: Record<string, string>) => {
    const query = new URLSearchParams(v.orgQuery);
    for (const [k, val] of Object.entries({ query: v.filters.query, financial_status: v.filters.financialStatus, from: v.filters.from, to: v.filters.to, ...extra })) if (val) query.set(k, val);
    const text = query.toString();
    return `/admin/orders${text ? `?${text}` : ""}`;
  };
  const detail = (o: OrderSummary) => `/admin/orders/${o.number}${v.orgQuery ? `?${v.orgQuery}` : ""}`;
  const org = new URLSearchParams(v.orgQuery).get("org");
  const rows = v.orders.map((o) => html`<tr class="${o.attentionReason || o.hold?.reason ? "attention" : ""}">
<td><a href="${detail(o)}"><strong>${o.name}</strong></a></td>
<td>${when(o.created)}</td><td>${o.email}</td><td class="num">${o.lineCount}</td>
<td class="num">${money(o.totals.totalMinor, o.currency)}</td>
<td>${statusBadge(o.financialStatus)}${o.status === "cancelled" ? html` <span class="badge cancelled">cancelled</span>` : ""}</td>
<td>${o.hold?.reason && !o.hold.resolution ? html`<span class="flag" title="${o.hold.reason}">Needs attention: on hold</span>` : o.attentionReason ? html`<span class="flag" title="${o.attentionReason}">Needs attention</span>` : html`<span class="muted">none</span>`}</td></tr>`);
  return layout("Orders", html`<h1>Orders</h1>
<form class="filters" method="get" action="/admin/orders">${org ? html`<input type="hidden" name="org" value="${org}">` : ""}
<label>Search orders<input type="search" name="query" value="${v.filters.query}" maxlength="256"></label>
<label>Payment status<select name="financial_status"><option value="">Any</option>
${FINANCIAL_STATUSES.map((s) => html`<option value="${s}" ${s === v.filters.financialStatus ? raw("selected") : ""}>${s.replace(/_/g, " ")}</option>`)}</select></label>
<label>Created from<input type="date" name="from" value="${v.filters.from}"></label>
<label>Created to<input type="date" name="to" value="${v.filters.to}"></label>
<button type="submit">Filter</button></form>
${v.orders.length ? html`<table><thead><tr><th>Order</th><th>Created</th><th>Email</th><th class="num">Lines</th><th class="num">Total</th><th>Payment</th><th>Attention</th></tr></thead>
<tbody>${rows}</tbody></table>` : html`<div class="card muted">No orders match.</div>`}
<div class="pager"><span></span>${v.nextCursor ? html`<a href="${link({ cursor: v.nextCursor })}">Older orders</a>` : ""}</div>`, { signedIn: true, shop: v.shop });
}

function addressBlock(value: MailingAddress | null): Html {
  const lines = addressLines(value, { company: true });
  if (!lines.length) return html`<span class="muted">none</span>`;
  return html`${lines.map((line, i) => html`${i ? html`<br>` : ""}${line}`)}`;
}

export type DetailView = { shop: string; orgId: string; detail: OrderDetail; orgQuery: string };

export function detailPage({ shop, orgId, detail, orgQuery }: DetailView): Html {
  const stripeBase = dashboardBase(orgId);
  const { order, lines, discounts, paymentTransactions, refunds, customer, fulfillments, edits, returns: orderReturns } = detail;
  const c = order.currency;
  const m = (minor: string) => money(minor, c);
  // What Stripe took is in the currency Stripe reported, which differs from the checkout's exactly when the order is held for it.
  const stripeCurrency = paymentTransactions.find((p) => p.kind === "sale" && p.providerCurrency)?.providerCurrency ?? c;
  const t = order.totals;
  const name = customer ? [customer.firstName, customer.lastName].filter(Boolean).join(" ") : "";
  return layout(`Order ${order.name}`, html`
<p><a href="/admin/orders${orgQuery ? `?${orgQuery}` : ""}">&larr; All orders</a></p>
<h1>Order ${order.name} ${statusBadge(order.financialStatus)} ${order.status !== "open" ? statusBadge(order.status) : ""} ${statusBadge(order.fulfillmentStatus)}</h1>
${order.hold?.reason && !order.hold.resolution ? html`<div class="alert"><strong>On hold.</strong> No confirmation email is sent until a person ends the hold. ${order.hold.reason}</div>` : ""}
${order.hold?.resolution ? html`<div class="alert"><strong>Hold ended: ${order.hold.resolution}.</strong> By ${order.hold.resolvedBy}${order.hold.resolvedAt ? html` on ${when(order.hold.resolvedAt)}` : ""}. ${order.hold.note}</div>` : ""}
${order.attentionReason && order.attentionReason !== order.hold?.reason ? html`<div class="alert"><strong>Needs attention.</strong> ${order.attentionReason}</div>` : ""}
<div class="grid">
<div class="card"><dl><dt>Created</dt><dd>${when(order.created)}</dd><dt>Email</dt><dd>${order.email}</dd><dt>Phone</dt><dd>${order.phone ?? "none"}</dd>
<dt>Customer</dt><dd>${name || "none"}</dd><dt>Order id</dt><dd><code>${order.id}</code></dd><dt>Legacy id</dt><dd><code>${order.legacyId}</code></dd></dl></div>
<div class="card"><dl><dt>Subtotal</dt><dd>${m(t.subtotalMinor)}</dd><dt>Discount</dt><dd>${m(t.discountMinor)}</dd><dt>Shipping</dt><dd>${m(t.shippingMinor)}</dd>
<dt>Tax</dt><dd>${m(t.taxMinor)}</dd><dt><strong>Total</strong></dt><dd><strong>${m(t.totalMinor)}</strong></dd>
<dt>Captured</dt><dd>${m(t.capturedMinor)}</dd><dt>Refunded</dt><dd>${m(t.refundedMinor)}</dd><dt>Stripe charged</dt><dd>${order.stripeAmountTotalMinor === null ? "N/A" : money(order.stripeAmountTotalMinor, stripeCurrency)}</dd></dl></div>
<div class="card"><h2 style="margin-top:0">Ship to</h2>${addressBlock(order.shippingAddress)}
${order.shippingMethod && typeof order.shippingMethod === "object" ? html`<p class="muted">${(order.shippingMethod as { title?: string }).title ?? ""}</p>` : ""}
<h2>Bill to</h2>${addressBlock(order.billingAddress)}</div>
<div class="card"><h2 style="margin-top:0">Stripe</h2><dl><dt>Checkout session</dt><dd>${stripeLink(order.stripe.checkoutSessionId, stripeBase)}</dd>
<dt>Payment intent</dt><dd>${stripeLink(order.stripe.paymentIntentId, stripeBase)}</dd><dt>Charge</dt><dd>${stripeLink(order.stripe.chargeId, stripeBase)}</dd></dl>
<p class="muted">Links open the Stripe ${stripeBase.endsWith("/test") ? "test " : "live "}dashboard.</p></div></div>

<h2>Lines</h2>
<table><thead><tr><th>Product</th><th>SKU</th><th class="num">Qty</th><th class="num">Unit price</th><th class="num">Discount</th><th class="num">Line total</th></tr></thead><tbody>
${lines.map((l) => html`<tr><td><strong>${l.productTitle}</strong>${l.variantTitle && l.variantTitle !== "Default Title" ? html`<br><span class="muted">${l.variantTitle}</span>` : ""}</td>
<td>${l.sku ?? ""}</td><td class="num">${l.quantity}</td><td class="num">${m(l.unitPriceMinor)}</td><td class="num">${m(l.discountMinor)}</td>
<td class="num">${m((BigInt(l.unitPriceMinor) * BigInt(l.quantity) - BigInt(l.discountMinor)).toString())}</td></tr>`)}</tbody></table>

<h2>Fulfilment</h2>
${fulfillments.length ? html`<table><thead><tr><th>When</th><th>Status</th><th>Shipped by</th><th>Tracking</th><th>Items</th></tr></thead><tbody>
${fulfillments.map((f) => html`<tr><td>${when(f.created)}</td><td>${statusBadge(f.status)}</td><td>${f.provider}</td>
<td>${f.tracking.number ? html`${f.tracking.company ?? ""} <code>${f.tracking.number}</code>` : html`<span class="muted">none</span>`}</td>
<td>${(f.lines ?? []).map((fl) => { const l = lines.find((x) => x.id === fl.orderLineId); return `${fl.quantity} × ${l?.productTitle ?? "item"}`; }).join(", ")}</td></tr>`)}</tbody></table>`
    : html`<div class="card muted">Nothing has shipped yet.</div>`}

${edits.length ? html`<h2>Edits</h2><p class="muted">Current total ${m(order.currentTotalMinor)}${BigInt(order.amountOwedMinor) > 0n ? html`; ${m(order.amountOwedMinor)} is owed` : ""}. No money moves when an order is edited.</p>
<table><thead><tr><th>When</th><th>By</th><th>Changes</th><th class="num">Price difference</th></tr></thead><tbody>
${edits.map((e) => html`<tr><td>${when(e.created)}</td><td>${e.by}</td><td>${e.changes.map((c) => `${c.title}: ${c.fromQuantity} → ${c.toQuantity}`).join("; ")}</td><td class="num">${m(e.priceDifferenceMinor)}</td></tr>`)}</tbody></table>` : ""}

${discounts.length ? html`<h2>Discounts</h2><table><thead><tr><th>Code</th><th>Kind</th><th class="num">Amount</th></tr></thead><tbody>
${discounts.map((d) => html`<tr><td><code>${d.code}</code></td><td>${d.kind === "percentage" ? `${d.percentOff}% off` : "fixed amount"}</td><td class="num">${m(d.amountMinor)}</td></tr>`)}</tbody></table>` : ""}

<h2>Payments</h2>
${paymentTransactions.length ? html`<table><thead><tr><th>When</th><th>Kind</th><th>Status</th><th class="num">Amount</th><th>Payment method</th></tr></thead><tbody>
${paymentTransactions.map((p) => html`<tr><td>${when(p.created)}</td><td>${p.kind}</td><td>${statusBadge(p.status)}</td><td class="num">${money(p.amountMinor, p.providerCurrency ?? p.currency)}</td><td>${p.provider === "gift_card" ? "Gift card" : p.provider === "store_credit" ? "Store credit" : stripeLink(p.stripeObjectId, stripeBase)}</td></tr>`)}</tbody></table>`
    : html`<div class="card muted">No payment recorded yet.</div>`}

${refunds.length ? html`<h2>Refunds</h2><table><thead><tr><th>When</th><th>Status</th><th class="num">Amount</th><th>Reason</th><th>Stripe</th></tr></thead><tbody>
${refunds.map((r) => html`<tr><td>${when(r.created)}</td><td>${statusBadge(r.status)}</td><td class="num">${m(r.amountMinor)}</td><td>${r.reason ?? ""}</td><td>${stripeLink(r.stripeRefundId, stripeBase)}</td></tr>`)}</tbody></table>` : ""}

${orderReturns.length ? html`<h2>Returns &amp; Exchanges</h2><table><thead><tr><th>Return</th><th>Status</th><th>Returned</th><th>Exchange</th><th class="num">Net difference</th></tr></thead><tbody>
${orderReturns.map((r) => html`<tr><td><strong>${r.name}</strong></td><td>${statusBadge(r.status.toLowerCase())}</td>
<td>${r.returnLineItems.map((l) => `${l.quantity} × ${l.lineItem?.title ?? "item"}`).join(", ")}</td>
<td>${r.exchangeLineItems.length ? r.exchangeLineItems.map((e) => `${e.quantity} × ${e.title}`).join(", ") : html`<span class="muted">none</span>`}</td>
<td class="num">${m(r.financialSummary.netDifferenceMinor)}</td></tr>`)}</tbody></table>` : ""}

${order.tags.length ? html`<p>${order.tags.map((t) => html`<span class="badge">${t}</span> `)}</p>` : ""}
${order.cancelledAt ? html`<div class="alert"><strong>Cancelled</strong> (${order.cancelReason ?? "no reason"}); stock ${order.cancelRestock ? "put back on sale" : "written off"}.</div>` : ""}
${order.note ? html`<h2>Note</h2><div class="card">${order.note}</div>` : ""}`, { signedIn: true, shop });
}
