import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { newCart, seedShop, testDatabase } from "../checkout/test-support.ts";

const migration = readFileSync(new URL("../../db/0812_drop_redundant_orgs_fks.sql", import.meta.url), "utf8");
const drops = Array.from(migration.matchAll(/^ALTER TABLE base\.(cm__\w+) DROP CONSTRAINT IF EXISTS (\w+);/gm));

// Count strict paths through shops(org_id) as well as composite parent keys.
// Keep this exhaustive so a new gap or a repaired path requires revisiting it.
const outsideProof = [
  // Function registrations (db/0933, 0934, 0936, 0937) cascade-delete from cm__functions / cm__app_installations (which hold strict paths to orgs).
  "cm__cart_transforms", "cm__cart_validations",
  "cm__catalog_version_shards", "cm__catalog_versions", "cm__content_previews", "cm__customer_emails",
  "cm__delivery_customizations", "cm__module_action_results",
  "cm__module_deliveries", "cm__notification_ops_notices", "cm__notification_template_versions",
  "cm__notification_templates", "cm__payment_customizations",
  // The platform's app catalogue (db/0846) has no org_id: it is no tenant table and has no path to orgs to prove.
  "cm__platform_apps",
  "cm__reconcile_schedule", "cm__shop_counters", "cm__shop_cron_schedule",
  "cm__webhook_deliveries",
];

test("every table anchored at 0811 retains a strict, cycle-free path to orgs", async (t) => {
  const db = await testDatabase("org_paths");
  t.after(db.drop);
  const { rows: tables } = await db.pool.query<{ name: string }>(`
    select relname as name from pg_class
    where relnamespace = 'base'::regnamespace and relkind in ('r', 'p') and left(relname, 4) = 'cm__'`);
  const { rows } = await db.pool.query<{ child: string; parent: string; strict: boolean }>(`
    select child.relname as child, parent.relname as parent,
      k.convalidated and k.conenforced and k.confdeltype in ('a', 'r')
      and not exists (
        select from pg_attribute a where a.attrelid = k.conrelid
          and a.attnum = any(k.conkey) and not a.attnotnull
      ) as strict
    from pg_constraint k
    join pg_class child on child.oid = k.conrelid
    join pg_class parent on parent.oid = k.confrelid
    join pg_attribute src on src.attrelid = child.oid and src.attname = 'org_id'
    join pg_attribute dst on dst.attrelid = parent.oid
      and dst.attnum = k.confkey[array_position(k.conkey, src.attnum)]
    where k.contype = 'f' and child.relnamespace = 'base'::regnamespace
      and parent.relnamespace = child.relnamespace and left(child.relname, 4) = 'cm__'
      and ((parent.relname = 'orgs' and cardinality(k.conkey) = 1 and dst.attname = 'id')
        or ((parent.relname = 'cm__shops' or cardinality(k.conkey) > 1) and dst.attname = 'org_id'))`);

  // First discovery assigns a witness parent exactly one level nearer orgs.
  const reached = new Set(["orgs"]);
  const queue = ["orgs"];
  for (const current of queue) {
    for (const { child, parent, strict } of rows) {
      if (!strict || parent !== current || reached.has(child)) continue;
      reached.add(child);
      queue.push(child);
    }
  }
  assert.deepEqual(tables.map(({ name }) => name).filter(name => !reached.has(name)).sort(), outsideProof);
  const direct = new Set(rows.filter(r => r.parent === "orgs").map(r => r.child));
  assert.equal(drops.length, 60);
  for (const [, table] of drops) {
    assert.ok(reached.has(table) && !direct.has(table), table);
  }
  for (const name of ["cm__cart_lines", "cm__checkouts", "cm__order_lines", "cm__payment_transactions",
    "cm__fulfillment_orders", "cm__order_money_entries", "cm__webhook_deliveries"]) {
    assert.ok(!direct.has(name), name);
  }
});

test("foreign keys reject foreign org IDs and block deletion of a referenced cart and org", async (t) => {
  const db = await testDatabase("org_orphans");
  t.after(db.drop);
  const shop = await seedShop(db.db);
  const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
  const missing = randomUUID();
  await assert.rejects(db.pool.query(`
    insert into base.cm__cart_lines (org_id, id, cart_id, variant_id, quantity, position)
    values ($1, gen_random_uuid(), $2, $3, 1, 1)`, [missing, cart.id, shop.A.id]), { code: "23503" });
  const insertCheckout = (orgId: string) => db.pool.query(`
    insert into base.cm__checkouts (org_id, id, cart_id, cart_version, currency, subtotal_minor, lines, expires_at)
    values ($1, gen_random_uuid(), $2, 1, 'CAD', 2000, '[]', now() + interval '1 hour')`,
    [orgId, cart.id]);
  await assert.rejects(insertCheckout(missing), { code: "23503", constraint: "cm__checkouts_org_id_cart_id_fkey" });
  await insertCheckout(shop.orgId);
  await assert.rejects(db.pool.query("delete from base.cm__carts where org_id = $1 and id = $2", [shop.orgId, cart.id]),
    { code: "23503", constraint: "cm__checkouts_org_id_cart_id_fkey" });
  await assert.rejects(db.pool.query("delete from base.orgs where id = $1", [shop.orgId]), { code: "23503" });
});

