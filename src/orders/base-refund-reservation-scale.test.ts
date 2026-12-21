// The edit balance reads every live Base refund request of the order on each edit, link and payment (VTAXCALC4 P2: a sequential scan over 330k
// governance rows took about 400 ms, three to five times per action). Every statement it sends must reach the requests through the order key
// that 0512 indexes, at the reviewer's volume.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { baseRefundReservations, refundableOrderBalance } from "./base-refund-reservation.ts";
import { earlierClears } from "./line-tax-review.ts";
import { refundLinesProblem } from "./refund.ts";
import { orderWorld, type OrderWorld } from "./test-support.ts";

type Plan = { Plan: Record<string, unknown>; "Execution Time": number };

/** Every node of a plan, depth first. */
function nodes(node: Record<string, unknown>): Record<string, unknown>[] {
  return [node, ...((node.Plans as Record<string, unknown>[] | undefined) ?? []).flatMap(nodes)];
}

describe("Base refund reservations at 330k governance rows", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("brr_scale"); });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  test("each statement reads the requests through an order-scoped index, in under 5 ms", async () => {
    const placed = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const orgId = w.shop.orgId;
    // Every row still goes through the request trigger, which resolves each row's subjects one order lookup at a time (about 75 us a row,
    // 94% of the load). The same rows, split into contiguous slices of the series, load on separate pool connections at once.
    const slices = (from: number, to: number, each = 25_000) => Array.from({ length: Math.ceil((to - from + 1) / each) },
      (_, k): [number, number] => [from + k * each, Math.min(to, from + (k + 1) * each - 1)]);
    const insert = (count: number, action: string, executor: string, ref: string, status: string) => slices(1, count).map(([from, to]) => () => w.t.pool.query(`insert into base.cm__gov_requests
      (org_id,id,action,params,params_sha256,moves_money,level,requester,requester_id,idempotency_key,status,executor,reason,expires_at)
      select $1,gen_random_uuid(),$2,jsonb_build_object('idOrNumber', ${ref}, 'amountMinor', 100),'scale',true,1,'{}','owner',gen_random_uuid(),$3,$4,'Scale',now()
      from generate_series($5::int, $6::int) as i`, [orgId, action, status, executor, from, to]));
    const clears = slices(1, 20_000).map(([from, to]) => () => w.t.pool.query(`insert into base.cm__gov_requests
      (org_id,id,action,params,params_sha256,moves_money,level,requester,requester_id,idempotency_key,status,executor,reason,expires_at)
      select $1,gen_random_uuid(),'cm.order.clear_line_tax_review',jsonb_build_object('id', (10000 + i)::text, 'lineId', gen_random_uuid(), 'taxMinor', 1),'scale',false,1,'{}','owner','clr'||i,'executed','commerce','Scale',now()
      from generate_series($2::int, $3::int) as i`, [orgId, from, to]));
    // 328,000 other governed actions (128,000 of them refunds Commerce ran), 2,000 Base refunds of other orders, two of this one, and
    // 20,000 hand-set line taxes.
    const loads = [
      ...insert(200_000, "cm.order.update", "commerce", "(10000 + i)::text", "executed"),
      ...insert(128_000, "cm.payment.refund", "commerce", "(10000 + i)::text", "executed"),
      ...insert(2_000, "cm.payment.refund", "base", "(20000 + i)::text", "executed"),
      ...insert(2, "cm.payment.refund", "base", `'${placed.id}'`, "executed"),
      ...clears,
    ];
    let next = 0;
    await Promise.all(Array.from({ length: 6 }, async () => { while (next < loads.length) await loads[next++](); }));
    const { rows: [loaded] } = await w.t.pool.query(`select count(*)::int as rows, count(*) filter (where action = 'cm.payment.refund' and executor = 'base')::int as base_refunds,
      count(*) filter (where action = 'cm.order.clear_line_tax_review')::int as clears from base.cm__gov_requests where org_id = $1 and params_sha256 = 'scale'`, [orgId]);
    assert.deepEqual(loaded, { rows: 350_002, base_refunds: 2_002, clears: 20_000 }, "every slice loaded exactly once");
    await w.t.pool.query("analyze base.cm__gov_requests");

    const statements: { query: string; values: unknown[] }[] = [];
    const db = drizzle(w.t.pool, { logger: { logQuery(query, values) { statements.push({ query, values }); } } });
    const row = placed;
    const reservations = await baseRefundReservations(db, row);
    assert.deepEqual(reservations.map((r) => r.held), [100n, 100n]);
    await refundableOrderBalance(db, row);
    // A refund naming lines reads every live refund request of the order, whoever runs it; a hand-set line tax reads the line's earlier clears.
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [orgId, placed.id]);
    assert.equal(await refundLinesProblem(db, row, [{ lineItemId: line.id, quantity: 1 }], 1n), null);
    assert.deepEqual(await earlierClears(db, orgId, line.id, placed.id), []);

    for (const { query, values } of statements) {
      const { rows: [{ "QUERY PLAN": [plan] }] } = await w.t.pool.query<{ "QUERY PLAN": Plan[] }>(`explain (analyze, buffers, format json) ${query}`, values);
      const all = nodes(plan.Plan);
      const governance = all.filter((n) => n["Relation Name"] === "cm__gov_requests");
      console.log(`# ${plan["Execution Time"].toFixed(3)} ms; cm__gov_requests via ${governance.map((n) => `${n["Node Type"]}${n["Index Name"] ? ` ${n["Index Name"]}` : ""}`).join(", ") || "(not read)"}`);
      assert.deepEqual(governance.filter((n) => n["Node Type"] === "Seq Scan"), [], "no statement scans every governance row");
      // The order key (0512 for Base's refunds, 0730 for all), Base's own id (0512), a line's clears (0730), or one request by its primary key.
      for (const n of governance) assert.match(String(n["Index Name"]), /^cm__gov_requests_(base_refund_order_ix|refund_order_ix|base_id_ix|line_tax_clear_ix|pkey)$/, `${n["Node Type"]} ${n["Index Name"]}`);
      assert.ok(plan["Execution Time"] < 5, `${plan["Execution Time"]} ms`);
    }
  });

  test("at 120k processed refund events, each leg is found by its refund or payment intent, and no read is costed high enough for JIT", async () => {
    // VTAXCALC5 (Opus, lesson 30): the leg reads scanned every processed refund event of the shop (35 ms at 40k, 100 ms at 120k), and the
    // balance summed each request's legs by matching every leg again, costed at 34M and compiled with JIT (about 430 of its 450 ms).
    const placed = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const orgId = w.shop.orgId;
    const pi = placed.stripePaymentIntentId!;
    const { rows: requests } = await w.t.pool.query<{ id: string }>(`insert into base.cm__gov_requests
      (org_id,id,action,params,params_sha256,moves_money,level,requester,requester_id,idempotency_key,status,executor,reason,expires_at)
      select $1,gen_random_uuid(),'cm.payment.refund',jsonb_build_object('idOrNumber', $2::text, 'amountMinor', a),'scale',true,1,'{}','owner',gen_random_uuid(),'executed','base','Scale',now()
      from unnest(array[300, 200, 100]) with ordinality as x(a, n) order by n returning id`, [orgId, placed.id]);
    const [byCharge, byRefund, byLink] = requests.map((r) => r.id);
    await w.t.pool.query("insert into base.cm__refunds (org_id,id,order_id,amount_minor,stripe_refund_id,status) values ($1,gen_random_uuid(),$2,300,'re_scale_charge','succeeded'), ($1,gen_random_uuid(),$2,200,'re_scale_own','succeeded')", [orgId, placed.id]);
    // A third leg went back to the payment an order edit's link was paid with: the row names that payment intent (db/0289).
    await w.t.pool.query("insert into base.cm__refunds (org_id,id,order_id,amount_minor,stripe_refund_id,payment_intent,status) values ($1,gen_random_uuid(),$2,100,'re_scale_link','pi_scale_link','succeeded')", [orgId, placed.id]);
    const event = (id: string, type: string, object: unknown) => w.t.pool.query("insert into base.cm__provider_events (org_id,provider,event_id,type,payload,processed_at) values ($1,'stripe',$2,$3,$4,now())",
      [orgId, id, type, JSON.stringify({ data: { object } })]);
    // One leg reported in its charge's refund list, the other in its own event, as Stripe sends them.
    await event("evt_scale_charge", "charge.refunded", { id: "ch_scale", payment_intent: pi, currency: "cad",
      refunds: { data: [{ id: "re_scale_charge", amount: 300, currency: "cad", metadata: { governance_request_id: byCharge } }] } });
    await event("evt_scale_link", "charge.refunded", { id: "ch_scale_link", payment_intent: "pi_scale_link", currency: "cad",
      refunds: { data: [{ id: "re_scale_link", amount: 100, currency: "cad", metadata: { governance_request_id: byLink } }] } });
    await event("evt_scale_own", "refund.updated", { id: "re_scale_own", payment_intent: pi, amount: 200, currency: "cad", metadata: { governance_request_id: byRefund } });
    await w.t.pool.query(`insert into base.cm__provider_events (org_id,provider,event_id,type,payload,processed_at)
      select $1,'stripe','evt_bg_'||g, case when g % 2 = 0 then 'charge.refunded' else 'refund.updated' end,
        case when g % 2 = 0 then jsonb_build_object('data', jsonb_build_object('object', jsonb_build_object('id','ch_bg_'||g,'payment_intent','pi_bg_'||g,'currency','cad',
          'refunds', jsonb_build_object('data', jsonb_build_array(jsonb_build_object('id','re_bg_'||g,'amount',500,'metadata', jsonb_build_object('governance_request_id','breq_'||g)))))))
        else jsonb_build_object('data', jsonb_build_object('object', jsonb_build_object('id','re_bg_'||g,'payment_intent','pi_bg_'||g,'amount',500,'currency','cad')))
        end, now()
      from generate_series(1, 120000) g`, [orgId]);
    await w.t.pool.query("update base.cm__orders set refunded_minor = 600, financial_status = 'partially_refunded' where org_id = $1 and id = $2", [orgId, placed.id]);
    await w.t.pool.query("analyze base.cm__provider_events; analyze base.cm__gov_requests; analyze base.cm__refunds");

    const statements: { query: string; values: unknown[] }[] = [];
    const db = drizzle(w.t.pool, { logger: { logQuery(query, values) { statements.push({ query, values }); } } });
    const reservations = await baseRefundReservations(db, placed);
    assert.deepEqual(reservations.map((r) => [r.id, r.legs.length, r.held]).sort(), [[byCharge, 1, 0n], [byRefund, 1, 0n], [byLink, 1, 0n]].sort(), "each leg books its own request");
    assert.equal(await refundableOrderBalance(db, placed), placed.capturedMinor - 600n);

    const { rows: [{ jit_above_cost }] } = await w.t.pool.query("select current_setting('jit_above_cost')::float8 as jit_above_cost");
    for (const { query, values } of statements) {
      const { rows: [{ "QUERY PLAN": [plan] }] } = await w.t.pool.query<{ "QUERY PLAN": Plan[] }>(`explain (analyze, format json) ${query}`, values);
      const events = nodes(plan.Plan).filter((n) => n["Relation Name"] === "cm__provider_events");
      console.log(`# ${plan["Execution Time"].toFixed(3)} ms, cost ${plan.Plan["Total Cost"]}; cm__provider_events via ${events.map((n) => `${n["Node Type"]} ${n["Index Name"] ?? ""}`).join(", ") || "(not read)"}`);
      assert.deepEqual(events.filter((n) => n["Node Type"] === "Seq Scan"), [], "no statement scans the shop's refund events");
      assert.ok(Number(plan.Plan["Total Cost"]) < jit_above_cost, `costed at ${plan.Plan["Total Cost"]}: JIT would compile it`);
      assert.ok(plan["Execution Time"] < 5, `${plan["Execution Time"]} ms`);
    }
  });
});
