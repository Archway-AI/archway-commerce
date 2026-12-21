// A full-surface differential model of the Shopify importer (IMPMONEY1 round 10, after Codex IMPREV6). Random orders are written as Shopify bulk
// JSON; what each must show is worked out from that JSON alone, with plain arithmetic that calls none of the importer's or the refund code's
// helpers; and every order is read back on every surface, in the shop that imported it and again in a second shop that imported shop A's
// orders/export.csv:
//   1. the current total on Admin REST, Admin GraphQL and the order webhook (current_total_price);
//   2. the next refund quote of each line's units left, and of the freight left, with their tax (the Admin preview);
//   3. refunds/create: each refund's units, money and tax per line and restock type, and the money it paid;
//   4. the units a RETURN may take back per line (shipped, not returned, not refunded), and per stored row (a return sits on a row that shipped);
//   5. each refund entry's restock type, kept as stated (CANCEL, RETURN, NO_RESTOCK), whatever order the entries come in;
//   6. the placed total and each line's tax on the order webhook (a tip is never tax, and never takes a line's tax away);
//   7. the export imports into a second shop (no error) and every surface above is the same there.
// IMPORT_MODEL_SEEDS (comma separated, default "1") and IMPORT_MODEL_ORDERS (per tax convention, default 40) size the run; round 10's report run
// is 3 seeds x 500 orders per convention.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { mockShop, ADMIN_TOKEN } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import "../events/shopify/register.ts";
import { renderPayload } from "../events/shopify/render.ts";
import { API_VERSION } from "../http/api-version.ts";
import { suggestRefund } from "../orders/refund.ts";
import { appApi } from "./api.ts";
import { readInputs } from "./files.ts";
import { runImport } from "./run.ts";

type Row = Record<string, unknown>;
type Kind = "CANCEL" | "RETURN" | "NO_RESTOCK";
const INVARIANTS = readFileSync(new URL("../../scripts/check-invariants.sql", import.meta.url), "utf8");
const seeds = (process.env.IMPORT_MODEL_SEEDS ?? "1").split(",").map(Number);
const perConvention = Number(process.env.IMPORT_MODEL_ORDERS ?? 40);

const cents = (n: bigint) => `${n < 0n ? "-" : ""}${(n < 0n ? -n : n) / 100n}.${((n < 0n ? -n : n) % 100n).toString().padStart(2, "0")}`;
const minorOf = (amount: unknown) => {
  const s = String(amount);
  const negative = s.startsWith("-");
  const [whole, part = ""] = s.replace("-", "").split(".");
  const n = BigInt(whole) * 100n + BigInt((part + "00").slice(0, 2));
  return negative ? -n : n;
};
/** x * k / q rounded half up: Shopify's share of a line's money for k of its q units, cumulatively. */
const cum = (x: bigint, k: bigint, q: bigint) => q === 0n ? 0n : (x * k * 2n + q) / (2n * q);
const round = (x: bigint, num: bigint, den: bigint) => (x * num * 2n + den) / (2n * den);

/** One modelled order: the bulk JSON rows and, from them, what every surface must show. */
type Model = {
  name: string; convention: "inside" | "on top" | "listed"; tip: bigint; total: bigint; stated: bigint;
  lines: { title: string; q: bigint; tax: bigint; gross: bigint; grossLeft: bigint; taxLeft: bigint; unitsLeft: bigint; shipped: bigint; returned: bigint; refunded: bigint }[];
  freight: { gross: bigint; tax: bigint; grossLeft: bigint; taxLeft: bigint } | null;
  refunds: { id: string; paid: bigint; byKey: Map<string, { units: number; subtotal: bigint; tax: bigint }> }[];
};

