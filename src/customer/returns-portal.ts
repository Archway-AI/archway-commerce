// Customer Returns Portal:
// Self-service returns and exchanges on the Customer Account side, supporting:
//   1. Order number + email lookup (HTML form + JSON API) with HMAC-sealed portal session token
//   2. Signed order-status link (/orders/status/:orgId/:legacyId/return?sig=...&exp=...)
//   3. Signed-in Customer Account Bearer token (/:shopId/account/customer/api/returns/...)
//
// Shows the shop's per-org return policy (window days, final-sale items, restocking fee, return shipping),
// Shopify's 10 ReturnReason options, refund vs. exchange variant selection, and creates a REQUESTED return
// that merchants approve or decline in admin and that emits returns/request through the outbox.
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { positiveMinor, subtractMinor, sumMinor } from "../money/money.ts";
import { claimsReturnedUnits } from "../returns/claims.ts";
import type { Context } from "hono";
import { Hono } from "hono";
import { UserError } from "../admin/input.ts";
import { esc, formatMoney, logoHosts, page, safeLogoUrl } from "../checkout/pages.ts";
import type { Db } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import {
  customers, fulfillments, media, orderLines, orders, products, returnLines, returns, shops, variants,
} from "../db/schema.ts";
import type { ReturnReason } from "../db/schema.ts";
import { bindOrg, orgScope } from "../db/org-scope.ts";
import { activeReturnLabels, RETURN_LABEL_STATUSES } from "../fulfillment/labels.ts";
import type { LabelRow } from "../fulfillment/labels.ts";
import { readBoundedBytes, readBoundedText } from "../http/body.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import {
  computeRestockingFee, effectiveReturnShippingFeeMinor, evaluateOrderReturnEligibility, loadReturnPolicy, presentReturnPolicy,
} from "../returns/policy.ts";
import {
  RETURN_REASONS, lineValue, listReturns, parseRequestBody, requestReturn,
} from "../returns/store.ts";
import { resolveByCustomerSession, resolveDeploymentShop } from "../shop/resolve.ts";
import { day, humanize } from "./account-portal-pages.ts";
import { ACCOUNT_SCOPE } from "./clients.ts";
import type { CustomerDeps } from "./config.ts";
import { orderStatusLink, orderStatusLinkValid, seal, unseal } from "./crypto.ts";
import { clientOf, fromThisSite, pageHeaders, parseFormFields } from "./http.ts";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PORTAL_LABEL = "return-portal";
const PORTAL_TTL_MS = 30 * 60_000;

const reasonLabel = (r: ReturnReason): string => {
  const map: Record<ReturnReason, string> = {
    size_too_small: "Size was too small",
    size_too_large: "Size was too large",
    color: "Color",
    style: "Style",
    defective: "Damaged or defective",
    not_as_described: "Item not as described",
    wrong_item: "Received wrong item",
    unwanted: "Changed mind / unwanted",
    other: "Other",
    unknown: "Unknown",
  };
  return map[r] ?? r;
};

const NON_RETURNABLE_LABELS: Record<string, string> = {
  FINAL_SALE: "Final sale — not eligible for return",
  RETURN_WINDOW_EXPIRED: "Return window has expired",
  RETURNED: "Already returned",
  OTHER: "Not eligible for return",
};

const PORTAL_STYLE = `<style>
.portal { max-width:43rem; font-size:.9rem; overflow-wrap: anywhere; padding-top: 2.5rem; }
.portal.lookup { max-width: 27.5rem; }
#main.portal:is(.lookup, .request) { font-size: .875rem; padding-top: 3.5rem; }
#main.portal:is(.lookup, .request) h1 { margin-bottom: 1.5rem; font-weight: 600; }
#main.request .line-item h2 { font-size: .875rem; }
.portal.lookup label, .portal.request .return-choice div label { font-size: .8125rem; font-weight: 500; }
.portal.request .return-choice > label { font-size: .875rem; font-weight: 500; }
.portal.request .return-choice .muted { font-weight: 400; }
.portal.request h1 + p, .portal.request .line-item p { font-size: .8125rem; }
.portal.lookup input + label { margin-top: 1.375rem; }
.portal.lookup .primary { min-height: 2.5rem; }
.portal .field label, .portal .line-item p span { color: var(--ink); }
.portal .actions { flex-wrap: wrap; }
.portal h1 { margin: 0 0 .5rem; font-size: 1.5rem; }
.portal h2 { margin: 1.25rem 0 .5rem; font-size: 1.05rem; }
.portal .policy-box { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); padding: .85rem 1rem; margin: 1rem 0; font-size: .92rem; }
.portal .policy-box ul { margin: .35rem 0 0; padding-left: 1.2rem; }
.portal .line-item { border: 1px solid var(--line); border-radius: var(--radius); padding: .85rem 1rem; margin-bottom: .75rem; }
.portal .muted { color: var(--muted); }
.portal .line-item.disabled { opacity: .65; background: var(--panel); }
.portal .row { display: grid; grid-template-columns: minmax(0, 1fr); gap: .6rem; margin-top: .6rem; }
.portal label { display: block; font-weight: 400; font-size: .85rem; margin-bottom: .25rem; }
.portal input[type=text], .portal input[type=email], .portal input[type=number], .portal textarea, .portal select { width: 100%; padding: .5rem .65rem; border: 1px solid var(--muted); border-radius: 6px; font: inherit; background-color: var(--paper); color: var(--ink); }
.portal .actions { margin-top: 1.25rem; display: flex; gap: .75rem; align-items: center; }
.portal .field select { min-height:2.5rem; height:2.5rem; padding-right:2.25rem; }
.portal .button.primary { width:100%; }
.portal .line-item h2 { margin:0 -1rem .9rem; padding:0 1rem .75rem; border-bottom:1px solid var(--line); }
.portal .line-item p span, .portal .money { white-space: nowrap; }
.portal .line-item p { color:var(--muted); display:flex; justify-content:space-between; gap:1rem; }
</style>`;

