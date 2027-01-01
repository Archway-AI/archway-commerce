// NATIVEMONEY2 (review round 2, P2-A): a refund that names lines may pay at most what the refund planner values those units at, the units still
// unrefunded valued with the rounding earlier refunds left (cumulative shares), and the planner's own quote is accepted. One valuation for the
// quote and the guard, on REST and on Admin GraphQL. The shop sells in CAD: A 20.00, B 10.00. Every expected figure is worked by hand.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { recoverHistoricalLineTaxes } from "../tax/historical-line-tax.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "./test-support.ts";

let w: OrderWorld;
before(async () => {
  w = await orderWorld("nm2quotecap", { stockA: 60 });
  await w.t.pool.query("update base.cm__shops set flat_shipping_minor=0, tax_mode='stripe_tax' where org_id=$1", [w.shop.orgId]);
  // CENT takes CAD 0.01 off an order; on A x2 + B it falls on A: A's net 39.99 is shared 20.00 then 19.99 over its two units.
  await w.ok("POST", "/discounts", { method: "code", code: "CENT", kind: "fixed_amount", class: "order", amountOffMinor: "1", currency: "CAD" }, 201);
});
after(async () => { await settleBackgroundEmails(); await w.done(); });

type Line = { variant: { id: string; gid: string; title: string }; quantity: number };

async function placed(lines: Line[], opts: { tax?: number; shippingTax?: number; codes?: string[] }) {
  const o = await w.place(lines, opts);
  const { rows } = await w.t.pool.query("select id, variant_id, quantity, discount_minor, tax_minor from base.cm__order_lines where order_id=$1", [o.id]);
  const line = (variant: { id: string }) => rows.find((r) => r.variant_id === variant.id)!;
  return { o, gid: `gid://shopify/Order/${o.legacyId}`, line };
}

/** REST: the planner's quote for the units, as the suggestion endpoint gives it (minor units). */
async function quote(number: number, lineId: string, quantity: number, extra: Record<string, unknown> = {}) {
  const s = await w.ok("POST", `/orders/${number}/refunds/suggest`, { refundLineItems: [{ lineItemId: lineId, quantity }], ...extra });
  return Number(s.suggestedRefund.amountMinor);
}
/** REST: a refund of the units for an explicit amount (minor units), as amountMinor, or as a transaction beside the shipping named; its status. */
async function restRefund(number: number, lineId: string, quantity: number, amountMinor: number, extra: Record<string, unknown> = {}) {
  const amount = "shipping" in extra ? { transactions: [{ amountMinor, gateway: "stripe", kind: "REFUND" }] } : { amountMinor };
  return (await w.admin("POST", `/orders/${number}/refunds`, { refundLineItems: [{ lineItemId: lineId, quantity }], ...amount, reason: "nm2", ...extra })).status;
}
/** Admin GraphQL refundCreate of the units; with `amount`, an explicit stripe transaction for it. Its user errors. */
async function gqlRefund(gid: string, lineId: string, quantity: number, amount?: string, extra: Record<string, unknown> = {}) {
  const input = { orderId: gid, refundLineItems: [{ lineItemId: `gid://shopify/LineItem/${lineId}`, quantity }], ...extra,
    ...(amount ? { transactions: [{ amount, gateway: "stripe", kind: "REFUND", orderId: gid }] } : {}) };
  const r = await w.app.request("/admin/api/2026-10/graphql.json", { method: "POST",
    headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
    body: JSON.stringify({ query: "mutation($input: RefundInput!, $key: String!) { refundCreate(input: $input) @idempotent(key: $key) { refund { id } userErrors { field message } } }", variables: { input, key: crypto.randomUUID() } }) });
  return ((await r.json()) as { data: { refundCreate: { userErrors: unknown[] } } }).data.refundCreate.userErrors;
}
const refunded = async (id: string) => Number((await w.t.pool.query("select refunded_minor from base.cm__orders where id=$1", [id])).rows[0].refunded_minor);
/** What the order's refunds booked on a line: [subtotal, tax] of each refund line, oldest first. */
const booked = async (lineId: string) => (await w.t.pool.query(`select rl.subtotal_minor, rl.tax_minor from base.cm__refund_lines rl join base.cm__refunds r on r.org_id = rl.org_id and r.id = rl.refund_id
  where rl.order_line_id=$1 order by r.created_at, r.id`, [lineId]))
  .rows.map((r) => [Number(r.subtotal_minor), Number(r.tax_minor)]);