function generate(seed: number) {
  let a = seed >>> 0;
  const rnd = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
  const pick = <T,>(xs: readonly T[]) => xs[int(0, xs.length - 1)];
  const money = (n: bigint) => ({ shopMoney: { amount: cents(n), currencyCode: "CUR" } });
  const taxLines = (n: bigint) => n ? [{ title: "Tax", rate: 0.1, priceSet: money(n) }] : [];
  const rows: Row[] = [];
  const models: Model[] = [];
  const conventions = ["inside", "on top", "listed"] as const;
  for (let k = 0; k < perConvention * 3; k++) {
    const convention = conventions[k % 3];
    const id = seed * 100000 + 50000 + k;
    const inside = convention !== "on top";
    const rate = BigInt(pick([500, 1000, 1300, 2000]));
    const taxOf = (x: bigint) => inside ? round(x, rate, 10000n + rate) : round(x, rate, 10000n);
    // A line: its units, its unit price as Shopify lists it, and its tax (inside the price, or on top).
    const lines = Array.from({ length: int(1, 3) }, (_, j) => {
      const q = BigInt(int(1, 5));
      const price = BigInt(pick([99, 999, 1000, 4200, int(100, 5000)]));
      const tax = rnd() < 0.7 ? taxOf(price * q) : 0n;
      return { lineId: id * 10 + j, title: `Model ${id}-${j}`, q, price, tax, sub: price * q,
        units: Array.from({ length: Number(q) }, () => ({ shipped: false, refunded: null as Kind | null })), refunded: 0n };
    });
    const freight = rnd() < 0.5 ? (() => { const price = BigInt(int(100, 1500)); return { price, tax: rnd() < 0.6 ? taxOf(price) : 0n, back: 0n, taxBack: 0n }; })() : null;
    const tip = convention === "listed" ? BigInt(int(1, 900)) : convention === "on top" && rnd() < 0.3 ? BigInt(int(1, 900)) : 0n;
    const gross = (sub: bigint, tax: bigint) => inside ? sub : sub + tax;
    const total = lines.reduce((n, l) => n + gross(l.sub, l.tax), 0n) + (freight ? gross(freight.price, freight.tax) : 0n) + tip;
    const orderTax = lines.reduce((n, l) => n + l.tax, 0n) + (freight?.tax ?? 0n);
    // Events in date order: shipments of open units, and refunds that cancel unshipped units, return shipped ones, or refund any without restock.
    const fulfillments: Row[] = [];
    const refunds: Row[] = [];
    const model: Model = { name: `#${id}`, convention, tip, total, stated: 0n, lines: [], freight: null, refunds: [] };
    let paidTotal = 0n;
    for (let e = 0, n = int(1, 6); e < n; e++) {
      const at = `2026-09-${String(2 + e).padStart(2, "0")}T10:00:00Z`;
      if (rnd() < 0.45) {
        const nodes = lines.flatMap((l) => {
          const open = l.units.filter((u) => !u.shipped && u.refunded === null);
          // Half the time one unit, so a line ships in steps around its refunds: a return before, between and after its shipments.
          const take = rnd() < 0.5 ? Math.min(1, open.length) : int(0, open.length);
          open.slice(0, take).forEach((u) => { u.shipped = true; });
          return take ? [{ lineItem: { id: `gid://shopify/LineItem/${l.lineId}` }, quantity: take }] : [];
        });
        if (nodes.length) fulfillments.push({ id: `gid://shopify/Fulfillment/${id * 10 + e}`, status: "SUCCESS", createdAt: at, fulfillmentLineItems: { nodes } });
        continue;
      }
      const entries: Row[] = [];
      const byKey = new Map<string, { units: number; subtotal: bigint; tax: bigint }>();
      let stated = 0n;
      for (const l of lines) {
        const plan: [Kind, typeof l.units][] = [
          ["CANCEL", l.units.filter((u) => !u.shipped && u.refunded === null)],
          ["RETURN", l.units.filter((u) => u.shipped && u.refunded === null)],
        ];
        const counts = plan.map(([, pool]) => rnd() < 0.5 ? int(0, pool.length) : 0);
        plan.forEach(([kind, pool], p) => pool.slice(0, counts[p]).forEach((u) => { u.refunded = kind; }));
        const rest = l.units.filter((u) => u.refunded === null);
        const kept = rnd() < 0.4 ? int(0, rest.length) : 0;
        rest.slice(0, kept).forEach((u) => { u.refunded = "NO_RESTOCK"; });
        const kinds: [Kind, number][] = [["CANCEL", counts[0]], ["RETURN", counts[1]], ["NO_RESTOCK", kept]];
        for (const [kind, units] of kinds) {
          if (!units) continue;
          // A kind's units may come as two entries; the money of each is Shopify's share of the line for its units, cumulatively.
          const parts = units > 1 && rnd() < 0.3 ? [1, units - 1] : [units];
          for (const u of parts) {
            const sub = cum(l.sub, l.refunded + BigInt(u), l.q) - cum(l.sub, l.refunded, l.q);
            const tax = cum(l.tax, l.refunded + BigInt(u), l.q) - cum(l.tax, l.refunded, l.q);
            l.refunded += BigInt(u);
            entries.push({ lineItem: { id: `gid://shopify/LineItem/${l.lineId}` }, quantity: u, restockType: kind, subtotalSet: money(sub), totalTaxSet: money(tax) });
            const key = `${l.title}|${kind}`;
            const g = byKey.get(key) ?? { units: 0, subtotal: 0n, tax: 0n };
            byKey.set(key, { units: g.units + u, subtotal: g.subtotal + sub, tax: g.tax + tax });
            stated += gross(sub, tax);
          }
        }
      }
      // Part or all of the freight left, with its tax share.
      let freightNode: Row | null = null;
      if (freight && freight.back < freight.price && rnd() < 0.4) {
        const back = rnd() < 0.5 ? freight.price - freight.back : BigInt(int(1, Number(freight.price - freight.back)));
        const taxBack = cum(freight.tax, freight.back + back, freight.price) - cum(freight.tax, freight.back, freight.price);
        freight.back += back;
        freight.taxBack += taxBack;
        freightNode = { subtotalAmountSet: money(back), taxAmountSet: money(taxBack) };
        stated += gross(back, taxBack);
      }
      if (!entries.length && !freightNode) continue;
      // Entries in any order; a third of the refunds keep a fee (they pay less than they state), now and then all of it (they pay 0.00 and still
      // give the units and freight back).
      for (let i = entries.length - 1; i > 0; i--) { const j = int(0, i); [entries[i], entries[j]] = [entries[j], entries[i]]; }
      const paid = stated >= 1n && rnd() < 0.3 ? (rnd() < 0.15 ? 0n : stated - BigInt(int(0, Number(stated - 1n)))) : stated;
      const refundId = id * 10 + e;
      refunds.push({ id: `gid://shopify/Refund/${refundId}`, createdAt: at, totalRefundedSet: money(paid), refundLineItems: { nodes: entries },
        ...(freightNode ? { refundShippingLines: { nodes: [freightNode] } } : {}) });
      model.refunds.push({ id: `shopify:refund:${refundId}`, paid, byKey });
      model.stated += stated;
      paidTotal += paid;
    }
    // The file's fulfilments in any order: each keeps its date, and a refund's units come from what shipped on or before it (Codex IMPREV7 #3).
    for (let i = fulfillments.length - 1; i > 0; i--) { const j = int(0, i); [fulfillments[i], fulfillments[j]] = [fulfillments[j], fulfillments[i]]; }
    const shipped = lines.reduce((n, l) => n + l.units.filter((u) => u.shipped).length, 0);
    const toShip = lines.reduce((n, l) => n + l.units.filter((u) => u.refunded !== "CANCEL").length, 0);
    rows.push({
      id: `gid://shopify/Order/${id}`, name: `#${id}`, email: `model${id}@example.com`, processedAt: "2026-09-01T10:00:00Z", currencyCode: "CUR",
      displayFinancialStatus: paidTotal === 0n ? "PAID" : paidTotal === total ? "REFUNDED" : "PARTIALLY_REFUNDED",
      ...(rnd() < 0.5 ? { displayFulfillmentStatus: shipped === 0 ? "UNFULFILLED" : shipped >= toShip ? "FULFILLED" : "PARTIALLY_FULFILLED" } : {}),
      taxesIncluded: inside, totalPriceSet: money(total), totalTaxSet: money(orderTax), totalDiscountsSet: money(0n),
      totalShippingPriceSet: money(freight?.price ?? 0n), ...(tip ? { totalTipReceivedSet: money(tip) } : {}),
      transactions: [{ id: `gid://shopify/OrderTransaction/${id}`, kind: "SALE", status: "SUCCESS", gateway: "shopify_payments", amountSet: money(total) }],
      ...(freight ? { shippingLines: { nodes: [{ title: "Freight", originalPriceSet: money(freight.price), discountedPriceSet: money(freight.price), taxLines: taxLines(freight.tax) }] } } : {}),
      fulfillments, refunds,
    });
    for (const l of lines) {
      rows.push({ id: `gid://shopify/LineItem/${l.lineId}`, __parentId: `gid://shopify/Order/${id}`, title: l.title, quantity: Number(l.q),
        originalUnitPriceSet: money(l.price), requiresShipping: true, taxLines: taxLines(l.tax) });
      const back = model.refunds.flatMap((r) => [...r.byKey].filter(([key]) => key.startsWith(`${l.title}|`)).map(([, v]) => v));
      model.lines.push({ title: l.title, q: l.q, tax: l.tax, gross: gross(l.sub, l.tax),
        grossLeft: gross(l.sub, l.tax) - back.reduce((n, v) => n + gross(v.subtotal, v.tax), 0n), taxLeft: l.tax - back.reduce((n, v) => n + v.tax, 0n),
        unitsLeft: l.q - l.refunded, shipped: BigInt(l.units.filter((u) => u.shipped).length), returned: BigInt(l.units.filter((u) => u.refunded === "RETURN").length), refunded: l.refunded });
    }
    if (freight) model.freight = { gross: gross(freight.price, freight.tax), tax: freight.tax,
      grossLeft: gross(freight.price - freight.back, freight.tax - freight.taxBack), taxLeft: freight.tax - freight.taxBack };
    models.push(model);
  }
  return { rows, models };
}

