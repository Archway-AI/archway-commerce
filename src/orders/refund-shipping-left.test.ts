// NATIVEMONEY3 (review round 3, P2-1): after a full refund of shipping that paid out less than the shipping, the shipping left is what the refunds
// did not book, for the planner and for the guard alike. The guard values the shipping a refund names exactly as the planner does, so the planner's
// own quote is accepted and one cent more is refused, on REST and on Admin GraphQL. The shop sells in CAD: A 20.00, B 10.00, CAD 5.00 shipping.
// Every expected figure is worked by hand.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "./test-support.ts";

let w: OrderWorld;
before(async () => {
  w = await orderWorld("nm3shipleft", { stockA: 60 });
  await w.t.pool.query("update base.cm__shops set flat_shipping_minor=500, tax_mode='stripe_tax' where org_id=$1", [w.shop.orgId]);
  // CENT takes CAD 0.01 off an order; on A x2 + B it falls on A: A's net 39.99 is shared 20.00 then 19.99 over its two units.
  await w.ok("POST", "/discounts", { method: "code", code: "CENT", kind: "fixed_amount", class: "order", amountOffMinor: "1", currency: "CAD" }, 201);
});
after(async () => { await settleBackgroundEmails(); await w.done(); });

/** A x2 and B with CENT and CAD 5.00 shipping; `tax` and `shippingTax` as Stripe Tax charged them. */
async function placed(tax = 0, shippingTax = 0) {
  const o = await w.place([{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 1 }], { tax, shippingTax, codes: ["CENT"] });
  const { rows } = await w.t.pool.query("select id, discount_minor from base.cm__order_lines where order_id=$1 and variant_id=$2", [o.id, w.shop.A.id]);
  assert.equal(rows[0].discount_minor, "1", "CENT is on A");
  assert.equal(o.shippingMinor, 500n);
  return { o, gid: `gid://shopify/Order/${o.legacyId}`, A: rows[0].id as string };
}

const stripe = (amountMinor: number) => ({ transactions: [{ amountMinor, gateway: "stripe", kind: "REFUND" }] });
/** REST POST /refunds; its status. */
const rest = async (number: number, body: Record<string, unknown>) => (await w.admin("POST", `/orders/${number}/refunds`, { reason: "nm3", ...body })).status;
/** REST: one unit of A and `shipping`, for an explicit Stripe transaction; its status. */
const restUnit = (number: number, A: string, amountMinor: number, shipping: Record<string, unknown>) =>
  rest(number, { refundLineItems: [{ lineItemId: A, quantity: 1 }], shipping, ...stripe(amountMinor) });
/** REST: the planner's quote for one unit of A and `shipping` (minor units). */
async function quote(number: number, A: string, shipping: Record<string, unknown>) {
  const s = await w.ok("POST", `/orders/${number}/refunds/suggest`, { refundLineItems: [{ lineItemId: A, quantity: 1 }], shipping });
  return Number(s.suggestedRefund.amountMinor);
}
/** Admin GraphQL refundCreate of one unit of A and `shipping`, with an explicit Stripe transaction of `amount`; its user errors. */
async function gqlUnit(gid: string, A: string, amount: string, shipping: Record<string, unknown>) {
  const input = { orderId: gid, refundLineItems: [{ lineItemId: `gid://shopify/LineItem/${A}`, quantity: 1 }], shipping,
    transactions: [{ amount, gateway: "stripe", kind: "REFUND", orderId: gid }] };
  const r = await w.app.request("/admin/api/2026-10/graphql.json", { method: "POST",
    headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
    body: JSON.stringify({ query: "mutation($input: RefundInput!, $key: String!) { refundCreate(input: $input) @idempotent(key: $key) { refund { id } userErrors { field message } } }", variables: { input, key: crypto.randomUUID() } }) });
  return ((await r.json()) as { data: { refundCreate: { userErrors: unknown[] } } }).data.refundCreate.userErrors;
}
const refunded = async (id: string) => Number((await w.t.pool.query("select refunded_minor from base.cm__orders where id=$1", [id])).rows[0].refunded_minor);
/** Each refund's [amount, shipping, tax], oldest first. */
const refundRows = async (id: string) => (await w.t.pool.query("select amount_minor, shipping_minor, tax_minor from base.cm__refunds where order_id=$1 order by created_at, id", [id]))
  .rows.map((r) => [Number(r.amount_minor), Number(r.shipping_minor), Number(r.tax_minor)]);