export type PortalOrderRow = typeof orders.$inferSelect;

/**
 * A return's prepaid label as its customer sees it (src/fulfillment/labels.ts): only a purchased one, never a pending, failed or voided one, and
 * never the provider's ids or errors. `carrier` is the tracking company, else the carrier's code.
 */
function prepaidLabelOf(row: LabelRow | undefined) {
  if (!row) return null;
  return {
    id: row.id, status: row.status, format: row.format, carrier: row.trackingCompany ?? row.carrierCode, serviceName: row.serviceName,
    trackingNumber: row.trackingNumber, trackingUrl: row.trackingUrl, labelUrl: row.labelUrl,
  };
}
type PrepaidLabel = NonNullable<ReturnType<typeof prepaidLabelOf>>;
/** A URL the page links to: https only. */
const httpsUrl = (raw: string | null) => (raw && URL.parse(raw)?.protocol === "https:" ? raw : null);
function prepaidLabelHtml(label: PrepaidLabel | null): string {
  if (!label) return "";
  const file = httpsUrl(label.labelUrl);
  const tracking = httpsUrl(label.trackingUrl);
  return (file ? ` · <a href="${esc(file)}" rel="noopener noreferrer" target="_blank" data-testid="prepaid-return-label">Download prepaid return label (${esc(label.format.toUpperCase())})</a>` : "")
    + (label.trackingNumber ? ` · Tracking: ${tracking ? `<a href="${esc(tracking)}" rel="noopener noreferrer" target="_blank">${esc(label.trackingNumber)}</a>` : esc(label.trackingNumber)}` : "");
}

export async function loadPortalContext(db: Db, orgId: string, order: PortalOrderRow, now: Date) {
  const [policy, lines, shipped, taken, existingReturns, shopRow] = await Promise.all([
    loadReturnPolicy(db, orgId),
    db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id))).orderBy(asc(orderLines.productTitle), asc(orderLines.variantTitle), asc(orderLines.id)),
    db.select({ at: fulfillments.createdAt }).from(fulfillments)
      .where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.orderId, order.id), eq(fulfillments.status, "success")))
      .orderBy(desc(fulfillments.createdAt)).limit(1),
    db.select({ orderLineId: returnLines.orderLineId, quantity: sql<number>`sum(${returnLines.quantity})::int` })
      .from(returnLines)
      .innerJoin(returns, and(eq(returns.orgId, returnLines.orgId), eq(returns.id, returnLines.returnId)))
      .where(and(eq(returnLines.orgId, orgId), eq(returnLines.orderId, order.id), claimsReturnedUnits))
      .groupBy(returnLines.orderLineId),
    listReturns(db, orgId, { orderId: order.id, limit: 50 }),
    db.select({ name: shops.name }).from(shops).where(eq(shops.orgId, orgId)),
  ]);

  // A declined, canceled or closed return's label is no longer the customer's to use, even before the shop voids it.
  const labels = await activeReturnLabels(db, orgId, existingReturns.filter((r) => (RETURN_LABEL_STATUSES as readonly string[]).includes(r.status.toLowerCase())).map((r) => r.id));
  const productIds = [...new Set(lines.flatMap((l) => (l.productId ? [l.productId] : [])))];
  const image = db.select({ url: media.url }).from(media)
    .where(and(eq(media.orgId, products.orgId), eq(media.productId, products.id), eq(media.kind, "image")))
    .orderBy(asc(media.position), asc(media.id)).limit(1).as("product_image");
  const productRows = productIds.length
    ? await db.select({ id: products.id, isFinalSale: products.isFinalSale, tags: products.tags, image: image.url })
      .from(products).leftJoinLateral(image, sql`true`)
      .where(and(eq(products.orgId, orgId), inArray(products.id, productIds)))
    : [];
  const productsById = new Map(productRows.map((p) => [p.id, p]));
  const returnedByLineId = new Map(taken.map((t) => [t.orderLineId, t.quantity]));

  const eligibility = evaluateOrderReturnEligibility({
    policy,
    order,
    lines: lines.filter((l) => l.addedByReturnId === null),
    productsById,
    returnedByLineId,
    latestFulfilledAt: shipped[0]?.at ?? null,
    now,
  });

  // Available exchange variants in the order's currency (active products with sellable stock or untracked/continue).
  const exchangeOptions = policy.allowExchanges
    ? await db.select({
        variantId: variants.id,
        legacyId: variants.legacyId,
        productId: products.id,
        productTitle: products.title,
        variantTitle: variants.title,
        sku: variants.sku,
        priceMinor: variants.priceMinor,
        currency: variants.currency,
        inventoryTracked: variants.inventoryTracked,
        inventoryPolicy: variants.inventoryPolicy,
        available: sql<number>`coalesce((select sum(il.on_hand - il.committed - il.reserved)::int from base.cm__inventory_levels il join base.cm__locations loc on loc.org_id = il.org_id and loc.id = il.location_id and loc.active where il.org_id = ${variants.orgId} and il.variant_id = ${variants.id}), 0)`,
      })
      .from(variants)
      .innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
      .where(and(eq(variants.orgId, orgId), eq(variants.currency, order.currency), eq(products.status, "active")))
      .orderBy(asc(products.title), asc(variants.position))
      .limit(100)
    : [];

  const inStockExchanges = exchangeOptions
    .filter((v) => !v.inventoryTracked || v.inventoryPolicy === "continue" || v.available > 0)
    .map((v) => ({
      variantId: v.variantId,
      productId: v.productId,
      productTitle: v.productTitle,
      variantTitle: v.variantTitle,
      sku: v.sku,
      priceMinor: String(v.priceMinor),
      currency: v.currency,
      available: v.inventoryTracked ? v.available : null,
    }));

  return {
    shopName: shopRow[0]?.name ?? null,
    policy,
    lines: lines.filter((l) => l.addedByReturnId === null).map(l => ({
      ...l, image: l.productId ? safeLogoUrl(productsById.get(l.productId)?.image) : null,
    })),
    eligibility,
    existingReturns: existingReturns.map((r) => ({ ...r, prepaidLabel: prepaidLabelOf(labels.get(r.id)) })),
    exchangeOptions: inStockExchanges,
  };
}