test("a paid, fulfilled and partially refunded cart needs fewer base.orgs index probes", async (t) => {
  const db = await testDatabase("org_probes");
  t.after(db.drop);
  const { orgId, A, B, locationId } = await seedShop(db.db, { flatShippingMinor: 0n });
  const [cart, checkout, order, work, subscription, event] = Array.from({ length: 6 }, () => randomUUID());
  const restore = drops.map(([, table, name]) =>
    `ALTER TABLE base.${table} ADD CONSTRAINT ${name} FOREIGN KEY (org_id) REFERENCES base.orgs(id);`
  ).join("\n");
  const client = await db.pool.connect();
  const probes = async () => {
    const result = await client.query<{ scans: number }>(
      "select idx_scan::int as scans from pg_stat_xact_user_tables where relid = 'base.orgs'::regclass");
    return result.rows[0].scans;
  };

  async function measure(baseline: boolean) {
    await client.query("begin");
    try {
      if (baseline) await client.query(restore);
      // Keep the FK probe plan independent of how few orgs the fixture contains.
      await client.query("set local enable_seqscan = off");
      const start = await probes();
      await client.query(`insert into base.cm__carts (org_id,id,token,key_sha256,currency)
        values ($1,$2,'cart',repeat('a',64),'CAD')`, [orgId, cart]);
      assert.equal(await probes() - start, 1, "the retained cart FK must register one index scan");
      await client.query(`insert into base.cm__cart_lines (org_id,id,cart_id,variant_id,quantity,position)
        values ($1,gen_random_uuid(),$2,$3,1,1), ($1,gen_random_uuid(),$2,$4,1,2)`, [orgId, cart, A.id, B.id]);
      await client.query(`insert into base.cm__checkouts (org_id,id,cart_id,cart_version,currency,subtotal_minor,lines,expires_at,status)
        select $1::uuid,$2::uuid,$3::uuid,1,'CAD',3000,jsonb_agg(l),now()+interval '1 hour','completed'
        from base.cm__cart_lines l where l.org_id=$1 and l.cart_id=$3`, [orgId, checkout, cart]);
      await client.query(`insert into base.cm__orders (org_id,id,checkout_id,legacy_id,number,currency,subtotal_minor,total_minor,
        stripe_amount_total_minor,captured_minor,financial_status,stripe_checkout_session_id,placed_at)
        values ($1,$2,$3,1,1,'CAD',3000,3000,3000,3000,'paid','cs_paid',now())`, [orgId, order, checkout]);
      await client.query(`insert into base.cm__order_lines (org_id,id,order_id,product_title,variant_title,quantity,unit_price_minor)
        values ($1,gen_random_uuid(),$2,'Tee','Small',1,2000), ($1,gen_random_uuid(),$2,'Tee','Large',1,1000)`, [orgId, order]);
      await client.query(`insert into base.cm__payment_transactions
        (org_id,id,order_id,kind,status,amount_minor,currency,stripe_object_id,provider_event_id)
        values ($1,gen_random_uuid(),$2,'sale','succeeded',3000,'CAD','pi_paid','evt_paid')`, [orgId, order]);
      await client.query(`insert into base.cm__order_money_entries
        (org_id,order_id,seq,id,group_seq,group_kind,group_key,command_hash,kind,target,amount_minor,currency,replay_key,tender)
        values ($1,$2,1,gen_random_uuid(),1,'payment','paid',sha256('paid'),'payment','order',3000,'CAD','pay:paid','stripe')`,
        [orgId, order]);
      await client.query(`insert into base.cm__fulfillment_orders (org_id,id,legacy_id,order_id,location_id)
        values ($1,$2,1,$3,$4)`, [orgId, work, order, locationId]);
      await client.query(`insert into base.cm__fulfillments (org_id,id,order_id,location_id,fulfillment_order_id,status)
        values ($1,gen_random_uuid(),$2,$3,$4,'success')`, [orgId, order, locationId, work]);
      await client.query(`insert into base.cm__refunds (org_id,id,order_id,amount_minor,status)
        values ($1,gen_random_uuid(),$2,1000,'succeeded')`, [orgId, order]);
      await client.query(`insert into base.cm__webhook_subscriptions (org_id,id,legacy_id,topic,callback_url)
        values ($1,$2,1,'refunds/create','https://example.test/refunds')`, [orgId, subscription]);
      await client.query(`insert into base.cm__outbox (org_id,id,topic,payload)
        values ($1,$2,'refunds/create',jsonb_build_object('order_id',$3::uuid))`, [orgId, event, order]);
      await client.query(`insert into base.cm__webhook_deliveries (org_id,subscription_id,outbox_id)
        values ($1,$2,$3)`, [orgId, subscription, event]);
      return await probes() - start;
    } finally {
      await client.query("rollback");
    }
  }

  try {
    const before = await measure(true);
    const after = await measure(false);
    console.log(`orgs-fk-scale base.orgs idx_scan before=${before} after=${after} saved=${before - after}`);
    // Two cart lines, checkout, two order lines, payment, fulfillment order, fulfillment and refund.
    assert.equal(before - after, 9);
    assert.ok(after < before / 2);
  } finally {
    client.release();
  }
});