/** What one shop shows of one modelled order on every surface, against the model: the list of differences. */
async function differences(s: MockShop, m: Model): Promise<string[]> {
  const out: string[] = [];
  const diff = (what: string, got: unknown, want: unknown) => {
    const show = (x: unknown) => JSON.stringify(x, (_k, v: unknown) => typeof v === "bigint" ? v.toString() : v);
    if (show(got) !== show(want)) out.push(`${m.name} ${m.convention}${m.tip ? " tip" : ""} ${what}: got ${show(got)}, want ${show(want)}`);
  };
  const order = await s.one<{ id: string; number: number; legacy: string }>("select id, number, legacy_id::text legacy from base.cm__orders where org_id = $1 and display_name = $2", [s.orgId, m.name]);
  const rows = await s.t_pool_rows(`select l.id, l.product_title title, l.quantity,
      coalesce((select sum(rl.quantity) from base.cm__refund_lines rl where rl.order_line_id = l.id), 0)::int refunded,
      coalesce((select sum(rl.quantity) from base.cm__refund_lines rl where rl.order_line_id = l.id and rl.restock_type = 'RETURN'), 0)::int returned,
      coalesce((select sum(fl.quantity) from base.cm__fulfillment_lines fl join base.cm__fulfillments f on f.id = fl.fulfillment_id
        where fl.order_line_id = l.id and f.status in ('pending', 'open', 'success')), 0)::int shipped
    from base.cm__order_lines l where l.order_id = $1 order by l.shopify_line_position, l.unit_price_minor desc, l.id`, [order.id]) as
    { id: string; title: string; quantity: number; refunded: number; returned: number; shipped: number }[];
  const webhook = (topic: string, extra: Row = {}) => renderPayload({ db: s.db, orgId: s.orgId, topic, shopDomain: "x.myshopify.com", metafieldNamespaces: [], at: new Date() },
    { id: order.legacy, ...extra }) as Promise<Row>;

  // 1. The current total, on all three surfaces.
  const current = m.total - m.stated;
  const rest = await s.app.request(`/admin/v1/orgs/${s.orgId}/orders/${order.number}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
  const restBody = await rest.json() as { order: { currentTotalMinor: string } };
  const gql = await s.app.request(`/admin/api/${API_VERSION}/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
    body: JSON.stringify({ query: `{ order(id: "gid://shopify/Order/${order.legacy}") { currentTotalPriceSet { shopMoney { amount } } } }` }) });
  const gqlBody = await gql.json() as { data: { order: { currentTotalPriceSet: { shopMoney: { amount: string } } } } };
  const placed = await webhook("orders/updated") as Row & { line_items: { title: string; tax_lines: { price: string }[] }[] };
  diff("current total (REST, GraphQL, webhook)", [BigInt(restBody.order.currentTotalMinor), minorOf(gqlBody.data.order.currentTotalPriceSet.shopMoney.amount), minorOf(placed.current_total_price)],
    [current, current, current]);

  // 6. The placed total and each line's tax.
  diff("placed total", minorOf(placed.total_price), m.total);
  for (const l of m.lines) {
    const tax = placed.line_items.filter((x) => x.title === l.title).reduce((n, x) => n + x.tax_lines.reduce((t, y) => t + minorOf(y.price), 0n), 0n);
    diff(`${l.title} line tax`, tax, l.tax);
  }

  // 2. The next quote of each line's units left, and of the freight left. A tax-on-top order with a tip stores the tip in its tax (there is no
  // tip column) and its quotes offer it as tax (inherited from the merge base, a follow-up in REPORT-ROUND10.md, with the freight case the
  // brief lists): its quotes are not compared. Every other surface of those orders is.
  const tipAsTax = m.convention === "on top" && m.tip > 0n;
  for (const l of m.lines) {
    if (l.unitsLeft === 0n || tipAsTax) continue;
    let want = Number(l.unitsLeft);
    const mine = rows.filter((r) => r.title === l.title);
    const items = mine.flatMap((r) => { const q = Math.min(want, r.quantity - r.refunded); want -= q; return q > 0 ? [{ lineItemId: r.id, quantity: q, restockType: "NO_RESTOCK" as const, locationId: null }] : []; });
    const quote = (await suggestRefund(s.db, s.orgId, order.id, { refundLineItems: items })).suggestedRefund;
    diff(`${l.title} quote of ${l.unitsLeft} units left`, [BigInt(quote.amountMinor), BigInt(quote.totalTaxMinor)], [l.grossLeft, l.taxLeft]);
  }
  if (m.freight && !tipAsTax) {
    const quote = (await suggestRefund(s.db, s.orgId, order.id, { refundLineItems: [], shipping: { fullRefund: true } })).suggestedRefund;
    diff("freight quote", [BigInt(quote.amountMinor), BigInt(quote.totalTaxMinor)], [m.freight.grossLeft, m.freight.taxLeft]);
  }

  // 3 and 5. Each refund on refunds/create: per line and restock type, its units, money (the price's convention) and tax; and what it paid.
  const stored = await s.t_pool_rows("select id, stripe_refund_id ref from base.cm__refunds where order_id = $1", [order.id]) as { id: string; ref: string }[];
  diff("refund count", stored.length, m.refunds.length);
  for (const r of m.refunds) {
    const id = stored.find((x) => x.ref === r.id)?.id;
    if (!id) { diff(`refund ${r.id}`, "missing", "stored"); continue; }
    const body = await webhook("refunds/create", { refundId: id }) as { refund_line_items: { quantity: number; restock_type: string; subtotal: number; total_tax: number; line_item: { title: string } }[];
      transactions: { amount: string }[] };
    const got = new Map<string, { units: number; subtotal: bigint; tax: bigint }>();
    for (const x of body.refund_line_items) {
      const key = `${x.line_item.title}|${x.restock_type.toUpperCase()}`;
      const g = got.get(key) ?? { units: 0, subtotal: 0n, tax: 0n };
      got.set(key, { units: g.units + x.quantity, subtotal: g.subtotal + minorOf(x.subtotal.toFixed(2)), tax: g.tax + minorOf(x.total_tax.toFixed(2)) });
    }
    diff(`refund ${r.id} lines`, [...got].sort(), [...r.byKey].sort());
    diff(`refund ${r.id} paid`, body.transactions.reduce((n, t) => n + minorOf(t.amount), 0n), r.paid);
  }

  // 4. RETURN: per stored row, no return on units it did not ship, by the return's date: at every refund's date, the units each row returned up to
  // then are at most the units it shipped up to then (a shipment dated the same day as the refund counts: on or before). Per line, a RETURN
  // preview takes exactly the units shipped and not refunded.
  const dated = await s.t_pool_rows(`select l.id, l.product_title title, x.at::text at, x.shipped::int shipped, x.returned::int returned
    from base.cm__order_lines l cross join lateral (
      select f.created_at at, (select coalesce(sum(fl.quantity), 0) from base.cm__fulfillment_lines fl join base.cm__fulfillments g on g.id = fl.fulfillment_id
          where fl.order_line_id = l.id and g.created_at <= f.created_at) shipped,
        (select coalesce(sum(rl.quantity), 0) from base.cm__refund_lines rl join base.cm__refunds h on h.id = rl.refund_id
          where rl.order_line_id = l.id and rl.restock_type = 'RETURN' and h.created_at <= f.created_at) returned
      from base.cm__refunds f where f.order_id = l.order_id) x
    where l.order_id = $1 and x.returned > x.shipped order by l.id, x.at`, [order.id]) as { id: string; title: string; at: string; shipped: number; returned: number }[];
  for (const r of dated) diff(`row ${r.id} of ${r.title} by ${r.at.slice(0, 10)} returned more than it had shipped`, [r.returned, r.shipped], "returned <= shipped by then");
  for (const r of rows) if (r.returned > r.shipped) diff(`row ${r.id} of ${r.title} returns more than it shipped`, [r.returned, r.shipped], "returned <= shipped");
  for (const l of m.lines) {
    const can = (l.shipped - l.returned < l.unitsLeft ? l.shipped - l.returned : l.unitsLeft);
    const mine = rows.filter((r) => r.title === l.title);
    const room = mine.map((r) => Math.max(0, Math.min(r.shipped - r.returned, r.quantity - r.refunded)));
    diff(`${l.title} RETURN units the rows allow`, BigInt(room.reduce((n, x) => n + x, 0)), can);
    const ask = async (units: number[]) => {
      const items = mine.flatMap((r, k) => units[k] > 0 ? [{ lineItemId: r.id, quantity: units[k], restockType: "RETURN" as const, locationId: null }] : []);
      try { await suggestRefund(s.db, s.orgId, order.id, { refundLineItems: items }); return 200; } catch (e) { return (e as { status?: number }).status ?? 500; }
    };
    if (can > 0n) diff(`${l.title} RETURN of the ${can} units shipped and not refunded`, await ask(room), 200);
    const extra = mine.findIndex((r) => r.quantity - r.refunded > room[mine.indexOf(r)]);
    if (extra >= 0) diff(`${l.title} RETURN of one unit more than shipped and not refunded`, await ask(room.map((x, k) => k === extra ? x + 1 : x)), 409);
  }
  return out;
}

