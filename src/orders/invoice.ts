// Invoice lines and taxes are the sale as placed. Later order changes and money movements are separate,
// so a refund doesn't reduce both the amount invoiced and the amount paid.
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import { withTx, type Db } from "../db/client.ts";
import { orderEdits, orderLines, orders as ordersTable, paymentTransactions, shops } from "../db/schema.ts";
import { multiplyMinor, negateMinor, subtractMinor } from "../money/money.ts";
import { fixedDecimal } from "../format.ts";
import { shopImageUrl } from "../fulfillment/slip-html.ts";
import { html } from "../http/html.ts";
import { addressLines, mailingAddress } from "./address.ts";
import { currentTotal } from "./edit.ts";
import { linePrice, orderPrices, shownTaxesIncluded } from "./imported-refunds.ts";

export const MAX_INVOICES = 50;

type ParsedOrderRef = { kind: "number"; value: number } | { kind: "legacy"; value: bigint } | { kind: "id"; value: string };
const parseOrderRef = (ref: string): ParsedOrderRef => {
  if (/^\d{1,9}$/.test(ref)) return { kind: "number", value: Number(ref) };
  if (/^\d{10,18}$/.test(ref)) return { kind: "legacy", value: BigInt(ref) };
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref)) return { kind: "id", value: ref.toLowerCase() };
  throw new WriteError(404, "order not found");
};