/** What the refunds booked on A: [subtotal, tax] of each refund line, oldest first. */
const bookedA = async (A: string) => (await w.t.pool.query(`select rl.subtotal_minor, rl.tax_minor from base.cm__refund_lines rl join base.cm__refunds r on r.org_id = rl.org_id and r.id = rl.refund_id
  where rl.order_line_id=$1 order by r.created_at, r.id`, [A])).rows.map((r) => [Number(r.subtotal_minor), Number(r.tax_minor)]);

const full = { fullRefund: true };

/** Codex's steps 1 and 2: the first A for 20.00, then the shipping named in full, as 5.00 or as 4.99, and paid 4.99. */
async function afterPartialShipping(shipping: Record<string, unknown>) {
  const p = await placed();
  assert.equal(await restUnit(p.o.number, p.A, 2000, {}), 201, "the first A: 20.00");
  assert.equal(await rest(p.o.number, { shipping, ...stripe(499) }), 201, "the shipping, paid 4.99");
  assert.deepEqual(await refundRows(p.o.id), [[2000, 0, 0], [499, 499, 0]], "4.99 of shipping booked; 0.01 left");
  // The second A: 39.99 - 20.00 = 19.99. The shipping left: 5.00 - 4.99 = 0.01. 19.99 + 0.01 = 20.00.
  assert.equal(await quote(p.o.number, p.A, full), 2000);
  assert.equal(await quote(p.o.number, p.A, { amountMinor: 1 }), 2000);
  return p;
}

for (const [name, shipping] of [["in full", full], ["as 5.00", { amountMinor: 500 }], ["as 4.99", { amountMinor: 499 }]] as const) {
  test(`REST: shipping named ${name} and paid 4.99; the second A with the shipping left is 20.00: 20.01 is refused, 20.00 is paid`, async () => {
    const p = await afterPartialShipping(shipping);
    assert.equal(await restUnit(p.o.number, p.A, 2001, full), 409, "one cent above the quote");
    assert.equal(await refunded(p.o.id), 2499, "nothing more paid");
    assert.equal(await restUnit(p.o.number, p.A, 2000, full), 201, "the quote");
    assert.equal(await refunded(p.o.id), 4499);
    assert.deepEqual((await refundRows(p.o.id))[2], [2000, 1, 0], "the last 0.01 of shipping booked");
    assert.deepEqual(await bookedA(p.A), [[2000, 0], [1999, 0]]);
  });

  test(`Admin GraphQL: shipping named ${name} and paid 4.99; the second A with the shipping left is 20.00: 20.01 is refused, 20.00 is paid`, async () => {
    const p = await afterPartialShipping(shipping);
    assert.notDeepEqual(await gqlUnit(p.gid, p.A, "20.01", full), [], "one cent above the quote");
    assert.equal(await refunded(p.o.id), 2499, "nothing more paid");
    assert.deepEqual(await gqlUnit(p.gid, p.A, "20.00", full), [], "the quote");
    assert.equal(await refunded(p.o.id), 4499);
    assert.deepEqual((await refundRows(p.o.id))[2], [2000, 1, 0], "the last 0.01 of shipping booked");
    assert.deepEqual(await bookedA(p.A), [[2000, 0], [1999, 0]]);
  });
}