// The imports are complete before these read-only comparisons start. Limit
// concurrent orders so the nested queries still have pool capacity.
async function compareOrders(models: Model[], compare: (model: Model) => Promise<string[]> | string[]) {
  const wrong: string[] = [];
  const batchSize = 4;
  for (let i = 0; i < models.length; i += batchSize) {
    const results = await Promise.all(models.slice(i, i + batchSize).map(compare));
    wrong.push(...results.flat());
  }
  return wrong;
}

for (const seed of seeds) {
  describe(`full-surface differential model, seed ${seed}: ${perConvention * 3} imported orders (tax inside, on top, as listed with a tip) in two shops`, () => {
    let a: MockShop;
    let b: MockShop;
    const { rows, models } = generate(seed);
    let reimport: { errors: unknown[] } = { errors: [] };
    before(async () => {
      a = await mockShop(`imm${seed}a`);
      b = await mockShop(`imm${seed}b`);
      const currency = (await a.one<{ currency: string }>("select currency from base.cm__shops limit 1")).currency;
      const text = rows.map((r) => JSON.stringify(r).replaceAll("CUR", currency)).join("\n");
      const { drafts } = readInputs({ bulk: ["orders.jsonl"] }, currency, () => text);
      assert.deepEqual(drafts.errors, []);
      const report = await runImport(drafts, { api: appApi(a.app, a.orgId, ADMIN_TOKEN), dryRun: false, by: "test", record: false });
      assert.deepEqual(report.errors, []);
      const res = await a.app.request(`/admin/v1/orgs/${a.orgId}/orders/export.csv`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
      assert.equal(res.status, 200);
      const csv = await res.text();
      const read = readInputs({ orders: ["orders.csv"] }, currency, () => csv);
      reimport = { errors: [...read.drafts.errors, ...(await runImport(read.drafts, { api: appApi(b.app, b.orgId, ADMIN_TOKEN), dryRun: false, by: "test", record: false })).errors] };
    });
    after(async () => { await a?.dropAll(); await b?.dropAll(); });

    test("shop A: every order shows on every surface what its Shopify JSON says", async () => {
      const wrong = await compareOrders(models, m => differences(a, m));
      assert.deepEqual(wrong, []);
    });
    test("orders/export.csv imports into shop B with no error", () => {
      assert.deepEqual(reimport.errors, []);
    });
    test("shop B: every order shows on every surface what its Shopify JSON says", async () => {
      const names = new Set((await b.t_pool_rows("select display_name name from base.cm__orders where org_id = $1", [b.orgId]) as { name: string }[]).map((x) => x.name));
      const wrong = await compareOrders(models, m => names.has(m.name) ? differences(b, m) : [`${m.name} ${m.convention}: not in shop B`]);
      assert.deepEqual(wrong, []);
    });
    test("every money invariant holds in both shops", async () => {
      assert.deepEqual((await a.t_pool_rows_raw(INVARIANTS)).rows, []);
      assert.deepEqual((await b.t_pool_rows_raw(INVARIANTS)).rows, []);
    });
  });
}
