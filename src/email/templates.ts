// What the shop says to a shopper. Each render takes plain data and returns the subject, an HTML part and a text part.
// Every value that came from a person or a catalog (shop, product and variant names, address, discount codes) goes through
// `esc` before it reaches HTML. The text part is plain text and carries the same facts.
import { addressLines as addressLinesOf } from "../orders/address.ts";
import type { MailingAddress } from "../orders/address.ts";
import { displayOrderName } from "../orders/name.ts";
import { fractionDigits } from "../format.ts";
import { escapeHtml } from "../http/html.ts";
import { visibleLineAttributes } from "../line-attributes.ts";
import type { LineAttribute } from "../line-attributes.ts";

export type OrderMail = {
  /** A signed link to the order status page, when the shop has customer accounts set up. */
  statusUrl?: string;
  shopName: string;
  number: number;
  displayName?: string | null;
  currency: string;
  /** `discountMinor` is the line's persisted discount (order_lines.discount_minor), for the Liquid line_item fields. */
  lines: { title: string; variantTitle: string; quantity: number; unitMinor: bigint; discountMinor?: bigint; attributes?: LineAttribute[] }[];
  discounts: { code: string; amountMinor: bigint }[];
  subtotalMinor: bigint;
  discountMinor: bigint;
  shippingMinor: bigint;
  taxesIncluded?: boolean;
  taxMinor: bigint;
  totalMinor: bigint;
  /** Gift cards this order bought: each code, shown to the buyer. */
  giftCards?: { code: string; amountMinor: bigint }[];
  /** Where the order ships, as the order keeps it. */
  shippingAddress: MailingAddress | null;
  thanksUrl?: string;
};

export type RefundMail = {
  shopName: string;
  number: number;
  displayName?: string | null;
  currency: string;
  refundMinor: bigint;
  refundedTotalMinor: bigint;
  orderTotalMinor: bigint;
  thanksUrl?: string;
};

export type OrderEditMail = {
  shopName: string;
  number: number;
  currency: string;
  /** What the edit put on the order, and what it took off (the quantity taken off). */
  added: { title: string; quantity: number }[];
  removed: { title: string; quantity: number }[];
  /** What the edit did to the order's price (negative when it fell), and the order's total now. */
  differenceMinor: bigint;
  totalMinor: bigint;
  thanksUrl?: string;
  statusUrl?: string;
};

export type Rendered = { subject: string; html: string; text: string };

export const esc = escapeHtml;

/** A header value is one line. */
export const oneLine = (value: string): string => value.replace(/[\r\n\u2028\u2029]+/g, " ").trim();

export function formatMoney(minor: bigint, currency: string): string {
  const digits = fractionDigits(currency);
  const amount = Number(minor) / 10 ** digits;
  let text: string;
  try {
    text = new Intl.NumberFormat("en-US", { style: "currency", currency, currencyDisplay: "narrowSymbol" }).format(amount);
  } catch {
    text = amount.toFixed(digits); // a currency code Intl does not know
  }
  return `${text} ${currency}`;
}

/** The address as display lines. Each is one line of text; the country is its code. */
export function addressLines(address: MailingAddress | null | undefined): string[] {
  return addressLinesOf(address, { country: "code" }).map(oneLine).filter(Boolean);
}

export const hideVariant = (title: string) => !title || title === "Default Title";
/** A line's visible properties (visibleLineAttributes), one per line under the variant: in HTML, and in text indented under the item. */
const propsHtml = (attributes: LineAttribute[] | undefined) =>
  visibleLineAttributes(attributes).map((a) => `<br><span style="color:#4a4a4a;">${esc(a.key)}: ${esc(a.value)}</span>`).join("");
const propsText = (attributes: LineAttribute[] | undefined) => visibleLineAttributes(attributes).map((a) => `\n  ${a.key}: ${a.value}`).join("");
const lineTotal = (l: OrderMail["lines"][number]) => l.unitMinor * BigInt(l.quantity);

export const CSS = {
  body: "margin:0;padding:24px 12px;background:#f4f4f2;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#1a1a1a;",
  card: "max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #d9d9d4;padding:24px;",
  cell: "padding:8px 0;border-bottom:1px solid #e5e5e0;vertical-align:top;",
  right: "text-align:right;white-space:nowrap;padding-left:12px;",
  link: "color:#0b4fb3;",
};

export const page = (title: string, shopName: string, inner: string): string => `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title></head>
<body style="${CSS.body}">
<div style="${CSS.card}">
<p style="margin:0 0 16px;font-size:14px;letter-spacing:.04em;text-transform:uppercase;color:#4a4a4a;">${esc(shopName)}</p>
${inner}
</div>
</body>
</html>
`;

