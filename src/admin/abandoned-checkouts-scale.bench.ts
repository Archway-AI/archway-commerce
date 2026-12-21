// Times GET /abandoned-checkouts?first=50 as the number of carts grows. Not part of the test suite (the name does not end in .test.ts).
//   DATABASE_URL=postgres://... node src/admin/abandoned-checkouts-scale.bench.ts 500 1500 3000 10000
// Each size starts from one real checkout and clones its cart and checkout N times with SQL, all open and unpaid, with zero orders.
import { sql } from "drizzle-orm";
import { beginCheckout } from "../checkout/test-support.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld } from "../orders/test-support.ts";

const sizes = process.argv.slice(2).map(Number).filter((n) => Number.isInteger(n) && n > 0);
if (!sizes.length) sizes.push(500, 1500, 3000);
const RUNS = 5;

const w = await orderWorld("abandoned_scale");
try {
  const staff = (await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Bench Staff" })).key;
  const template = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.A, quantity: 1 }], [], "bench@example.com");
  const get = async (path: string) => {
    const t0 = performance.now();
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, { headers: { authorization: `Bearer ${staff}` } });
    const body = (await res.json()) as { counts?: { all: number }; abandonedCheckouts?: unknown[]; error?: string };
    if (res.status !== 200) throw new Error(`${path}: ${res.status} ${JSON.stringify(body)}`);
    return { ms: performance.now() - t0, body };
  };
  let have = 1;
  console.log("| carts | median ms (first=50, 5 runs) | min ms | rows | counts.all |");
  console.log("|---:|---:|---:|---:|---:|");
  for (const size of sizes) {
    const add = size - have;
    if (add > 0) {
      await w.db.execute(sql`drop table if exists public.bench_ids`);
      await w.db.execute(sql`create unlogged table public.bench_ids as select i, gen_random_uuid() as cart_id, gen_random_uuid() as checkout_id from generate_series(1, ${add}) i`);
      await w.db.execute(sql`
        insert into base.cm__carts
          select (jsonb_populate_record(null::base.cm__carts, to_jsonb(k) || jsonb_build_object(
            'id', b.cart_id, 'token', 'bench_' || b.cart_id::text, 'buyer_email', 'bench' || ${have} + b.i || '@example.com',
            'updated_at', now() - make_interval(mins => ${have} + b.i)))).*
          from base.cm__carts k, public.bench_ids b where k.org_id = ${w.shop.orgId} and k.id = ${template.cart.id}`);
      await w.db.execute(sql`
        insert into base.cm__checkouts
          select (jsonb_populate_record(null::base.cm__checkouts, to_jsonb(c) || jsonb_build_object(
            'id', b.checkout_id, 'cart_id', b.cart_id, 'stripe_session_id', 'cs_bench_' || ${have} + b.i,
            'created_at', now() - make_interval(mins => ${have} + b.i)))).*
          from base.cm__checkouts c, public.bench_ids b where c.org_id = ${w.shop.orgId} and c.id = ${template.checkout.id}`);
      await w.db.execute(sql`analyze base.cm__carts`);
      await w.db.execute(sql`analyze base.cm__checkouts`);
      have = size;
    }
    await get("/abandoned-checkouts?first=50");
    const times: number[] = [];
    let last: Awaited<ReturnType<typeof get>>["body"] = {};
    for (let i = 0; i < RUNS; i++) {
      const r = await get("/abandoned-checkouts?first=50");
      times.push(r.ms);
      last = r.body;
    }
    times.sort((a, b) => a - b);
    console.log(`| ${size} | ${times[Math.floor(RUNS / 2)]!.toFixed(0)} | ${times[0]!.toFixed(0)} | ${last.abandonedCheckouts?.length} | ${last.counts?.all} |`);
  }
} finally {
  await w.done();
}
