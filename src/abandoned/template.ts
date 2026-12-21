// The abandoned-checkout reminder: what is waiting in the cart and where to go on. Text and HTML, like the other mails (src/email/templates.ts).
import { CSS, esc, formatMoney, hideVariant, oneLine, page } from "../email/templates.ts";
import type { Rendered } from "../email/templates.ts";

export type AbandonedMail = {
  shopName: string;
  currency: string;
  lines: { title: string; variantTitle: string; quantity: number; unitMinor: bigint }[];
  subtotalMinor: bigint;
  /** The shop's cart page, when the shop's address is set. Without it the mail has no link. */
  resumeUrl?: string;
};

export function renderAbandonedCheckout(m: AbandonedMail): Rendered {
  const plain = (minor: bigint) => formatMoney(minor, m.currency);
  const subject = oneLine(`You left something in your cart at ${m.shopName || "our shop"}`);
  const rows = m.lines.map((l) => {
    const variant = hideVariant(l.variantTitle) ? "" : `<br><span style="color:#4a4a4a;">${esc(l.variantTitle)}</span>`;
    return `<tr><td style="${CSS.cell}">${esc(l.title)}${variant}<br><span style="color:#4a4a4a;">Quantity: ${l.quantity}</span></td><td style="${CSS.cell}${CSS.right}">${esc(plain(l.unitMinor * BigInt(l.quantity)))}</td></tr>`;
  }).join("\n");
  const link = m.resumeUrl ? `<p style="margin:24px 0 0;"><a href="${esc(m.resumeUrl)}" style="${CSS.link}">Return to your cart</a></p>` : "";
  const html = page(subject, m.shopName, `<h1 style="font-size:24px;margin:0 0 8px;">Still thinking it over?</h1>
<p style="margin:0 0 16px;">You started checking out and did not finish. Your items are below. We cannot hold stock for you, so they may sell out.</p>
<table width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
<caption style="text-align:left;font-size:18px;font-weight:700;padding-bottom:8px;">In your cart</caption>
<tbody>
${rows}
</tbody>
</table>
<p style="margin:16px 0 0;"><strong>Subtotal: ${esc(plain(m.subtotalMinor))}</strong></p>
${link}
<p style="margin:24px 0 0;font-size:14px;color:#4a4a4a;">This is the only reminder we will send about this cart.</p>`);
  const text = [
    m.shopName, "",
    "You started checking out and did not finish. We cannot hold stock for you, so these items may sell out.", "",
    "In your cart",
    ...m.lines.map((l) => `- ${l.title}${hideVariant(l.variantTitle) ? "" : ` (${l.variantTitle})`}, quantity ${l.quantity}: ${plain(l.unitMinor * BigInt(l.quantity))}`),
    "", `Subtotal: ${plain(m.subtotalMinor)}`,
    ...(m.resumeUrl ? ["", `Return to your cart: ${m.resumeUrl}`] : []),
    "", "This is the only reminder we will send about this cart.", "",
  ].join("\n");
  return { subject, html, text };
}