// A single snapshot keeps the transaction list consistent with captured and refunded totals.
export async function invoicesOf(db: Db, orgId: string, refs: string[], pii: boolean, origins: readonly string[]) {
  if (!refs.length || refs.length > MAX_INVOICES) throw new WriteError(400, `Supply 1 to ${MAX_INVOICES} orders`);
  return withTx(db, async (tx) => {
    const [store] = await tx.select({
      name: shops.name, logo: shops.brandLogoUrl, contact: shops.contactEmail, email: shops.email, address: shops.address,
    }).from(shops).where(eq(shops.orgId, orgId));
    if (!store) throw new WriteError(404, "shop not found");
    const shop = {
      name: store.name, logoUrl: shopImageUrl(store.logo ?? "", { orgId, origins }),
      email: pii ? store.contact ?? store.email : null, address: pii ? mailingAddress(store.address) : null,
    };
    const parsedRefs = refs.map(parseOrderRef);
    const numbers = [...new Set(parsedRefs.filter((r): r is Extract<ParsedOrderRef, { kind: "number" }> => r.kind === "number").map((r) => r.value))];
    const legacyIds = [...new Set(parsedRefs.filter((r): r is Extract<ParsedOrderRef, { kind: "legacy" }> => r.kind === "legacy").map((r) => r.value))];
    const uuids = [...new Set(parsedRefs.filter((r): r is Extract<ParsedOrderRef, { kind: "id" }> => r.kind === "id").map((r) => r.value))];
    const predicates = [
      numbers.length ? inArray(ordersTable.number, numbers) : undefined,
      legacyIds.length ? inArray(ordersTable.legacyId, legacyIds) : undefined,
      uuids.length ? inArray(ordersTable.id, uuids) : undefined,
    ].filter((p): p is NonNullable<typeof p> => p !== undefined);
    const found = await tx.select().from(ordersTable).where(and(eq(ordersTable.orgId, orgId), or(...predicates)));
    const byId = new Map<string, typeof ordersTable.$inferSelect>();
    const byNumber = new Map<number, typeof ordersTable.$inferSelect>();
    const byLegacy = new Map<bigint, typeof ordersTable.$inferSelect>();
    for (const row of found) {
      byId.set(row.id.toLowerCase(), row);
      byNumber.set(row.number, row);
      byLegacy.set(row.legacyId, row);
    }
    const orders = parsedRefs.map((ref) => {
      const row = ref.kind === "number" ? byNumber.get(ref.value)
        : ref.kind === "legacy" ? byLegacy.get(ref.value)
        : byId.get(ref.value);
      if (!row) throw new WriteError(404, "order not found");
      return row;
    });
    const ids = [...new Set(orders.map((order) => order.id))];
    const lines = await tx.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), inArray(orderLines.orderId, ids),
      isNull(orderLines.addedByEditId), isNull(orderLines.addedByReturnId))).orderBy(orderLines.shopifyLinePosition, orderLines.id);
    const edits = await tx.select({ orderId: orderEdits.orderId, priceDifferenceMinor: orderEdits.priceDifferenceMinor })
      .from(orderEdits).where(and(eq(orderEdits.orgId, orgId), inArray(orderEdits.orderId, ids)));
    // No provider payload, object ID, instrument ID or session reference belongs on the invoice.
    const payments = await tx.select({
      orderId: paymentTransactions.orderId, provider: paymentTransactions.provider, kind: paymentTransactions.kind,
      status: paymentTransactions.status, amountMinor: paymentTransactions.amountMinor, createdAt: paymentTransactions.createdAt,
    }).from(paymentTransactions).where(and(eq(paymentTransactions.orgId, orgId), inArray(paymentTransactions.orderId, ids)))
      .orderBy(paymentTransactions.createdAt, paymentTransactions.id);

    return orders.map((order) => {
      const placed = lines.filter((l) => l.orderId === order.id);
      const prices = orderPrices(order, placed);
      const total = currentTotal(order, edits.filter((e) => e.orderId === order.id));
      return {
        shop, invoiceNumber: `INV-#${order.number}`, orderNumber: order.number, placedAt: order.placedAt.toISOString(),
        currency: order.currency, financialStatus: order.financialStatus, captureMethod: order.captureMethod,
        email: pii ? order.email : null, billingAddress: pii ? mailingAddress(order.billingAddress) : null,
        shippingAddress: pii ? mailingAddress(order.shippingAddress) : null,
        lines: placed.map((l) => {
          const { unitMinor, discountMinor } = linePrice(order, l);
          return {
            title: l.productTitle, variantTitle: l.variantTitle, sku: l.sku, quantity: l.quantity, unitPriceMinor: String(unitMinor),
            discountMinor: String(discountMinor), totalMinor: String(subtractMinor(multiplyMinor(unitMinor, BigInt(l.quantity)), discountMinor)),
          };
        }),
        subtotalMinor: String(prices.subtotalMinor), discountMinor: String(prices.discountMinor), shippingMinor: String(prices.shippingMinor),
        tipMinor: String(order.tipMinor), taxMinor: String(order.taxMinor), taxesIncluded: shownTaxesIncluded(order), taxProvider: pii ? order.taxProvider : null,
        landedCost: order.landedCostMode === "ddp" ? {
          dutyMinor: String(order.dutyMinor), importTaxMinor: String(order.importTaxMinor), customsFeeMinor: String(order.customsFeeMinor),
        } : null,
        adjustmentsMinor: String(subtractMinor(total, order.totalMinor)), totalMinor: String(total),
        authorizedMinor: String(order.authorizedMinor), capturedMinor: String(order.capturedMinor), refundedMinor: String(order.refundedMinor),
        netPaidMinor: String(subtractMinor(order.capturedMinor, order.refundedMinor)),
        transactions: payments.filter((p) => p.orderId === order.id).map(({ provider, kind, status, amountMinor, createdAt }) =>
          ({ provider, kind, status, amountMinor: String(amountMinor), createdAt: createdAt.toISOString() })),
      };
    });
  }, { orgId, isolationLevel: "repeatable read", accessMode: "read only" });
}

type Invoice = Awaited<ReturnType<typeof invoicesOf>>[number];