function presentPortalPayload(
  order: PortalOrderRow,
  ctx: Awaited<ReturnType<typeof loadPortalContext>>,
  extra: Record<string, unknown> = {},
) {
  const eligByLine = new Map(ctx.eligibility.lines.map((l) => [l.orderLineId, l]));
  return {
    order: {
      id: order.id,
      number: order.number,
      name: `#${order.number}`,
      email: order.email,
      currency: order.currency,
      placedAt: order.placedAt.toISOString(),
      financialStatus: order.financialStatus,
      fulfillmentStatus: order.fulfillmentStatus,
      lines: ctx.lines.map((l) => {
        const el = eligByLine.get(l.id);
        const unitVal = lineValue(l, 1);
        return {
          id: l.id,
          productId: l.productId,
          variantId: l.variantId,
          title: l.productTitle,
          variantTitle: l.variantTitle,
          sku: l.sku,
          quantity: el?.quantity ?? l.quantity,
          remainingQuantity: el?.remainingQuantity ?? 0,
          returnable: el?.returnable ?? false,
          nonReturnableReason: el?.nonReturnableReason ?? null,
          isFinalSale: el?.isFinalSale ?? false,
          unitReturnValueMinor: String(unitVal),
          estimatedRestockingFeePerUnitMinor: String(computeRestockingFee(unitVal, ctx.policy.restockingFeePercent)),
        };
      }),
    },
    policy: presentReturnPolicy(ctx.policy),
    eligibility: {
      eligible: ctx.eligibility.eligible,
      withinWindow: ctx.eligibility.withinWindow,
      windowDeadline: ctx.eligibility.windowDeadline.toISOString(),
      daysRemaining: ctx.eligibility.daysRemaining,
      nonReturnableReasons: ctx.eligibility.nonReturnableReasons,
    },
    reasons: RETURN_REASONS.map((code) => ({ code: code.toUpperCase(), label: reasonLabel(code) })),
    exchangeOptions: ctx.exchangeOptions,
    existingReturns: ctx.existingReturns,
    ...extra,
  };
}

// ---- HTML rendering ---------------------------------------------------------------------------

function lookupHtml(deps: CustomerDeps, opts: { shopName?: string | null; error?: string; orderNumber?: string; email?: string; orgId?: string } = {}) {
  const body = `<main id="main" class="narrow portal lookup"><div class="card">
<h1>Request a return</h1>

${opts.error ? `<p class="error" role="alert">${esc(opts.error)}</p>` : ""}
<form method="post" action="/account/returns/lookup${opts.orgId ? `?orgId=${encodeURIComponent(opts.orgId)}` : ""}">
  <label for="orderNumber">Order number</label>
  <input id="orderNumber" name="orderNumber" type="text" required placeholder="#1001" value="${esc(opts.orderNumber ?? "")}">
  <label for="email">Email address</label>
  <input id="email" name="email" type="email" required placeholder="you@example.com" value="${esc(opts.email ?? "")}">
  <div class="actions"><button class="button primary" type="submit">Find order</button></div>
</form>
</div></main>`;
  return page("Returns & Exchanges", body, { shopName: opts.shopName, homeUrl: deps.storefrontUrl, shopNavigation: "guest", head: PORTAL_STYLE });
}

function returnFormHeaders(c: Context, ctx: Awaited<ReturnType<typeof loadPortalContext>>) {
  pageHeaders(c, "'self'", [...new Set(ctx.lines.flatMap(line => logoHosts(line.image)))]);
}