const totalsRow = (label: string, value: string, strong = false) =>
  `<tr><th scope="row" style="${CSS.cell}text-align:left;font-weight:${strong ? 700 : 400};">${label}</th><td style="${CSS.cell}${CSS.right}font-weight:${strong ? 700 : 400};">${value}</td></tr>`;

export function renderOrderConfirmation(m: OrderMail): Rendered {
  const plain = (minor: bigint) => formatMoney(minor, m.currency);
  const money = (minor: bigint) => esc(plain(minor));
  const subject = oneLine(`Order ${displayOrderName(m)} confirmed`);
  const address = addressLines(m.shippingAddress);

  const rows = m.lines.map((l) => {
    const variant = hideVariant(l.variantTitle) ? "" : `<br><span style="color:#4a4a4a;">${esc(l.variantTitle)}</span>`;
    return `<tr><td style="${CSS.cell}">${esc(l.title)}${variant}${propsHtml(l.attributes)}<br><span style="color:#4a4a4a;">Quantity: ${l.quantity}</span></td><td style="${CSS.cell}${CSS.right}">${money(lineTotal(l))}</td></tr>`;
  }).join("\n");

  const totals = [
    totalsRow("Subtotal", money(m.subtotalMinor)),
    ...(m.discountMinor > 0n
      ? [totalsRow(`Discount${m.discounts.length ? ` (${m.discounts.map((d) => esc(d.code)).join(", ")})` : ""}`, `&minus;${money(m.discountMinor)}`)]
      : []),
    totalsRow("Shipping", money(m.shippingMinor)),
    totalsRow(m.taxesIncluded ? "Included tax" : "Tax", money(m.taxMinor)),
    totalsRow("Total", money(m.totalMinor), true),
  ].join("\n");

  const addressHtml = address.length
    ? `<h2 style="font-size:18px;margin:24px 0 8px;">Shipping address</h2>\n<p style="margin:0;">${address.map(esc).join("<br>")}</p>`
    : "";

  const cards = m.giftCards ?? [];
  const cardsHtml = cards.length ? `\n<h2 style="font-size:18px;margin:24px 0 8px;">Your gift cards</h2>\n${cards.map((g) => `<p style="margin:0 0 4px;"><code>${esc(g.code)}</code> &middot; ${money(g.amountMinor)}</p>`).join("\n")}` : "";
  const html = page(subject, m.shopName, `<h1 style="font-size:24px;margin:0 0 8px;">Thank you for your order</h1>
<p style="margin:0 0 16px;">Order <strong>${esc(displayOrderName(m))}</strong> is confirmed. We will email you again if anything changes.</p>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
<caption style="text-align:left;font-size:18px;font-weight:700;padding-bottom:8px;">Items</caption>
<thead><tr><th scope="col" style="${CSS.cell}text-align:left;font-weight:700;">Item</th><th scope="col" style="${CSS.cell}${CSS.right}font-weight:700;">Price</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-top:16px;">
<caption style="text-align:left;font-size:18px;font-weight:700;padding-bottom:8px;">Order summary</caption>
${totals}
</table>
${addressHtml}${cardsHtml}
${m.thanksUrl ? `<p style="margin:24px 0 0;"><a href="${esc(m.thanksUrl)}" style="${CSS.link}">View your order confirmation page</a></p>` : ""}${m.statusUrl ? `\n<p style="margin:8px 0 0;"><a href="${esc(m.statusUrl)}" style="${CSS.link}">Check your order status</a></p>` : ""}`);

  const text = [
    `${m.shopName}`,
    "",
    `Thank you for your order. Order ${displayOrderName(m)} is confirmed.`,
    "",
    "Items",
    ...m.lines.map((l) => `- ${l.title}${hideVariant(l.variantTitle) ? "" : ` (${l.variantTitle})`}, quantity ${l.quantity}: ${plain(lineTotal(l))}${propsText(l.attributes)}`),
    "",
    `Subtotal: ${plain(m.subtotalMinor)}`,
    ...(m.discountMinor > 0n ? [`Discount${m.discounts.length ? ` (${m.discounts.map((d) => d.code).join(", ")})` : ""}: -${plain(m.discountMinor)}`] : []),
    `Shipping: ${plain(m.shippingMinor)}`,
    `${m.taxesIncluded ? "Included tax" : "Tax"}: ${plain(m.taxMinor)}`,
    `Total: ${plain(m.totalMinor)}`,
    ...(address.length ? ["", "Shipping address", ...address] : []),
    ...(cards.length ? ["", "Your gift cards", ...cards.map((g) => `${g.code}: ${plain(g.amountMinor)}`)] : []),
    "",
    ...(m.thanksUrl ? [`View your order confirmation page: ${m.thanksUrl}`] : []),
    ...(m.statusUrl ? [`Check your order status: ${m.statusUrl}`] : []),
    "",
  ].join("\n");

  return { subject, html, text };
}