/**
 * Codex's order: A x2 and B, CENT, no shipping, CAD 0.50 order tax and none on the lines. Merchandise 49.99; A's 39.99 takes 0.40 of the tax
 * (0.50 x 39.99 / 49.99 = 0.39996), 0.20 per unit by cumulative shares (0.50 x 20.00 / 49.99 = 0.2000 -> 0.20; 0.50 x 39.99 / 49.99 = 0.39996 ->
 * 0.40, less 0.20). First unit: 20.00 + 0.20 = 20.20. Second: 19.99 + 0.20 = 20.19.
 */
async function codexOrder() {
  const p = await placed([{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 1 }], { tax: 50, shippingTax: 0, codes: ["CENT"] });
  const A = p.line(w.shop.A);
  assert.deepEqual([A.discount_minor, A.tax_minor, p.line(w.shop.B).discount_minor], ["1", "0", "0"], "CENT on A; the lines hold no tax");
  assert.equal((await w.admin("POST", `/orders/${p.o.number}/refunds`, { refundLineItems: [{ lineItemId: A.id, quantity: 1 }], reason: "first" })).status, 201);
  assert.equal(await refunded(p.o.id), 2020, "the first unit: 20.00 + 0.20");
  return { ...p, A: A.id as string };
}

test("REST: the second unit's quote is 20.19; 20.20 is refused and 20.19 is paid", async () => {
  const { o, A } = await codexOrder();
  assert.equal(await quote(o.number, A, 1), 2019);
  assert.equal(await restRefund(o.number, A, 1, 2020), 409, "one cent above the quote");
  assert.equal(await refunded(o.id), 2020, "nothing more paid");
  assert.equal(await restRefund(o.number, A, 1, 2019), 201, "the quote");
  assert.equal(await refunded(o.id), 4039);
  assert.deepEqual(await booked(A), [[2000, 20], [1999, 20]]);
});

test("Admin GraphQL: the second unit's suggestion pays 20.19; an explicit 20.20 is refused and 20.19 is paid", async () => {
  const one = await codexOrder();
  assert.notDeepEqual(await gqlRefund(one.gid, one.A, 1, "20.20"), [], "one cent above the quote");
  assert.equal(await refunded(one.o.id), 2020, "nothing more paid");
  assert.deepEqual(await gqlRefund(one.gid, one.A, 1, "20.19"), []);
  assert.equal(await refunded(one.o.id), 4039);
  assert.deepEqual(await booked(one.A), [[2000, 20], [1999, 20]]);
  // With no transactions refundCreate pays the planner's figure.
  const two = await codexOrder();
  assert.deepEqual(await gqlRefund(two.gid, two.A, 1), []);
  assert.equal(await refunded(two.o.id), 4039);
});

test("both of A's units at once: 39.99 + 0.40 = 40.39; 40.40 is refused", async () => {
  const p = await placed([{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 1 }], { tax: 50, shippingTax: 0, codes: ["CENT"] });
  const A = p.line(w.shop.A).id as string;
  assert.equal(await quote(p.o.number, A, 2), 4039);
  assert.equal(await restRefund(p.o.number, A, 2, 4040), 409);
  assert.notDeepEqual(await gqlRefund(p.gid, A, 2, "40.40"), []);
  assert.equal(await restRefund(p.o.number, A, 2, 4039), 201);
  assert.equal(await refunded(p.o.id), 4039);
});

