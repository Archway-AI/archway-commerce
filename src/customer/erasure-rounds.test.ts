// An erasure and each writer that puts the erased person's address on a draft or cart run AT THE SAME MOMENT, on records that name each other, round after round. Nothing answers 500,
// nothing deadlocks (pg_stat_database), no row about what a writer typed is stamped with or labelled for the erased person afterwards, and erasing the person again finds nothing to change.
import assert from "node:assert/strict";
import { test } from "node:test";
import { writeCart } from "../cart/cart.ts";
import { orderWorld } from "../orders/test-support.ts";
import { addr, draft, mk } from "./erasure-test-support.ts";

test("erasure against every writer of an address on a draft or cart, at the same moment", async () => {
  const w = await orderWorld("b14rounds");
  try {
    const rounds = Number(process.env.ROUNDS ?? 10);
    const deadlocks = async () => Number((await w.t.pool.query("select deadlocks from pg_stat_database where datname = current_database()")).rows[0].deadlocks);
    const before = await deadlocks();
    const outcomes: Record<string, number> = {};
    const bad: string[] = [];
    const ids: string[] = [];
    for (let i = 0; i < rounds; i++) {
      const A = `round-a${i}@zqr-rounds.test`;
      const a = await mk(w, A, `Zqra${i}`);
      ids.push(a);
      const l = await mk(w, `round-l${i}@yqr-rounds.test`, `Yqrl${i}`);
      const d0 = await draft(w, `Yqrd0${i}`, {});
      const dl = await draft(w, `Yqrdl${i}`, { customerId: l });
      const d2 = await draft(w, `Yqrd2${i}`, {});
      const results = await Promise.all([
        w.admin("POST", `/customers/${a}/privacy/redact`, { force: true, by: "mike", reason: "round" }),
        w.admin("PATCH", `/draft-orders/${d0.id}`, { expectedVersion: d0.version, email: A, note: `Zqrnote ${i}`, shippingAddress: addr(`1 Zqrstreet ${i}`, `Zqrfirst${i}`) }),
        w.admin("POST", "/draft-orders", { email: A, note: `Zqrnew ${i}`, shippingAddress: addr(`2 Zqrstreet ${i}`, `Zqrsecond${i}`), lines: [{ title: `Zqrline ${i}`, quantity: 1, priceMinor: 500 }] }),
        w.admin("PATCH", `/draft-orders/${dl.id}`, { expectedVersion: dl.version, email: A, note: `Yqrlive ${i}` }),
        w.admin("PATCH", `/draft-orders/${d2.id}`, { expectedVersion: d2.version, customerId: a, note: `Zqrassign ${i}` }),
        writeCart((w.shop as any).ctx, { kind: "create", input: { lines: [{ merchandiseId: w.shop.B.gid, quantity: 1 }], buyerIdentity: { email: A, phone: "+14165550777", deliveryAddressPreferences: [{ deliveryAddress: { firstName: `Zqrcart${i}`, address1: `3 Zqrstreet ${i}`, city: "Toronto", province: "ON", zip: "M5V 2T6", country: "CA" } }] } } } as never)
          .then((r) => ({ status: r.userErrors.length ? 400 : 200, json: r.userErrors })),
      ]);
      const key = results.map((r) => r.status).join("/");
      outcomes[key] = (outcomes[key] ?? 0) + 1;
      for (const r of results) if (r.status >= 500) bad.push(JSON.stringify(r.json).slice(0, 200));
    }
    assert.deepEqual(bad, [], "no writer and no erasure answers 500");
    assert.equal((await deadlocks()) - before, 0, `no deadlock (outcomes ${JSON.stringify(outcomes)})`);
    const ofThem = `array[${ids.map((id) => `'${id}'::uuid`).join(",")}]`;
    const left = (await w.t.pool.query(`
      select 'draft' k from base.cm__draft_orders d where org_id = $1 and email_holder_id = any(${ofThem}) and to_jsonb(d)::text ilike '%zqr%'
      union all select 'cart' from base.cm__carts c where org_id = $1 and email_holder_id = any(${ofThem}) and to_jsonb(c)::text ilike '%zqr%'
      union all select 'outbox:' || topic || ' ' || left(payload::text, 400) k from base.cm__outbox where org_id = $1 and subject_customer_ids && ${ofThem} and payload::text ilike '%zqr%'
      union all select 'request:' || action || ' ' || status || ' ' || left(params::text, 300) || ' ' || left(coalesce(outcome::text,''), 200) from base.cm__gov_requests where org_id = $1 and subject_customer_ids && ${ofThem} and (params::text ilike '%zqr%' or coalesce(outcome::text, '') ilike '%zqr%') and coalesce(outcome ->> 'code', '') <> 'refused_409'`, [w.shop.orgId])).rows;
    // (A request made after the erasure that names the erased person by id, to give them a draft, is refused with a 409: it keeps its note until they are erased again, and holds no address of theirs.)
    assert.deepEqual(left, [], "nothing a writer typed is stamped with or labelled for an erased person");
    const snapshot = async () => (await w.t.pool.query(`select 'd' k, md5(to_jsonb(d)::text) h from base.cm__draft_orders d where org_id = $1 union all select 'c', md5(to_jsonb(c)::text) from base.cm__carts c where org_id = $1
      union all select 'o', md5(payload::text) from base.cm__outbox where org_id = $1 union all select 'r:' || action || ':' || status, md5(params::text || coalesce(outcome::text, '') || coalesce(execution_result::text, '')) from base.cm__gov_requests where org_id = $1 and action <> 'cm.customers.redact' and status <> 'failed' order by 1, 2`, [w.shop.orgId])).rows;
    const state = await snapshot();
    for (const id of ids) assert.equal((await w.admin("POST", `/customers/${id}/privacy/redact`, { force: true, by: "mike", reason: "repeat" })).status, 200);
    const after = await snapshot();
    // The repeats add their own requests and events; every row that existed is as it was. (Left out: the erasure's own request, and a request that failed because its data was erased before it ran. Their stored outcome is a fixed sentence, which a repeat replaces with the marker: no personal data either way.)
    const gone = state.filter((s) => !after.some((x) => x.k === s.k && x.h === s.h));
    assert.deepEqual(gone, [], "a repeat of the erasure changes no row that was there");
    assert.deepEqual(await w.violations(), []);
  } finally { await w.done(); }
});