export function portalFormHtml(
  deps: CustomerDeps,
  order: PortalOrderRow,
  ctx: Awaited<ReturnType<typeof loadPortalContext>>,
  opts: { actionUrl: string; hiddenToken?: string; statusUrl?: string; error?: string },
) {
  const cur = order.currency;
  const fm = (minor: bigint | string) => esc(formatMoney(BigInt(minor), cur));
  const eligByLine = new Map(ctx.eligibility.lines.map((l) => [l.orderLineId, l]));
  const shippingFee = effectiveReturnShippingFeeMinor(ctx.policy);

  const credits = ctx.lines.flatMap(line => {
    const eligible = eligByLine.get(line.id);
    if (!eligible?.returnable) return [];
    const value = subtractMinor(lineValue(line, eligible.quantity), lineValue(line, eligible.alreadyReturnedQuantity));
    return [subtractMinor(value, computeRestockingFee(value, ctx.policy.restockingFeePercent))];
  });
  const estimatedRefund = positiveMinor(subtractMinor(sumMinor(credits), shippingFee));

  const policyBox = `<div class="policy-box" data-testid="return-policy">
<strong>Return policy</strong>
<ul>
  <li>Return window: <strong>${ctx.policy.returnWindowDays} days</strong> (${ctx.eligibility.withinWindow ? `${ctx.eligibility.daysRemaining} days left, until ${day(ctx.eligibility.windowDeadline)}` : "return window expired"})</li>
  <li>Restocking fee: <strong>${ctx.policy.restockingFeePercent > 0 ? `${ctx.policy.restockingFeePercent}%` : "None"}</strong></li>
  <li>Return shipping: <strong>${shippingFee === 0n ? "Free return shipping" : `<span class="money">${fm(shippingFee)}</span> return shipping fee`}</strong></li>
  <li>Exchanges: <strong>${ctx.policy.allowExchanges ? "Available" : "Refunds only"}</strong></li>
</ul>
</div>`;

  const existingHtml = ctx.existingReturns.length
    ? `<h2>Existing returns on #${order.number}</h2><ul data-testid="existing-returns">${ctx.existingReturns.map((r) =>
        `<li><strong>${esc(r.name)}</strong> <span class="badge">${esc(humanize(r.status))}</span> · ${r.returnLineItems.map((l) => `${l.quantity} × ${esc(l.lineItem?.title ?? "Item")} (${esc(reasonLabel(l.returnReason.toLowerCase() as ReturnReason))})`).join(", ")}${r.isExchange ? ` · Exchange for ${r.exchangeLineItems.map((e) => `${e.quantity} × ${esc(e.title)}`).join(", ")}` : ""}${r.decline ? ` · Declined: ${esc(humanize(r.decline.reason))}${r.decline.note ? ` (${esc(r.decline.note)})` : ""}` : ""}${prepaidLabelHtml(r.prepaidLabel)}</li>`,
      ).join("")}</ul>`
    : "";

  const linesHtml = ctx.lines.map((l, idx) => {
    const el = eligByLine.get(l.id)!;
    const label = `${l.productTitle}${l.variantTitle && l.variantTitle !== "Default Title" ? ` (${l.variantTitle})` : ""}`;
    if (!el.returnable) {
      return `<div class="line-item disabled" data-testid="non-returnable-line">
        <strong>${esc(label)}</strong> · Qty ${el.quantity} · <span class="badge warn">${esc(NON_RETURNABLE_LABELS[el.nonReturnableReason ?? "OTHER"] ?? "Not returnable")}</span>
      </div>`;
    }
    const reasonOpts = RETURN_REASONS.map((r) => `<option value="${esc(r.toUpperCase())}">${esc(reasonLabel(r))}</option>`).join("");
    const exchangeOpts = ctx.exchangeOptions
      .map((v) => `<option value="${esc(v.variantId)}">${esc(v.productTitle)}${v.variantTitle !== "Default Title" ? ` — ${esc(v.variantTitle)}` : ""} (${fm(v.priceMinor)})</option>`)
      .join("");
    return `<div class="return-choice" data-testid="returnable-line">
      <label style="display:flex;gap:.5rem;align-items:center;margin:0">
        <input type="checkbox" name="select_${idx}" value="1">
        ${l.image ? `<img src="${esc(l.image)}" width="36" height="36" alt="" style="object-fit:cover;border-radius:6px" referrerpolicy="no-referrer">` : ""}
        <span>${esc(label)} <span class="muted">· <span class="money">${fm(lineValue(l, 1))}</span> each · ${el.remainingQuantity} returnable</span></span>
      </label>
      <input type="hidden" name="lineItemId_${idx}" value="${esc(l.id)}">
      <div class="row field">
        <div><label for="qty_${idx}">Quantity</label><input id="qty_${idx}" name="quantity_${idx}" type="number" min="1" max="${el.remainingQuantity}" value="1"></div>
        <div><label for="reason_${idx}">Reason</label><select id="reason_${idx}" name="reason_${idx}">${reasonOpts}</select></div>
        <div><label for="resolution_${idx}">Resolution</label><select id="resolution_${idx}" name="resolution_${idx}">
          <option value="refund">Refund</option>
          ${ctx.policy.allowExchanges && ctx.exchangeOptions.length ? `<option value="exchange">Exchange for another item</option>` : ""}
        </select></div>
        ${ctx.policy.allowExchanges && ctx.exchangeOptions.length ? `<div><label for="exchange_${idx}">Exchange variant</label><select id="exchange_${idx}" name="exchangeVariantId_${idx}"><option value="">— Select variant —</option>${exchangeOpts}</select></div>` : ""}
      </div>
      <div style="margin-top:.5rem"><label for="note_${idx}">Note</label><textarea id="note_${idx}" name="customerNote_${idx}" rows="3"></textarea></div>
    </div>`;
  }).join("");

  const formBlock = ctx.eligibility.eligible
    ? `<form method="post" action="${esc(opts.actionUrl)}">
        ${opts.hiddenToken ? `<input type="hidden" name="token" value="${esc(opts.hiddenToken)}">` : ""}
        <input type="hidden" name="lineCount" value="${ctx.lines.length}">
        <section class="line-item"><h2>Which item${ctx.lines.length === 1 ? "" : "s"}?</h2>
        ${linesHtml}
        </section>
        <section class="line-item"><h2>Summary</h2>
          <p>Return shipping <span>${fm(shippingFee)}</span></p>
          <p>Estimated refund for all returnable items, without exchanges <span>${fm(estimatedRefund)}</span></p>
        </section>
        ${policyBox}
        <p>Submitting a request does not issue a refund.</p>
        <div class="actions">
          <button class="button primary" type="submit">Request return</button>
          ${opts.statusUrl ? `<a href="${esc(opts.statusUrl)}">Back to order status</a>` : ""}
        </div>
      </form>`
    : `${policyBox}<p role="status">No items on order #${order.number} are currently eligible for return.</p>${linesHtml}${opts.statusUrl ? `<p><a class="button" href="${esc(opts.statusUrl)}">Back to order status</a></p>` : ""}`;

  const body = `<main id="main" class="narrow portal request"><div class="card">
<h1>Request a return</h1><p class="muted">Your orders / Order ${order.number}</p>
${opts.error ? `<p class="error" role="alert">${esc(opts.error)}</p>` : ""}
${existingHtml}
${formBlock}
</div></main>`;
  return page(`Return Order #${order.number}`, body, { shopName: ctx.shopName, homeUrl: deps.storefrontUrl, shopNavigation: "guest", head: PORTAL_STYLE });
}