function display(i: Invoice) {
  const money = (n: string | bigint) => fixedDecimal(n, i.currency);
  const address = (a: Invoice["shippingAddress"]) => addressLines(a, { company: true });
  const tax = ["Tax", i.taxesIncluded && "Included in prices", i.taxProvider && i.taxProvider !== "none" && i.taxProvider].filter(Boolean).join(" · ");
  const totals = [
    ["Subtotal", money(i.subtotalMinor)], ["Discounts", money(negateMinor(BigInt(i.discountMinor)))], ["Shipping", money(i.shippingMinor)],
    [tax, money(i.taxMinor)],
    ...(i.landedCost ? [["Duties", money(i.landedCost.dutyMinor)], ["Import tax", money(i.landedCost.importTaxMinor)],
      ["Customs fee", money(i.landedCost.customsFeeMinor)]] : []),
    ...(BigInt(i.tipMinor) > 0n ? [["Tip", money(i.tipMinor)]] : []),
    ...(i.adjustmentsMinor !== "0" ? [["Edits and exchanges", money(i.adjustmentsMinor)]] : []),
    ["Total", money(i.totalMinor)], ["Authorized", money(i.authorizedMinor)], ["Captured", money(i.capturedMinor)],
    ["Refunded", money(i.refundedMinor)], ["Net paid", money(i.netPaidMinor)],
  ];
  return {
    seller: [i.shop.name, ...address(i.shop.address), i.shop.email].filter(Boolean),
    bill: [...address(i.billingAddress), i.email].filter(Boolean), ship: address(i.shippingAddress),
    info: [i.placedAt.slice(0, 10), i.financialStatus, `Capture method · ${i.captureMethod}`, i.currency],
    columns: ["Item", "SKU", "Qty", "Unit price", "Discount", "Line total"],
    items: i.lines.map((l) => [[l.title, l.variantTitle].filter(Boolean).join(" · "), l.sku ?? "", l.quantity,
      money(l.unitPriceMinor), money(l.discountMinor), money(l.totalMinor)]),
    totals, transactions: i.transactions.map((t) => [t.createdAt.slice(0, 10), t.provider, t.kind, t.status, money(t.amountMinor)].join(" · ")),
  };
}

export function invoiceText(i: Invoice): string[] {
  const d = display(i);
  return [
    `Invoice / Receipt    ${i.invoiceNumber}`, d.info.join("   "), d.seller.join("   "), "",
    `Bill to    ${d.bill.join(", ")}`, `Ship to    ${d.ship.join(", ")}`, "",
    d.columns.join(" | "), ...d.items.map((r) => r.join(" | ")), "",
    ...d.totals.map((r) => r.join("    ")), "", "Payment transactions", ...d.transactions,
  ];
}

// The html tag runs every interpolated value through escapeHtml, including image attributes.
export function invoiceHtml(invoices: Invoice[]): string {
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Invoice / Receipt</title>
  <style>
    @page { margin: 14mm }
    body { color: #172432; font: 14px/1.45 system-ui, sans-serif; font-variant-numeric: tabular-nums; overflow-wrap: anywhere }
    article { max-width: 820px; margin: auto; padding: 24px 0 }
    article + article { break-before: page }
    header, section { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; padding: 16px 0 }
    header { border-bottom: 2px solid }
    header div:last-child { text-align: right }
    img { max-width: 180px; max-height: 64px }
    h1, h2 { margin: 0 0 6px; font-size: 20px }
    h2, th { font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: #445366 }
    table { width: 100%; border-collapse: collapse }
    td, th { padding: 7px 4px; border-bottom: 1px solid #d8dee3; text-align: right }
    td:first-child, th:first-child, td:nth-child(2), th:nth-child(2) { text-align: left }
    .amounts { width: 55%; margin: 16px 0 20px auto; break-inside: avoid }
    .amounts td:last-child { text-align: right }
    .strong { font-weight: bold; border-top: 2px solid }
    @media print { body { margin: 0; font-size: 10pt } article { padding: 0 } tr, header, section { break-inside: avoid } }
  </style></head><body>${invoices.map((i) => {
    const d = display(i);
    const block = (lines: (string | null)[]) => lines.map((line) => html`<div>${line}</div>`);
    return html`<article>
      <header><div>${i.shop.logoUrl && html`<img src="${i.shop.logoUrl}" alt="">`}${block(d.seller)}</div>
      <div><h1>Invoice / Receipt</h1><strong>${i.invoiceNumber}</strong>${block(d.info)}</div></header>
      ${d.bill.length || d.ship.length ? html`<section><div><h2>Bill to</h2>${block(d.bill)}</div><div><h2>Ship to</h2>${block(d.ship)}</div></section>` : ""}
      <table><thead><tr>${d.columns.map((c) => html`<th>${c}</th>`)}</tr></thead>
      <tbody>${d.items.map((row) => html`<tr>${row.map((cell) => html`<td>${cell}</td>`)}</tr>`)}</tbody></table>
      <table class="amounts">${d.totals.map(([label, value]) => html`<tr class="${label === "Total" || label === "Net paid" ? "strong" : ""}"><td>${label}</td><td>${value}</td></tr>`)}</table>
      <h2>Payment transactions</h2>${block(d.transactions)}
    </article>`;
  })}</body></html>`.value;
}