test("the second unit with all the shipping: 19.99 + 0.20 + 5.00 + 0.10 = 25.29; 25.30 is refused", async () => {
  await w.t.pool.query("update base.cm__shops set flat_shipping_minor=500 where org_id=$1", [w.shop.orgId]);
  try {
    // Tax 0.60, 0.10 of it the shipping's: the merchandise's 0.50 is shared as in Codex's order.
    const p = await placed([{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 1 }], { tax: 60, shippingTax: 10, codes: ["CENT"] });
    const A = p.line(w.shop.A).id as string;
    assert.equal(await restRefund(p.o.number, A, 1, 2020), 201, "the first unit, 20.00 + 0.20");
    const shipping = { shipping: { fullRefund: true } };
    assert.equal(await quote(p.o.number, A, 1, shipping), 2529);
    assert.equal(await restRefund(p.o.number, A, 1, 2530, shipping), 409);
    assert.notDeepEqual(await gqlRefund(p.gid, A, 1, "25.30", shipping), []);
    assert.deepEqual(await gqlRefund(p.gid, A, 1, "25.29", shipping), []);
    assert.equal(await refunded(p.o.id), 2020 + 2529);
  } finally {
    await w.t.pool.query("update base.cm__shops set flat_shipping_minor=0 where org_id=$1", [w.shop.orgId]);
  }
});

test("three SAVE10 units of A and B, CAD 1.01 order tax: 18.29 for each unit on three requests, 18.30 refused each time, a fourth refused", async () => {
  // SAVE10: A nets 3 x 18.00 = 54.00, B 9.00; merchandise 63.00. Cumulative tax shares of 1.01: 1.01 x 18/63 = 0.2886 -> 0.29; x 36/63 = 0.5771 ->
  // 0.58 (0.29); x 54/63 = 0.8657 -> 0.87 (0.29). Each unit: 18.00 + 0.29 = 18.29.
  const p = await placed([{ variant: w.shop.A, quantity: 3 }, { variant: w.shop.B, quantity: 1 }], { tax: 101, shippingTax: 0, codes: ["SAVE10"] });
  const A = p.line(w.shop.A).id as string;
  for (const [i, route] of (["rest", "gql", "rest"] as const).entries()) {
    assert.equal(await quote(p.o.number, A, 1), 1829, `quote ${i + 1}`);
    if (route === "rest") {
      assert.equal(await restRefund(p.o.number, A, 1, 1830), 409, `request ${i + 1}: 18.30`);
      assert.equal(await restRefund(p.o.number, A, 1, 1829), 201, `request ${i + 1}: 18.29`);
    } else {
      assert.notDeepEqual(await gqlRefund(p.gid, A, 1, "18.30"), [], `request ${i + 1}: 18.30`);
      assert.deepEqual(await gqlRefund(p.gid, A, 1, "18.29"), [], `request ${i + 1}: 18.29`);
    }
  }
  assert.equal(await refunded(p.o.id), 3 * 1829);
  assert.equal(await restRefund(p.o.number, A, 1, 1), 409, "no unit of A is left");
  assert.deepEqual(await booked(A), [[1800, 29], [1800, 29], [1800, 29]]);
});

test("a goodwill refund by amount alone does not change what the units are worth: the line still pays 20.20 then 20.19", async () => {
  const p = await placed([{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 1 }], { tax: 50, shippingTax: 0, codes: ["CENT"] });
  const A = p.line(w.shop.A).id as string;
  assert.equal((await w.admin("POST", `/orders/${p.o.number}/refunds`, { amountMinor: 100, reason: "goodwill" })).status, 201);
  assert.equal(await restRefund(p.o.number, A, 1, 2021), 409);
  assert.equal(await restRefund(p.o.number, A, 1, 2020), 201);
  assert.equal(await restRefund(p.o.number, A, 1, 2020), 409);
  assert.equal(await restRefund(p.o.number, A, 1, 2019), 201);
  assert.equal(await refunded(p.o.id), 100 + 2020 + 2019);
});