function confirmationHtml(
  deps: CustomerDeps,
  shopName: string | null,
  order: PortalOrderRow,
  created: ReturnType<typeof import("../returns/store.ts").presentReturn>,
  statusUrl?: string,
) {
  const cur = order.currency;
  const fm = (minor: string) => `<span class="money">${esc(formatMoney(BigInt(minor), cur))}</span>`;
  const net = BigInt(created.financialSummary.netDifferenceMinor);
  const balanceText = net > 0n
    ? `Estimated balance to pay after approval: ${fm(String(net))}`
    : net < 0n
      ? `Estimated refund after approval and receipt: ${fm(String(-net))}`
      : "Even exchange — no balance difference";

  const body = `<main id="main" class="narrow portal return-result" data-testid="return-confirmation">
<h1>Return request submitted</h1>
<section class="line-item">
  <h2>Order ${order.number}</h2>
  <dl>
    <div><dt>Request</dt><dd>${esc(created.name)}</dd></div>
    <div><dt>Status</dt><dd class="muted">${esc(humanize(created.status))}</dd></div>
  </dl>
</section>
<p>Your request is separate from any refund.</p>
<section class="line-item">
  <h2>Items</h2>
  <ul>
    ${created.returnLineItems.map((l) => `<li><span>Return: ${esc(l.lineItem?.title ?? "Item")} × ${l.quantity}</span><span>${esc(reasonLabel(l.returnReason.toLowerCase() as ReturnReason))}</span></li>`).join("")}
    ${created.exchangeLineItems.map((e) => `<li>Exchange for: ${e.quantity} × ${esc(e.title)}${e.variantTitle !== "Default Title" ? ` (${esc(e.variantTitle)})` : ""}</li>`).join("")}
  </ul>
  <p>${balanceText}</p>
</section>
<div class="actions">
  ${statusUrl ? `<a class="button primary" href="${esc(statusUrl)}">View order status</a>` : ""}
  <a class="button" href="${esc(deps.storefrontUrl)}">Back to the shop</a>
</div>
</main>`;
  const resultStyle = `<style>
#main.return-result h1 { margin-bottom: 1.5rem; line-height: 1.875rem; font-weight: 600; }
.return-result .line-item { font-size: .8125rem; line-height: 1.125rem; }
#main.return-result .line-item h2 { font-size: .875rem; line-height: 1.25rem; font-weight: 500; }
.return-result :is(dl, dd, ul) { margin: 0; padding: 0; list-style: none; }
.return-result :is(dl > div, li, .line-item p) { display: flex; flex-wrap: wrap; justify-content: space-between; gap: .5rem; }
.return-result :is(dl > div + div, li + li, .line-item p) { margin: .75rem 0 0; }
.return-result :is(dt, li span + span) { color: var(--muted); }
</style>`;
  return page(`Return ${created.name}`, body, { shopName, homeUrl: deps.storefrontUrl, shopNavigation: "guest", head: PORTAL_STYLE + resultStyle });
}

function parseFormReturnSelection(form: Record<string, string>) {
  const count = Math.min(100, Math.max(0, Number(form.lineCount ?? "0")));
  const returnLineItems: { lineItemId: string; quantity: number; returnReason: string; customerNote?: string }[] = [];
  const exchangeLineItems: { variantId: string; quantity: number }[] = [];
  for (let i = 0; i < count; i++) {
    if (form[`select_${i}`] !== "1") continue;
    const lineItemId = (form[`lineItemId_${i}`] ?? "").trim();
    const quantity = Number(form[`quantity_${i}`] ?? "1");
    const returnReason = (form[`reason_${i}`] ?? "UNKNOWN").trim();
    const customerNote = (form[`customerNote_${i}`] ?? "").trim() || undefined;
    returnLineItems.push({ lineItemId, quantity, returnReason, ...(customerNote ? { customerNote } : {}) });
    if (form[`resolution_${i}`] === "exchange") {
      const variantId = (form[`exchangeVariantId_${i}`] ?? "").trim();
      if (!variantId) throw new UserError(400, "Select a replacement variant for each item marked as an exchange", { field: `exchangeVariantId_${i}` });
      exchangeLineItems.push({ variantId, quantity });
    }
  }
  if (!returnLineItems.length) throw new UserError(400, "Select at least one item to return or exchange", { field: "returnLineItems" });
  return {
    returnLineItems,
    ...(exchangeLineItems.length ? { exchangeLineItems } : {}),
    ...(form.note?.trim() ? { note: form.note.trim() } : {}),
  };
}