export function renderRefundNotice(m: RefundMail): Rendered {
  const plain = (minor: bigint) => formatMoney(minor, m.currency);
  const money = (minor: bigint) => esc(plain(minor));
  const subject = oneLine(`Refund for order ${displayOrderName(m)}`);
  const full = m.refundedTotalMinor >= m.orderTotalMinor;

  const html = page(subject, m.shopName, `<h1 style="font-size:24px;margin:0 0 8px;">Your refund is on its way</h1>
<p style="margin:0 0 16px;">We refunded <strong>${money(m.refundMinor)}</strong> for order <strong>${esc(displayOrderName(m))}</strong>. It can take 5 to 10 business days to appear on your statement.</p>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
<caption style="text-align:left;font-size:18px;font-weight:700;padding-bottom:8px;">Refund summary</caption>
${totalsRow("This refund", money(m.refundMinor))}
${totalsRow(full ? "Refunded in total (the whole order)" : "Refunded in total", money(m.refundedTotalMinor))}
${totalsRow("Order total", money(m.orderTotalMinor), true)}
</table>
${m.thanksUrl ? `<p style="margin:24px 0 0;"><a href="${esc(m.thanksUrl)}" style="${CSS.link}">View your order</a></p>` : ""}`);

  const text = [
    m.shopName,
    "",
    `We refunded ${plain(m.refundMinor)} for order ${displayOrderName(m)}. It can take 5 to 10 business days to appear on your statement.`,
    "",
    `This refund: ${plain(m.refundMinor)}`,
    `Refunded in total${full ? " (the whole order)" : ""}: ${plain(m.refundedTotalMinor)}`,
    `Order total: ${plain(m.orderTotalMinor)}`,
    "",
    ...(m.thanksUrl ? [`View your order: ${m.thanksUrl}`] : []),
    "",
  ].join("\n");

  return { subject, html, text };
}

/** "Your order was changed": what was added and taken off, what that did to the price, and the new total. Staff notes are internal and never appear. */
export function renderOrderEditNotice(m: OrderEditMail): Rendered {
  const plain = (minor: bigint) => formatMoney(minor, m.currency);
  const money = (minor: bigint) => esc(plain(minor));
  const subject = oneLine(`Changes to order #${m.number}`);
  const signed = (minor: bigint) => (minor < 0n ? `-${plain(-minor)}` : `+${plain(minor)}`);
  const list = (heading: string, items: { title: string; quantity: number }[]) => items.length
    ? `<h2 style="font-size:18px;margin:16px 0 8px;">${heading}</h2>\n<ul style="margin:0 0 8px;padding-left:20px;">${items.map((i) => `<li>${esc(i.title)}, quantity ${i.quantity}</li>`).join("")}</ul>`
    : "";

  const html = page(subject, m.shopName, `<h1 style="font-size:24px;margin:0 0 8px;">Your order was changed</h1>
<p style="margin:0 0 16px;">We made changes to order <strong>#${m.number}</strong>.</p>
${list("Added", m.added)}
${list("Taken off", m.removed)}
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin-top:16px;">
${totalsRow("Change in price", esc(signed(m.differenceMinor)))}
${totalsRow("Order total now", money(m.totalMinor), true)}
</table>
${m.thanksUrl ? `<p style="margin:24px 0 0;"><a href="${esc(m.thanksUrl)}" style="${CSS.link}">View your order</a></p>` : ""}${m.statusUrl ? `\n<p style="margin:8px 0 0;"><a href="${esc(m.statusUrl)}" style="${CSS.link}">Check your order status</a></p>` : ""}`);

  const text = [
    m.shopName,
    "",
    `We made changes to order #${m.number}.`,
    ...(m.added.length ? ["", "Added", ...m.added.map((i) => `- ${i.title}, quantity ${i.quantity}`)] : []),
    ...(m.removed.length ? ["", "Taken off", ...m.removed.map((i) => `- ${i.title}, quantity ${i.quantity}`)] : []),
    "",
    `Change in price: ${signed(m.differenceMinor)}`,
    `Order total now: ${plain(m.totalMinor)}`,
    "",
    ...(m.thanksUrl ? [`View your order: ${m.thanksUrl}`] : []),
    ...(m.statusUrl ? [`Check your order status: ${m.statusUrl}`] : []),
    "",
  ].join("\n");

  return { subject, html, text };
}

export type ShippingMail = {
  shopName: string;
  number: number;
  displayName?: string | null;
  items: { title: string; variantTitle: string; quantity: number; attributes?: LineAttribute[] }[];
  trackingCompany: string | null;
  trackingNumber: string | null;
  /** Only an http(s) link is ever shown: the tracking URL is typed by a person or comes from a provider. */
  trackingUrl: string | null;
  statusUrl?: string;
  thanksUrl?: string;
};