test("three CAD 1.01 units of B with CAD 0.02 off: 1.00, 1.01, 1.00 by cumulative shares; one cent more is refused each time", async () => {
  // B's net 3.03 - 0.02 = 3.01: 3.01 x 1/3 = 1.0033 -> 1.00; x 2/3 = 2.0067 -> 2.01 (1.01); 3.01 (1.00). No tax.
  await w.t.pool.query("update base.cm__variants set price_minor=101 where id=$1", [w.shop.B.id]);
  try {
    await w.ok("POST", "/discounts", { method: "code", code: "TWOCENTS", kind: "fixed_amount", class: "order", amountOffMinor: "2", currency: "CAD" }, 201);
    const p = await placed([{ variant: w.shop.B, quantity: 3 }], { codes: ["TWOCENTS"] });
    const B = p.line(w.shop.B);
    assert.deepEqual([B.discount_minor, B.tax_minor], ["2", "0"]);
    for (const [i, unit] of [100, 101, 100].entries()) {
      assert.equal(await quote(p.o.number, B.id, 1), unit, `quote ${i + 1}`);
      if (i === 1) {
        assert.notDeepEqual(await gqlRefund(p.gid, B.id, 1, ((unit + 1) / 100).toFixed(2)), [], `request ${i + 1}: one cent more`);
        assert.deepEqual(await gqlRefund(p.gid, B.id, 1, (unit / 100).toFixed(2)), [], `request ${i + 1}`);
      } else {
        assert.equal(await restRefund(p.o.number, B.id, 1, unit + 1), 409, `request ${i + 1}: one cent more`);
        assert.equal(await restRefund(p.o.number, B.id, 1, unit), 201, `request ${i + 1}`);
      }
    }
    assert.equal(await refunded(p.o.id), 301);
    assert.deepEqual(await booked(B.id), [[100, 0], [101, 0], [100, 0]]);
  } finally {
    await w.t.pool.query("update base.cm__variants set price_minor=1000 where id=$1", [w.shop.B.id]);
  }
});

test("lines that hold their own tax: three units of A with CAD 1.00 line tax pay 20.33, 20.34, 20.33; one cent more is refused each time", async () => {
  // A's tax 1.00 over three units: 1.00 x 1/3 = 0.3333 -> 0.33; x 2/3 = 0.6667 -> 0.67 (0.34); 1.00 (0.33).
  const p = await placed([{ variant: w.shop.A, quantity: 3 }, { variant: w.shop.B, quantity: 1 }], { tax: 100, shippingTax: 0 });
  w.stripe.historicalTaxLines = async () => [
    { reference: w.shop.A.id, quantity: 3, amount: 6000, tax: 100, behavior: "exclusive" },
    { reference: w.shop.B.id, quantity: 1, amount: 1000, tax: 0, behavior: "exclusive" },
  ];
  await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId);
  const A = (await w.t.pool.query("select id, edited_tax_minor from base.cm__order_lines where order_id=$1 and variant_id=$2", [p.o.id, w.shop.A.id])).rows[0];
  assert.equal(A.edited_tax_minor, "100", "A holds its tax, as the recovery sweep read it");
  for (const [i, unit] of [2033, 2034, 2033].entries()) {
    assert.equal(await quote(p.o.number, A.id, 1), unit, `quote ${i + 1}`);
    assert.equal(await restRefund(p.o.number, A.id, 1, unit + 1), 409, `request ${i + 1}: one cent more`);
    assert.notDeepEqual(await gqlRefund(p.gid, A.id, 1, ((unit + 1) / 100).toFixed(2)), [], `request ${i + 1}: one cent more`);
    assert.equal(await restRefund(p.o.number, A.id, 1, unit), 201, `request ${i + 1}`);
  }
  assert.equal(await refunded(p.o.id), 2033 + 2034 + 2033);
  assert.deepEqual(await booked(A.id), [[2000, 33], [2000, 34], [2000, 33]]);
});