function parseOrderNumber(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return raw;
  if (typeof raw === "string") {
    const clean = raw.trim().replace(/^#/, "");
    if (/^\d{1,9}$/.test(clean)) return Number(clean);
  }
  return null;
}

async function findOrderByNumberAndEmail(db: Db, orgId: string, orderNumber: number, email: string) {
  const [order] = await db.select().from(orders)
    .where(and(eq(orders.orgId, orgId), eq(orders.number, orderNumber), sql`lower(${orders.email}) = ${email.trim().toLowerCase()}`));
  if (!order) return null;
  if (order.customerId) {
    const [customer] = await db.select({ redactedAt: customers.redactedAt }).from(customers)
      .where(and(eq(customers.orgId, orgId), eq(customers.id, order.customerId)));
    if (customer?.redactedAt) return null;
  }
  return order;
}

const MAX_RETURN_BODY_BYTES = 64 * 1024;

async function readReturnForm(c: Context): Promise<Record<string, string> | null> {
  const buf = await readBoundedBytes(c.req.raw, MAX_RETURN_BODY_BYTES);
  if (buf === null) return null;
  if (!c.req.header("content-type")?.includes("application/x-www-form-urlencoded")) return {};
  return parseFormFields(buf.toString("utf8"));
}

type JsonBody = { ok: true; body: Record<string, unknown> } | { ok: false; status: 400 | 413 };

async function readJsonBody(c: Context): Promise<JsonBody> {
  try {
    const raw = await readBoundedText(c.req.raw, MAX_RETURN_BODY_BYTES);
    if (raw === null) return { ok: false, status: 413 };
    const body = JSON.parse(raw);
    return body && typeof body === "object" && !Array.isArray(body)
      ? { ok: true, body }
      : { ok: false, status: 400 };
  } catch {
    return { ok: false, status: 400 };
  }
}

function jsonBodyError(c: Context, status: 400 | 413) {
  return c.json({ error: status === 413 ? "Request body too large" : "body must be JSON" }, status);
}

export function returnPortalRoutes(db: Db, deps: CustomerDeps): Hono {
  const app = new Hono();
  app.use("*", orgScope());
  const limiter = makeLimiter({ name: "return-portal-lookup", max: 20, windowMs: 10 * 60_000, now: () => deps.now().getTime() });

  // ---- 1. Guest lookup HTML portal (/account/returns) ------------------------------------------
  // GUEST_NO_STATUS_LINK: a guest gets no signed order status link, at lookup or after submitting, in HTML or JSON. The status page shows
  // the shipping address, the phone and the items; Shopify opens it only from the link in the customer's own email and asks for a sign-in for
  // anything more, and an order number with an email is weaker proof (both are printed on the packing slip). A signed-in customer, and a
  // customer who came from the emailed link (section 2), keep their link.

  app.get("/account/returns", async (c) => {
    pageHeaders(c);
    const orgId = await resolveDeploymentShop(db, { orgId: c.req.query("orgId") });
    if (!orgId) return c.html(lookupHtml(deps, { error: "This store is not configured for returns lookup." }), 404);
    const [shop] = await db.select({ name: shops.name }).from(shops).where(eq(shops.orgId, orgId));
    return c.html(lookupHtml(deps, { shopName: shop?.name, orgId: c.req.query("orgId") }));
  });

  app.post("/account/returns/lookup", async (c) => {
    pageHeaders(c);
    const orgId = await resolveDeploymentShop(db, { orgId: c.req.query("orgId") });
    if (!fromThisSite(c)) return c.html(lookupHtml(deps, { error: "This form can only be sent from this site." }), 403);
    if (!orgId) return c.html(lookupHtml(deps, { error: "Store not found." }), 404);
    bindOrg(orgId);
    if (!deps.secret) return c.html(lookupHtml(deps, { error: "Customer returns portal is not configured." }), 503);
    const client = clientOf(c);
    const rateKey = client && `${orgId}:${client}`;
    if (rateKey && (await limiter.retryAfterSeconds(rateKey)) > 0) {
      return c.html(lookupHtml(deps, { error: "Too many lookup attempts. Please wait a few minutes and try again." }), 429);
    }
    const form = await readReturnForm(c);
    if (form === null) return c.html(lookupHtml(deps, { error: "Request body too large" }), 413);
    const num = parseOrderNumber(form.orderNumber);
    const email = (form.email ?? "").trim().toLowerCase();
    const order = num && email ? await findOrderByNumberAndEmail(db, orgId, num, email) : null;
    if (!order) {
      if (rateKey) await limiter.fail(rateKey);
      return c.html(lookupHtml(deps, { error: "We could not find an order matching that order number and email.", orderNumber: form.orderNumber, email: form.email, orgId: c.req.query("orgId") }), 404);
    }
    const now = deps.now();
    const ctx = await loadPortalContext(db, orgId, order, now);
    const token = seal(deps.secret, PORTAL_LABEL, { orgId, orderId: order.id, email: order.email }, PORTAL_TTL_MS, now.getTime());
    // No signed status link for a guest (GUEST_NO_STATUS_LINK above).
    returnFormHeaders(c, ctx);
    return c.html(portalFormHtml(deps, order, ctx, { actionUrl: "/account/returns/submit", hiddenToken: token }));
  });

  app.post("/account/returns/submit", async (c) => {
    pageHeaders(c);
    if (!deps.secret) return c.html(lookupHtml(deps, { error: "Customer returns portal is not configured." }), 503);
    const form = await readReturnForm(c);
    if (form === null) return c.html(lookupHtml(deps, { error: "Request body too large" }), 413);
    const opened = unseal(deps.secret, PORTAL_LABEL, form.token, deps.now().getTime());
    if (!opened || typeof opened.orgId !== "string" || typeof opened.orderId !== "string" || typeof opened.email !== "string") {
      return c.html(lookupHtml(deps, { error: "Your return session expired. Look up your order again." }), 400);
    }
    const { orgId, orderId } = opened as { orgId: string; orderId: string; email: string };
    bindOrg(orgId);
    const [order] = await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId)));
    if (!order) return c.html(lookupHtml(deps, { error: "Order not found." }), 404);
    if (await erasedSince(order)) return c.html(lookupHtml(deps, { error: "Your return session expired. Look up your order again." }), 400);
    const now = deps.now();
    try {
      const selection = parseFormReturnSelection(form);
      const plan = parseRequestBody(order.id, selection, { allowIgnorePolicy: false, source: "customer_portal" });
      const created = await withTx(db, (tx) => requestReturn(tx, orgId, plan, "customer", now), { orgId });
      const [shop] = await db.select({ name: shops.name }).from(shops).where(eq(shops.orgId, orgId));
      return c.html(confirmationHtml(deps, shop?.name ?? null, order, created.return), 201);
    } catch (err) {
      const msg = err instanceof UserError ? err.message : "Could not submit your return request.";
      const status = err instanceof UserError ? err.status : 400;
      const ctx = await loadPortalContext(db, orgId, order, now);
      returnFormHeaders(c, ctx);
      return c.html(portalFormHtml(deps, order, ctx, { actionUrl: "/account/returns/submit", hiddenToken: form.token, error: msg }), status as 400 | 404 | 409);
    }
  });

  // ---- 2. Signed order-status link -> Returns portal (/orders/status/:orgId/:legacyId/return) --

  /** Whether the order's customer has been erased: nothing handed out before that opens it any more. */
  const erasedSince = async (order: { orgId: string; customerId: string | null }) => {
    if (!order.customerId) return false;
    const [customer] = await db.select({ redactedAt: customers.redactedAt }).from(customers)
      .where(and(eq(customers.orgId, order.orgId), eq(customers.id, order.customerId)));
    return !!customer?.redactedAt;
  };

  const verifySignedOrder = async (c: Context) => {
    const rawOrgId = c.req.param("orgId");
    const rawLegacyId = c.req.param("legacyId");
    if (!deps.secret || !rawOrgId || !rawLegacyId) return null;
    const orgId = rawOrgId.toLowerCase();
    if (!UUID.test(orgId) || !/^\d{1,18}$/.test(rawLegacyId)) return null;
    // A routing hint until the signature below is checked against that org's order.
    bindOrg(orgId);
    const legacyId = BigInt(rawLegacyId);
    const [order] = await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.legacyId, legacyId)));
    const sig = c.req.query("sig") ?? "";
    const exp = c.req.query("exp") ?? "";
    if (!order || !orderStatusLinkValid(deps.secret, order, sig, exp, deps.now())) return null;
    if (await erasedSince(order)) return null;
    return { orgId, order, sig, exp };
  };

  app.get("/orders/status/:orgId/:legacyId{[0-9]{1,18}}/return", async (c) => {
    pageHeaders(c);
    const verified = await verifySignedOrder(c);
    if (!verified) return c.html(lookupHtml(deps, { error: "This return link is not valid or has expired." }), 404);
    const { orgId, order, sig, exp } = verified;
    bindOrg(orgId);
    const now = deps.now();
    const ctx = await loadPortalContext(db, orgId, order, now);
    const qs = `sig=${encodeURIComponent(sig)}&exp=${encodeURIComponent(exp)}`;
    returnFormHeaders(c, ctx);
    return c.html(portalFormHtml(deps, order, ctx, {
      actionUrl: `/orders/status/${orgId}/${order.legacyId}/return?${qs}`,
      statusUrl: `/orders/status/${orgId}/${order.legacyId}?${qs}`,
    }));
  });

  app.post("/orders/status/:orgId/:legacyId{[0-9]{1,18}}/return", async (c) => {
    pageHeaders(c);
    const verified = await verifySignedOrder(c);
    if (!verified) return c.html(lookupHtml(deps, { error: "This return link is not valid or has expired." }), 404);
    const { orgId, order, sig, exp } = verified;
    bindOrg(orgId);
    const now = deps.now();
    const qs = `sig=${encodeURIComponent(sig)}&exp=${encodeURIComponent(exp)}`;
    const statusUrl = `/orders/status/${orgId}/${order.legacyId}?${qs}`;
    const form = await readReturnForm(c);
    if (form === null) return c.html(lookupHtml(deps, { error: "Request body too large" }), 413);
    try {
      const selection = parseFormReturnSelection(form);
      const plan = parseRequestBody(order.id, selection, { allowIgnorePolicy: false, source: "customer_portal" });
      const created = await withTx(db, (tx) => requestReturn(tx, orgId, plan, "customer", now), { orgId });
      const [shop] = await db.select({ name: shops.name }).from(shops).where(eq(shops.orgId, orgId));
      return c.html(confirmationHtml(deps, shop?.name ?? null, order, created.return, statusUrl), 201);
    } catch (err) {
      const msg = err instanceof UserError ? err.message : "Could not submit your return request.";
      const status = err instanceof UserError ? err.status : 400;
      const ctx = await loadPortalContext(db, orgId, order, now);
      returnFormHeaders(c, ctx);
      return c.html(portalFormHtml(deps, order, ctx, { actionUrl: `/orders/status/${orgId}/${order.legacyId}/return?${qs}`, statusUrl, error: msg }), status as 400 | 404 | 409);
    }
  });

  // ---- 3. Headless JSON API: guest lookup & submit ---------------------------------------------

  app.post("/account/returns/api/lookup", async (c) => {
    c.header("Cache-Control", "no-store");
    const orgId = await resolveDeploymentShop(db, { orgId: c.req.query("orgId") });
    if (!orgId) return c.json({ error: "Store not found" }, 404);
    bindOrg(orgId);
    if (!deps.secret) return c.json({ error: deps.problem ?? "Customer accounts are not configured" }, 503);
    const client = clientOf(c);
    const rateKey = client && `${orgId}:${client}`;
    if (rateKey && (await limiter.retryAfterSeconds(rateKey)) > 0) return c.json({ error: "Too many lookup attempts" }, 429);

    const read = await readJsonBody(c);
    if (!read.ok) return jsonBodyError(c, read.status);
    const { body } = read;
    const num = parseOrderNumber(body.orderNumber);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!num || !email) return c.json({ error: "orderNumber and email are required", userErrors: [{ field: ["orderNumber"], message: "orderNumber and email are required", code: "INVALID" }] }, 400);

    const order = await findOrderByNumberAndEmail(db, orgId, num, email);
    if (!order) {
      if (rateKey) await limiter.fail(rateKey);
      return c.json({ error: "Order not found for that order number and email", userErrors: [{ field: null, message: "Order not found", code: "NOT_FOUND" }] }, 404);
    }
    const now = deps.now();
    const ctx = await loadPortalContext(db, orgId, order, now);
    const portalToken = seal(deps.secret, PORTAL_LABEL, { orgId, orderId: order.id, email: order.email }, PORTAL_TTL_MS, now.getTime());
    return c.json(presentPortalPayload(order, ctx, { portalToken }));
  });

  app.post("/account/returns/api/request", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!deps.secret) return c.json({ error: deps.problem ?? "Customer accounts are not configured" }, 503);
    const read = await readJsonBody(c);
    if (!read.ok) return jsonBodyError(c, read.status);
    const { body } = read;
    const opened = unseal(deps.secret, PORTAL_LABEL, body.portalToken, deps.now().getTime());
    if (!opened || typeof opened.orgId !== "string" || typeof opened.orderId !== "string" || typeof opened.email !== "string") {
      return c.json({ error: "Invalid or expired portalToken", userErrors: [{ field: ["portalToken"], message: "Invalid or expired portalToken", code: "UNAUTHORIZED" }] }, 401);
    }
    const { orgId, orderId } = opened as { orgId: string; orderId: string; email: string };
    bindOrg(orgId);
    const [order] = await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId)));
    if (!order) return c.json({ error: "Order not found" }, 404);
    if (await erasedSince(order)) return c.json({ error: "Invalid or expired portalToken", userErrors: [{ field: ["portalToken"], message: "Invalid or expired portalToken", code: "UNAUTHORIZED" }] }, 401);
    const now = deps.now();
    try {
      const plan = parseRequestBody(order.id, body, { allowIgnorePolicy: false, source: "customer_portal" });
      const created = await withTx(db, (tx) => requestReturn(tx, orgId, plan, "customer", now), { orgId });
      return c.json(created, 201);
    } catch (err) {
      if (err instanceof UserError) return c.json({ error: err.message, userErrors: err.userErrors }, err.status);
      throw err;
    }
  });

  // ---- 4. Signed-in Customer Account REST API (/:shopId/account/customer/api/returns/...) ------

  const requireCustomer = async (c: Context) => {
    const auth = c.req.header("authorization") ?? "";
    const token = auth.replace(/^Bearer\s+/i, "").trim();
    const principal = await resolveByCustomerSession(db, token, deps.now());
    if (!deps.secret) return { err: c.json({ error: deps.problem ?? "Customer accounts are not configured" }, 503) } as const;
    if (!principal) return { err: c.json({ error: "Unauthorized" }, 401, { "WWW-Authenticate": "Bearer" }) } as const;
    bindOrg(principal.orgId);
    if (!principal.scope.split(" ").includes(ACCOUNT_SCOPE)) return { err: c.json({ error: "Forbidden" }, 403) } as const;
    return { principal } as const;
  };

  app.get("/:shopId{[0-9]{1,18}}/account/customer/api/returns/orders/:orderNumber", async (c) => {
    c.header("Cache-Control", "no-store");
    const auth = await requireCustomer(c);
    if ("err" in auth) return auth.err;
    const { orgId, customerId } = auth.principal;
    const num = parseOrderNumber(c.req.param("orderNumber"));
    if (!num) return c.json({ error: "Invalid order number" }, 400);
    const [order] = await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.customerId, customerId), eq(orders.number, num)));
    if (!order) return c.json({ error: "Order not found" }, 404);
    const now = deps.now();
    const ctx = await loadPortalContext(db, orgId, order, now);
    return c.json(presentPortalPayload(order, ctx, { statusPageUrl: orderStatusLink(deps.publicUrl, deps.secret!, order, now) }));
  });

  app.post("/:shopId{[0-9]{1,18}}/account/customer/api/returns", async (c) => {
    c.header("Cache-Control", "no-store");
    const auth = await requireCustomer(c);
    if ("err" in auth) return auth.err;
    const { orgId, customerId } = auth.principal;
    const read = await readJsonBody(c);
    if (!read.ok) return jsonBodyError(c, read.status);
    const { body } = read;
    const orderNumber = parseOrderNumber(body.orderNumber);
    const orderIdRaw = typeof body.orderId === "string" && UUID.test(body.orderId) ? body.orderId.toLowerCase() : null;
    if (!orderNumber && !orderIdRaw) {
      return c.json({ error: "orderId or orderNumber is required", userErrors: [{ field: ["orderNumber"], message: "orderId or orderNumber is required", code: "INVALID" }] }, 400);
    }
    const [order] = await db.select().from(orders).where(and(
      eq(orders.orgId, orgId), eq(orders.customerId, customerId),
      orderIdRaw ? eq(orders.id, orderIdRaw) : eq(orders.number, orderNumber!),
    ));
    if (!order) return c.json({ error: "Order not found", userErrors: [{ field: ["orderId"], message: "Order not found", code: "NOT_FOUND" }] }, 404);
    const now = deps.now();
    try {
      const plan = parseRequestBody(order.id, body, { allowIgnorePolicy: false, source: "customer_portal" });
      const created = await withTx(db, (tx) => requestReturn(tx, orgId, plan, "customer", now), { orgId });
      return c.json({ ...created, statusPageUrl: orderStatusLink(deps.publicUrl, deps.secret!, order, now) }, 201);
    } catch (err) {
      if (err instanceof UserError) return c.json({ error: err.message, userErrors: err.userErrors }, err.status);
      throw err;
    }
  });

  return app;
}