const httpLink = (value: string | null): string | null => {
  if (!value) return null;
  try { const u = new URL(value); return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null; } catch { return null; }
};

function shippingBody(m: ShippingMail, heading: string, intro: string): Rendered {
  const link = httpLink(m.trackingUrl);
  const orderLink = m.statusUrl ?? m.thanksUrl;
  const subject = oneLine(heading === "update" ? `Shipping update for order ${displayOrderName(m)}` : `Order ${displayOrderName(m)} has shipped`);
  const tracking = m.trackingNumber || link
    ? `<h2 style="font-size:18px;margin:24px 0 8px;">Tracking</h2>\n<p style="margin:0;">${m.trackingCompany ? `${esc(m.trackingCompany)}<br>` : ""}${m.trackingNumber ? `Tracking number: <strong>${esc(m.trackingNumber)}</strong>` : ""}${link ? `<br><a href="${esc(link)}" style="${CSS.link}">Track your package</a>` : ""}</p>`
    : "";
  const rows = m.items.map((i) => `<tr><td style="${CSS.cell}">${esc(i.title)}${hideVariant(i.variantTitle) ? "" : `<br><span style="color:#4a4a4a;">${esc(i.variantTitle)}</span>`}${propsHtml(i.attributes)}</td><td style="${CSS.cell}${CSS.right}">Quantity: ${i.quantity}</td></tr>`).join("\n");
  const html = page(subject, m.shopName, `<h1 style="font-size:24px;margin:0 0 8px;">${heading === "update" ? "Your tracking information changed" : "Your order is on its way"}</h1>
<p style="margin:0 0 16px;">${esc(intro)}</p>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
<caption style="text-align:left;font-size:18px;font-weight:700;padding-bottom:8px;">In this shipment</caption>
<tbody>
${rows}
</tbody>
</table>
${tracking}
${orderLink ? `<p style="margin:24px 0 0;"><a href="${esc(orderLink)}" style="${CSS.link}">Check your order status</a></p>` : ""}`);
  const text = [
    m.shopName, "", intro, "", "In this shipment",
    ...m.items.map((i) => `- ${i.title}${hideVariant(i.variantTitle) ? "" : ` (${i.variantTitle})`}, quantity ${i.quantity}${propsText(i.attributes)}`),
    ...(m.trackingNumber || link ? ["", "Tracking", ...(m.trackingCompany ? [m.trackingCompany] : []), ...(m.trackingNumber ? [`Tracking number: ${m.trackingNumber}`] : []), ...(link ? [`Track your package: ${link}`] : [])] : []),
    ...(orderLink ? ["", `Check your order status: ${orderLink}`] : []), "",
  ].join("\n");
  return { subject, html, text };
}

export const renderShippingConfirmation = (m: ShippingMail): Rendered => shippingBody(m, "shipped", `Order ${displayOrderName(m)} has shipped. Here is what is in this shipment and how to follow it.`);
export const renderShippingUpdate = (m: ShippingMail): Rendered => shippingBody(m, "update", `The tracking information for your shipment of order ${displayOrderName(m)} changed. This is the current information.`);

export type DisputeMail = { shopName: string; number: number; disputeId: string; kind: string; amount: string; currency: string; reason: string; dueBy: string | null };
/** To the shop's staff: a payment was disputed. The amount is already taken from the shop's balance, and the evidence is due by the date given. */
export function renderDisputeNotice(m: DisputeMail): Rendered {
  const what = m.kind === "inquiry" ? "inquiry" : "chargeback";
  const due = m.dueBy ? m.dueBy.slice(0, 10) : "not stated";
  const lines = [`A ${what} was opened on order #${m.number}.`, `Amount: ${m.amount} ${m.currency}`, `Reason: ${m.reason}`, `Evidence due by: ${due}`, `Dispute: ${m.disputeId}`,
    "Answer it in the Stripe dashboard before the date. An unanswered dispute is lost."];
  return { subject: `Payment dispute on order #${m.number} (${m.amount} ${m.currency})`, text: lines.join("\n"),
    html: page("Payment dispute", m.shopName, lines.map((l) => `<p>${esc(l)}</p>`).join("")) };
}

/** Short event notices have the same escaped HTML and plain-text content. */
export function renderNotice(shopName: string, heading: string, paragraphs: string[], link?: {label: string; url: string}): Rendered {
  const subject = oneLine(heading);
  const url = link && httpLink(link.url);
  const body = paragraphs.map(p => `<p>${esc(p)}</p>`).join("\n");
  const action = url && link ? `<p><a href="${esc(url)}">${esc(link.label)}</a></p>` : "";
  return {
    subject, html: page(subject, shopName, `<h1>${esc(subject)}</h1>${body}${action}`),
    text: [shopName, subject, ...paragraphs, ...(url && link ? [`${link.label}: ${url}`] : [])].join("\n\n"),
  };
}