test("shipping refunded in three steps: in full paid 2.00, in full paid 2.00, then the first A with the last 1.00: 21.00 on REST and GraphQL", async () => {
  for (const route of ["rest", "gql"] as const) {
    const p = await placed();
    assert.equal(await rest(p.o.number, { shipping: full, ...stripe(200) }), 201);
    assert.equal(await rest(p.o.number, { shipping: full, ...stripe(200) }), 201);
    assert.deepEqual(await refundRows(p.o.id), [[200, 200, 0], [200, 200, 0]], "4.00 of shipping booked; 1.00 left");
    // The first A: 39.99 x 1/2 = 19.995 -> 20.00. The shipping left: 5.00 - 4.00 = 1.00.
    assert.equal(await quote(p.o.number, p.A, full), 2100, route);
    if (route === "rest") {
      assert.equal(await restUnit(p.o.number, p.A, 2101, full), 409);
      assert.equal(await restUnit(p.o.number, p.A, 2100, full), 201);
    } else {
      assert.notDeepEqual(await gqlUnit(p.gid, p.A, "21.01", full), []);
      assert.deepEqual(await gqlUnit(p.gid, p.A, "21.00", full), []);
    }
    assert.equal(await refunded(p.o.id), 2500, route);
    assert.deepEqual((await refundRows(p.o.id))[2], [2100, 100, 0], route);
  }
});

test("taxed shipping: CAD 0.65 on the CAD 5.00 shipping; in full paid 2.26, then the first A with the rest: 23.10 on REST and GraphQL", async () => {
  for (const route of ["rest", "gql"] as const) {
    const p = await placed(65, 65);
    assert.equal(await rest(p.o.number, { shipping: full, ...stripe(226) }), 201);
    // The planner books a payout below the shipping and its tax as shipping first (as on base): 2.26 of shipping, no tax.
    assert.deepEqual(await refundRows(p.o.id), [[226, 226, 0]], route);
    // The first A: 20.00, no tax on the lines. The shipping left: 5.00 - 2.26 = 2.74. Its tax: 0.65 less the share of the shipping booked,
    // 0.65 x 2.26 / 5.00 = 0.2938 -> 0.29, so 0.36. 20.00 + 2.74 + 0.36 = 23.10.
    assert.equal(await quote(p.o.number, p.A, full), 2310, route);
    if (route === "rest") {
      assert.equal(await restUnit(p.o.number, p.A, 2311, full), 409);
      assert.equal(await restUnit(p.o.number, p.A, 2310, full), 201);
    } else {
      assert.notDeepEqual(await gqlUnit(p.gid, p.A, "23.11", full), []);
      assert.deepEqual(await gqlUnit(p.gid, p.A, "23.10", full), []);
    }
    assert.equal(await refunded(p.o.id), 226 + 2310, route);
    assert.deepEqual((await refundRows(p.o.id))[1], [2310, 274, 36], route);
  }
});

test("a goodwill refund by amount, then the first A with all the shipping: 25.00 on REST and GraphQL", async () => {
  for (const route of ["rest", "gql"] as const) {
    const p = await placed();
    assert.equal(await rest(p.o.number, { amountMinor: 100 }), 201, "goodwill 1.00");
    // The first A: 20.00. The shipping: 5.00, none of it booked by the goodwill refund.
    assert.equal(await quote(p.o.number, p.A, full), 2500, route);
    if (route === "rest") {
      assert.equal(await restUnit(p.o.number, p.A, 2501, full), 409);
      assert.equal(await restUnit(p.o.number, p.A, 2500, full), 201);
    } else {
      assert.notDeepEqual(await gqlUnit(p.gid, p.A, "25.01", full), []);
      assert.deepEqual(await gqlUnit(p.gid, p.A, "25.00", full), []);
    }
    assert.equal(await refunded(p.o.id), 2600, route);
    assert.deepEqual(await refundRows(p.o.id), [[100, 0, 0], [2500, 500, 0]], route);
  }
});
