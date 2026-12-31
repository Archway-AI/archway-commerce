// The order status page: GET /orders/status/:orgId/:legacyId?sig=... . The link is signed with the server secret (crypto.ts), so the
// holder of the email can open it without signing in, and nobody can build one for another order. It only reads. It is the page the
// confirmation email links to and the `statusPageUrl` of an order in the Customer Account API.
import { linePrice, shopperPrices } from "../orders/imported-refunds.ts";
import { addressLines as addressLinesOf } from "../orders/address.ts";
import { pageCsp } from "../fulfillment/packing-slip.ts";
import { invoiceHtml, invoicesOf } from "../orders/invoice.ts";
import { shopperFlag } from "../orders/attention.ts";
import { displayOrderName } from "../orders/name.ts";
import { and, asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import type { Db } from "../db/client.ts";
import { customers, fulfillmentLines, fulfillments, orderDiscounts, orderLines, orders, refunds } from "../db/schema.ts";
import { esc, formatMoney, logoHosts, page, summaryParts } from "../checkout/pages.ts";
import { downloadsHtml } from "../checkout/thanks-page.ts";
import { buyerLinks } from "../digital/store.ts";
import { imageHosts, loadLineImages, shopBrand } from "../checkout/checkout-page.ts";
import { multiplyMinor } from "../money/money.ts";
import { bindOrg, orgScope } from "../db/org-scope.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import type { CustomerDeps } from "./config.ts";
import { orderStatusLinkValid } from "./crypto.ts";
import { hasOtherReason } from "../reconcile/store.ts";
import { clientOf, pageHeaders } from "./http.ts";
import { listReturns } from "../returns/store.ts";
import { pageBlocks } from "../checkout/block-page.ts";
import { withThemeCsp } from "../checkout/theme.ts";
import { shopThemeRender } from "../shop/checkout-theme.ts";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const PAYMENT: Record<string, string> = {
  pending: "Payment is processing", authorized: "Payment authorized", paid: "Paid", partially_refunded: "Partly refunded", refunded: "Refunded", voided: "Payment voided",
};
const SHIPPING: Record<string, string> = { unfulfilled: "Not shipped yet", partial: "Partly shipped", fulfilled: "On its way" };

const safeUrl = (value: string | null): string | null => {
  if (!value) return null;
  try { const url = new URL(value); return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null; } catch { return null; }
};

export function orderStatusRoutes(db: Db, deps: CustomerDeps, limiter = makeLimiter): Hono {
  const app = new Hono();
  app.use("*", orgScope());
  const bad = limiter({ name: "order-status", max: 20, windowMs: 10 * 60_000, now: () => deps.now().getTime() });
  const notFoundPage = (shopName?: string | null) => page("Order not found", `<main id="main" class="narrow"><div class="card"><h1>We could not find that order</h1>
<p role="alert">This link is not valid. Use the link in your order email, or sign in to see your orders.</p><p><a class="button" href="${esc(deps.storefrontUrl)}">Back to the shop</a></p></div></main>`,
  { shopName, homeUrl: deps.storefrontUrl });

  const path = "/orders/status/:orgId/:legacyId{[0-9]{1,18}}";
  app.on("GET", [path, `${path}/receipt`], async (c) => {
    pageHeaders(c);
    const receipt = c.req.path.endsWith("/receipt");
    if (receipt) {
      c.header("Referrer-Policy", "no-referrer");
      c.header("Content-Security-Policy", pageCsp());
    }
    const orgId = c.req.param("orgId").toLowerCase();
    const legacyId = BigInt(c.req.param("legacyId"));
    const client = clientOf(c);
    const refuse = async () => {
      if (client) await bad.fail(client);
      return c.html(notFoundPage(), 404);
    };
    if (client && (await bad.retryAfterSeconds(client)) > 0) return c.html(notFoundPage(), 429);
    if (!deps.secret || !UUID.test(orgId)) return await refuse();
    // The org in the path is a routing hint: the link's signature is checked against that org's order before anything is shown.
    bindOrg(orgId);

    const [order] = await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.legacyId, legacyId)));
    // The signature covers the order's expiry and link epoch (L1), so it is checked against the order as it stands: a revoked or lapsed link is a plain "not found".
    const sig = c.req.query("sig") ?? "";
    const exp = c.req.query("exp") ?? "";
    if (!order || !orderStatusLinkValid(deps.secret, order, sig, exp, deps.now())) return await refuse();
    const [customer] = order.customerId ? await db.select({ redactedAt: customers.redactedAt }).from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, order.customerId))) : [];
    if (customer?.redactedAt) return await refuse();
    if (receipt) {
      const invoices = await invoicesOf(db, orgId, [order.id], false, []);
      return c.html(invoiceHtml(invoices));
    }
    const brand = await shopBrand(db, orgId);
    const downloads = await buyerLinks(db, order, deps.secret, deps.publicUrl, deps.now());
    const [lines, shipments, shipmentLines, refundRows, returnRows, discounts] = await Promise.all([
      db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id))).orderBy(asc(orderLines.productTitle), asc(orderLines.variantTitle), asc(orderLines.id)),
      db.select().from(fulfillments).where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.orderId, order.id))).orderBy(asc(fulfillments.createdAt), asc(fulfillments.id)),
      db.select().from(fulfillmentLines).where(and(eq(fulfillmentLines.orgId, orgId), eq(fulfillmentLines.orderId, order.id))),
      db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, order.id), eq(refunds.status, "succeeded"))).orderBy(asc(refunds.createdAt), asc(refunds.id)),
      listReturns(db, orgId, { orderId: order.id, limit: 50 }),
      db.select({ code: orderDiscounts.code }).from(orderDiscounts).where(and(eq(orderDiscounts.orgId, orgId), eq(orderDiscounts.orderId, order.id))),
    ]);
    // The thumbnails are the products' own images, on the shop's image host: the page's policy names those hosts and the logo's.
    const images = await loadLineImages(db, orgId, lines);
    pageHeaders(c, "'self'", [...new Set([...imageHosts(images), ...logoHosts(brand.logoUrl)])]);
    const cur = order.currency;
    const fm = (minor: bigint) => esc(formatMoney(minor, cur));
    const title = new Map(lines.map((l) => [l.id, `${l.productTitle}${l.variantTitle && l.variantTitle !== "Default Title" ? ` (${l.variantTitle})` : ""}`]));
    const when = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
    const cancelled = order.status === "cancelled";
    const canRequestReturn = !cancelled && (order.financialStatus === "paid" || order.financialStatus === "partially_refunded");
    const grant = new URLSearchParams({ sig, exp });
    const returnPortalHref = `/orders/status/${orgId}/${order.legacyId}/return?${grant}`;
    const receiptHref = `/orders/status/${orgId}/${order.legacyId}/receipt?${grant}`;
    const RETURN_STATUS_LABEL: Record<string, string> = { REQUESTED: "Return requested", OPEN: "Return approved", DECLINED: "Return declined", CLOSED: "Return closed", CANCELED: "Return canceled" };
    const box = (id: string, heading: string, inner: string, cls = "box") => `<section class="${cls}" aria-labelledby="${id}"><h2 id="${id}">${heading}</h2>${inner}</section>`;
    const returnsHtml = returnRows.length
      ? box("returns-h", "Returns &amp; Exchanges", `<ul class="plain-list" data-testid="returns">${returnRows.map((r) => {
          const itemsText = r.returnLineItems.map((l) => `${l.quantity} × ${esc(l.lineItem?.title ?? "Item")}`).join(", ");
          const exText = r.exchangeLineItems.length
            ? ` · Exchange for ${r.exchangeLineItems.map((e) => `${e.quantity} × ${esc(e.title)}${e.variantTitle && e.variantTitle !== "Default Title" ? ` (${esc(e.variantTitle)})` : ""}`).join(", ")}`
            : "";
          const pendingPay = r.settlements.find((s) => s.direction === "charge" && s.status === "pending" && s.paymentUrl);
          const payUrl = pendingPay ? safeUrl(pendingPay.paymentUrl) : null;
          const declineText = r.decline ? ` · Reason: ${esc(r.decline.reason.replace(/_/g, " ").toLowerCase())}${r.decline.note ? ` (${esc(r.decline.note)})` : ""}` : "";
          return `<li><strong>${esc(r.name)}</strong> · ${esc(RETURN_STATUS_LABEL[r.status] ?? r.status)} · ${itemsText}${exText}${declineText}${payUrl ? ` · <a href="${esc(payUrl)}" rel="noopener noreferrer">Pay exchange balance (${fm(BigInt(pendingPay!.amountMinor))})</a>` : ""}</li>`;
        }).join("")}</ul>`)
      : "";
    // Each shipment is a card: what it is, what is in it, and its tracking (a link only when the address is http or https). The link is on the
    // tracking number, or on the carrier's name when the carrier gave no number.
    const shipmentsHtml = shipments.length === 0 ? "<p>No shipments yet.</p>" : `<ul class="shipment-list" data-testid="shipments">${shipments.map((f) => {
      const items = shipmentLines.filter((l) => l.fulfillmentId === f.id).map((l) => `${l.quantity} × ${esc(title.get(l.orderLineId) ?? "Item")}`).join(", ");
      const url = safeUrl(f.trackingUrl);
      const linked = (text: string) => (url && text ? `<a href="${esc(url)}" rel="noopener noreferrer">${text}</a>` : text);
      const company = f.trackingCompany ? esc(f.trackingCompany) : "";
      const number = f.trackingNumber?.match(/.{1,12}/gsu)?.map(esc).join("<wbr>");
      const track = number ? [company, linked(number)].filter(Boolean).join(" ") : linked(company || (url ? "Track shipment" : ""));
      return `<li class="shipment"><p class="shipment-state"><strong>${esc(f.status === "success" ? "Shipped" : f.status === "cancelled" ? "Cancelled" : "Preparing")}</strong></p>${items ? `<p class="shipment-items">${items}</p>` : ""}${track ? `<p class="tracking">${track}</p>` : ""}</li>`;
    }).join("")}</ul>`;
    const shipTo = addressLinesOf(order.shippingAddress);
    const summary = summaryParts({
      currency: cur,
      lines: lines.map((l) => {
        const image = l.variantId ? images.get(l.variantId) : undefined;
        return { title: l.productTitle, variantTitle: l.variantTitle, quantity: l.quantity, lineMinor: multiplyMinor(linePrice(order, l).unitMinor, BigInt(l.quantity)), imageUrl: image?.url, imageAlt: image?.alt ?? l.productTitle, attributes: l.attributes };
      }),
      ...shopperPrices(order), discountMinor: order.discountMinor, discountCodes: discounts.map((d) => d.code), taxMinor: order.taxMinor, tipMinor: order.tipMinor, totalMinor: order.totalMinor,
    }, "status");
    const tracking = shipments.filter(f => f.status !== "cancelled").map(f => safeUrl(f.trackingUrl)).find(Boolean);
    const updated = order.updatedAt.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC", timeZoneName: "short" });

    const blocks = await pageBlocks(db, {
      orgId, checkoutId: order.checkoutId, orderId: order.id, slots: ["order_status_after_details"],
    }, deps, deps.secret);
    const body = `<div class="layout thanks" id="status-root">
<main id="main" class="form-col"><div class="thanks-col">
<h1>Order ${esc(displayOrderName(order))}</h1>
${box("shipments-h", "Delivery", `
${tracking && !cancelled ? `<a class="button" href="${esc(tracking)}" rel="noopener noreferrer">Track shipment</a>` : ""}
<dl class="details">
<div><dt>Status</dt><dd${!cancelled && order.fulfillmentStatus === "fulfilled" ? ' class="on-way"' : ""} data-testid="fulfillment-status">${esc(cancelled ? "Cancelled" : SHIPPING[order.fulfillmentStatus] ?? order.fulfillmentStatus)}</dd></div>
<div><dt>Last update</dt><dd>${esc(updated)}</dd></div>
</dl>
<dl class="details"><dt class="sr-only">Shipments</dt><dd>${shipmentsHtml}</dd></dl>`, "box shipments")}
${hasOtherReason(shopperFlag(order.attentionReason)) ? `<p role="status">We are reviewing this order and will email you if we need anything.</p>` : ""}
${downloadsHtml(downloads, "status-downloads-h")}
<aside class="summary" data-archway-slot="order-summary" aria-label="Order summary">
<div class="summary-body"><h2>Items</h2>${summary.items}</div>
</aside>
${box("status-h", "Order total", `<dl class="details"><div><dt data-testid="payment-status">${esc(cancelled ? "Cancelled" : PAYMENT[order.financialStatus] ?? order.financialStatus)}</dt><dd>${fm(order.totalMinor)}</dd></div></dl>${summary.totals}`)}
${refundRows.length ? box("refunds-h", "Refunds", `<ul class="plain-list" data-testid="refunds">${refundRows.map((r) => `<li>${fm(r.amountMinor)} on ${esc(when(r.createdAt))}</li>`).join("")}</ul>`) : ""}
${returnsHtml}
${shipTo.length ? box("address-h", "Shipping address", `<p>${shipTo.map(esc).join("<br>")}</p>`) : ""}
${blocks.html.order_status_after_details ?? ""}<p class="hint">Placed ${esc(when(order.placedAt))}</p>
<div class="thanks-foot"><a class="button" href="${esc(receiptHref)}">Print receipt</a>${canRequestReturn ? `<a class="button" data-testid="request-return-link" href="${esc(returnPortalHref)}">Request a return or exchange</a>` : ""}<a class="button primary" href="${esc(deps.storefrontUrl)}">Continue shopping</a></div>
</div></main>

</div>`;
    // The shop's checkout theme: the policy pageHeaders set gains the theme logo's origin (its style-src already allows the style element).
    const theme = await shopThemeRender(db, orgId, deps);
    const res = await c.html(page(`Order ${displayOrderName(order)}`, body, { ...brand, homeUrl: deps.storefrontUrl, shopNavigation: "guest", bodyClass: "checkout", head: theme.style + blocks.style }));
    res.headers.set("Content-Security-Policy", withThemeCsp(res.headers.get("Content-Security-Policy") ?? "", theme, blocks));
    return res;
  });
  return app;
}
