// db/0519 rewrites the orders and draft orders that hold an address in Stripe's nested shape (or a flat one without the whole set of keys) into Shopify's
// MailingAddress. Real Postgres. The rewrite must give exactly what the code that writes an address now gives for the same input, and a replay changes nothing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { ADDRESS_KEYS, mailingAddressFromInput, mailingAddressFromStripe } from "./address.ts";
import { LOSSY, NORMAL, NORMAL_FLAT, lostLeaves } from "./address-shapes.ts";
import type { Shape } from "./address-shapes.ts";
import type { StripeAddressDetails } from "./address.ts";
import { orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";

const MIGRATION = readFileSync(new URL("../../db/0519_order_address_shape.sql", import.meta.url), "utf8");
/** What the draft-order route of m1/v1 stored for each shape (made by scripts/address-base-drafts.ts from a checkout of m1/v1). */
const BASE_DRAFTS = JSON.parse(readFileSync(new URL("./address-base-drafts.json", import.meta.url), "utf8")) as { id: string; input: unknown; shipping: unknown; billing: unknown }[];

// What Stripe can send, one per way the readers used to disagree: a state code, a state name, a name with odd spacing, one word, none, a lower-case country.
const STRIPE: StripeAddressDetails[] = [
  { name: "Ada Lovelace", address: { line1: "1 Main St", line2: "Apt 2", city: "Toronto", state: "ON", postal_code: "M5V 1A1", country: "CA" } },
  { name: "Max Mustermann", address: { line1: "Hauptstr. 5", city: "Munich", state: "Bavaria", postal_code: "80331", country: "DE" } },
  { name: "  Ada \t Augusta   King Lovelace ", address: { line1: "2 High St", city: "London", country: "gb", postal_code: "EC1A 1BB" } },
  { name: "Cher", address: { line1: "3 Sunset Blvd", city: "Los Angeles", state: "CA", country: "US", postal_code: "90028" } },
  { address: { line1: "4 Quay", city: "Cork", country: "IE" } },
  { name: "No Street", address: { country: "FR" } },
  { name: "Only A Name" },
  { name: "Kosovo Buyer", address: { line1: "5 Rruga", city: "Pristina", country: "XK" } },
];

describe("migration 0519, the order address shape", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("addrmig"); });
  after(async () => { await w.done(); });

  test("its country names are Intl's English names, for every region Intl knows and no other", () => {
    const table = JSON.parse(/SELECT '(\{.*\})'::jsonb ->> code/.exec(MIGRATION)![1].replace(/''/g, "'")) as Record<string, string>;
    const names = new Intl.DisplayNames("en", { type: "region" });
    const known: Record<string, string> = {};
    for (const a of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") for (const b of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
      const name = names.of(a + b);
      if (name && name !== a + b && name !== "Unknown Region") known[a + b] = name;
    }
    assert.deepEqual(table, known);
  });

  test("a Stripe address becomes exactly what checkout stores for it, whatever Stripe sent", async () => {
    const client = await w.t.pool.connect();
    try {
      await client.query(MIGRATION); // leaves its pg_temp functions in this session
      for (const details of STRIPE) {
        const expected = mailingAddressFromStripe(details);
        const { rows } = await client.query("select pg_temp.cm_mailing_address($1::jsonb) as a", [JSON.stringify(details)]);
        assert.deepEqual(rows[0].a, expected, JSON.stringify(details));
        if (expected) assert.deepEqual(Object.keys(rows[0].a).sort(), [...ADDRESS_KEYS].sort());
      }
    } finally { client.release(); }
  });

  test("a flat address, in Shopify's input names or REST's snake_case ones, becomes exactly what a draft order stores for it", async () => {
    const flat = [
      { firstName: "Grace", lastName: "Hopper", address1: "9 Pier Rd", city: "Halifax", provinceCode: "ns", countryCode: "ca", zip: "B3H 1A1" },
      { first_name: "Grace", last_name: "Hopper", address1: "9 Pier Rd", city: "Halifax", province_code: "NS", country_code: "CA", zip: "B3H 1A1", phone: " +19025550100 " },
      { name: "  Linus   Torvalds ", address1: "1 Penguin Way", address2: "", countryCode: "FI" },
      { company: "Acme", address1: "5 Dock St", city: "Cork", countryCode: "IE", province: "Munster" },
      // A code with no name gives no name, and the code stands for the country; a code of another length is kept; what an address output carries and no write can set is not read.
      { address1: "1 Rd", countryCode: "ZZ" }, { address1: "1 Rd", countryCode: "qq" }, { address1: "1 Rd", countryCode: "CAN" },
      { address1: "1 Rd", countryCode: "ca", id: "gid://shopify/MailingAddress/1", legacyResourceId: "1", isDefault: true, latitude: 43.65, longitude: -79.38, country_name: "Canada", countryName: "Canada" },
    ];
    const client = await w.t.pool.connect();
    try {
      await client.query(MIGRATION);
      for (const input of [...flat, ...NORMAL_FLAT.map((s) => s.input), ...LOSSY.map((s) => s.input)]) {
        const { rows } = await client.query("select pg_temp.cm_mailing_address($1::jsonb) as a", [JSON.stringify(input)]);
        assert.deepEqual(rows[0].a, mailingAddressFromInput(input, "address"), JSON.stringify(input));
      }
    } finally { client.release(); }
  });

  test("a value that is not an address gives no address, and every other object gives one with all thirteen keys", async () => {
    const client = await w.t.pool.connect();
    try {
      await client.query(MIGRATION);
      for (const nothing of [{}, { address: {} }, { address1: "", city: "  ", phone: null }, { name: "   " }]) {
        const { rows } = await client.query("select pg_temp.cm_mailing_address($1::jsonb) as a", [JSON.stringify(nothing)]);
        assert.equal(rows[0].a, null, JSON.stringify(nothing));
      }
      for (const one of [{ zip: "1" }, { phone: 5 }, { country: "Canada" }, { provinceCode: "ON" }, { company: "Acme" }, { address2: "Rear" }]) {
        const { rows } = await client.query("select pg_temp.cm_mailing_address($1::jsonb) as a", [JSON.stringify(one)]);
        assert.deepEqual(Object.keys(rows[0].a).sort(), [...ADDRESS_KEYS].sort(), JSON.stringify(one));
      }
    } finally { client.release(); }
  });

  /** Puts each shape, as the old route stored it, on a draft order and (the first four and the Stripe ones) an order. */
  async function plant(rows: { id: string; shipping: unknown; billing: unknown }[]) {
    const planted: { id: string; table: "base.cm__draft_orders" | "base.cm__orders"; row: string }[] = [];
    for (const r of rows) {
      const draft = (await w.ok("POST", "/draft-orders", { email: "plant@example.com", lines: [{ variantId: w.shop.B.id, quantity: 1 }] }, 201)).draftOrder;
      await w.t.pool.query("update base.cm__draft_orders set shipping_address = $2, billing_address = $3 where id = $1", [draft.id, r.shipping === null ? null : JSON.stringify(r.shipping), r.billing === null ? null : JSON.stringify(r.billing)]);
      planted.push({ id: r.id, table: "base.cm__draft_orders", row: draft.id });
    }
    return planted;
  }
  const read = async (p: { table: string; row: string }) => (await w.t.pool.query(`select shipping_address as s, billing_address as b from ${p.table} where id = $1`, [p.row])).rows[0];

  test("the four shapes the first 0519 lost and fifteen ordinary ones, as the old draft route stored them, keep every value, and the rewrite has all thirteen keys", async () => {
    assert.equal(BASE_DRAFTS.length, LOSSY.length + NORMAL.length);
    assert.deepEqual(BASE_DRAFTS.map((r) => r.id), [...LOSSY, ...NORMAL].map((s: Shape) => s.id), "address-base-drafts.json is made from address-shapes.ts again");
    const planted = await plant(BASE_DRAFTS);
    // Orders too: a checkout order holds the Stripe shape, and an order can come from a draft that was completed under the old code.
    const orderRows: typeof planted = [];
    for (const r of BASE_DRAFTS.filter((r) => LOSSY.some((l) => l.id === r.id) || NORMAL.slice(-3).some((n) => n.id === r.id))) {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      await w.t.pool.query("update base.cm__orders set shipping_address = $2, billing_address = $3 where id = $1", [order.id, JSON.stringify(r.shipping), JSON.stringify(r.billing)]);
      orderRows.push({ id: r.id, table: "base.cm__orders", row: order.id });
    }
    await w.t.pool.query(MIGRATION);
    for (const p of [...planted, ...orderRows]) {
      const old = BASE_DRAFTS.find((r) => r.id === p.id)!;
      const now = await read(p);
      for (const [column, before, after] of [["shipping", old.shipping, now.s], ["billing", old.billing, now.b]] as const) {
        assert.ok(after, `${p.table} ${p.id}: ${column} address is kept`);
        assert.deepEqual(Object.keys(after).sort(), [...ADDRESS_KEYS].sort(), `${p.id}: ${column} has all thirteen keys`);
        assert.deepEqual(lostLeaves(before, after), [], `${p.id}: ${column} lost a value`);
      }
    }
    // What the four lossy shapes became, exactly.
    const stored = async (id: string) => (await read(planted.find((p) => p.id === id)!)).s;
    const nulls = Object.fromEntries(ADDRESS_KEYS.map((k) => [k, null]));
    assert.deepEqual(await stored(LOSSY[0].id), { ...nulls, zip: "M5V 1A1", provinceCode: "ON", phone: "+14165550100" });
    assert.deepEqual(await stored(LOSSY[1].id), { ...nulls, country: "Canada", province: "Ontario", zip: "M5V 1A1" });
    assert.deepEqual(await stored(LOSSY[2].id), { ...nulls, address1: "1 Main St", city: "Toronto", countryCode: "CA", country: "Canada", zip: "12345", phone: "4165550100" });
    assert.deepEqual(await stored(LOSSY[3].id), { ...nulls, address1: "1 Main St", address2: "Apt 2, Floor 3", city: "Toronto", zip: "M5V 1A1", province: "Ontario", countryCode: "CA", country: "Canada" });
    // And it did not wait for the data to look like an address: a replay finds nothing left to change.
    const snapshot = async () => (await w.t.pool.query("select 'd' as t, id, shipping_address, billing_address from base.cm__draft_orders union all select 'o', id, shipping_address, billing_address from base.cm__orders order by 1, 2")).rows;
    const done = await snapshot();
    await w.t.pool.query(MIGRATION);
    assert.deepEqual(await snapshot(), done, "replaying the file changes nothing");
  });

  test("a value the rewrite cannot keep stops the whole file, names the row and not the value, and rolls back every change", async () => {
    const good = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const stripe = { name: "Ada Lovelace", address: { line1: "1 Main St", city: "Toronto", state: "ON", postal_code: "M5V 1A1", country: "CA" } };
    await w.t.pool.query("update base.cm__orders set shipping_address = $2 where id = $1", [good.id, JSON.stringify(stripe)]);
    const [badDraft] = await plant([{ id: "nested", shipping: { address1: "2 High St", countryCode: "GB", delivery: { notes: ["gate code 4711", { floor: "third" }] } }, billing: null }]);
    const rows = async () => (await w.t.pool.query("select 'o' as t, id::text, shipping_address, billing_address from base.cm__orders union all select 'd', id::text, shipping_address, billing_address from base.cm__draft_orders order by 1, 2")).rows;
    const before = await rows();

    const client = await w.t.pool.connect();
    try {
      await assert.rejects(client.query(MIGRATION), (error: Error) => {
        assert.match(error.message, /0519/);
        assert.match(error.message, new RegExp(badDraft.row), "names the row");
        assert.match(error.message, /cm__draft_orders/, "names the table");
        assert.doesNotMatch(error.message, /4711|third|gate code|Main St|High St/, "never prints a value from an address");
        return true;
      });
      await client.query("rollback"); // what psql's end of session does: the file's BEGIN is still open
    } finally { client.release(); }
    assert.deepEqual(await rows(), before, "no row changed, the good one included");
    assert.deepEqual((await read({ table: "base.cm__orders", row: good.id })).s, stripe);
    // The planted row can never be migrated: take it away, so the tests after this one can run the file.
    await w.t.pool.query("delete from base.cm__draft_orders where id = $1", [badDraft.row]);
  });

  test("tabs, newlines and runs of space around or inside a value are not a value lost", async () => {
    const shipping = { name: "\tAda \n Lovelace ", address1: "1 Main St\n", address2: "\r\nApt   2\t", city: " Toronto", countryCode: "CA", zip: "M5V\t1A1" };
    const [planted] = await plant([{ id: "whitespace", shipping, billing: null }]);
    await w.t.pool.query(MIGRATION);
    const now = (await read(planted)).s;
    assert.deepEqual(lostLeaves(shipping, now), []);
    assert.equal(now.address1, "1 Main St");
    assert.equal(now.zip, "M5V\t1A1", "a tab inside a value is the merchant's, and stays");
  });

  test("the write checks too: a row that turns unkeepable after the up-front check is stopped by the UPDATE that reads it", async () => {
    const [planted] = await plant([{ id: "late", shipping: { address1: "2 High St", countryCode: "GB", deliveryNotes: "side door" }, billing: null }]);
    const withoutUpFrontCheck = MIGRATION.replace(/DO \$check\$[\s\S]*?\$check\$;/, "");
    assert.notEqual(withoutUpFrontCheck, MIGRATION);
    const client = await w.t.pool.connect();
    try {
      await assert.rejects(client.query(withoutUpFrontCheck), (e: Error) => /0519 stopped/.test(e.message) && e.message.includes(planted.row) && !/side door|High St/.test(e.message));
      await client.query("rollback");
    } finally { client.release(); }
    assert.equal((await read(planted)).s.deliveryNotes, "side door", "the row is as it was");
    await w.t.pool.query("delete from base.cm__draft_orders where id = $1", [planted.row]);
  });

  test("the check also stops the file for a value in a name no address has, a flag, and a second value for one field, each alone", async () => {
    const unkeepable: [string, unknown][] = [
      ["a name no address has", { address1: "2 High St", countryCode: "GB", deliveryNotes: "side door" }],
      ["a flag", { address1: "2 High St", countryCode: "GB", residential: true }],
      ["a second value for one field", { address1: "2 High St", provinceCode: "ON", state: "NY", countryCode: "CA" }],
      ["a Stripe address with a value outside its six fields", { name: "A B", address: { line1: "1 Main St", country: "CA", extra: "x" } }],
    ];
    for (const [why, shipping] of unkeepable) {
      const [planted] = await plant([{ id: why, shipping, billing: null }]);
      const client = await w.t.pool.connect();
      try {
        await assert.rejects(client.query(MIGRATION), /0519 stopped/, why);
        await client.query("rollback");
      } finally { client.release(); }
      assert.deepEqual((await read(planted)).s, shipping, `${why}: the row is as it was`);
      await w.t.pool.query("delete from base.cm__draft_orders where id = $1", [planted.row]);
    }
  });

  test("orders and draft orders in the old shapes are rewritten, nothing else changes, and a replay changes nothing", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const mine = (await w.t.pool.query("select shipping_address as s, billing_address as b from base.cm__orders where id = $1", [order.id])).rows[0];
    const draft = (await w.ok("POST", "/draft-orders", { email: "mig@example.com", lines: [{ variantId: w.shop.B.id, quantity: 1 }], shippingAddress: { firstName: "Grace", lastName: "Hopper", address1: "9 Pier Rd", city: "Halifax", provinceCode: "NS", countryCode: "CA", zip: "B3H 1A1" } }, 201)).draftOrder;
    const draftStored = (await w.t.pool.query("select shipping_address as s, billing_address as b from base.cm__draft_orders where id = $1", [draft.id])).rows[0];

    // The database as the code before this file left it: Stripe's nested shape on the order, a flat one with no name on the draft.
    const stripeShipping = { name: "Ada Lovelace", address: { line1: "1 Main St", city: "Toronto", state: "ON", postal_code: "M5V 1A1", country: "CA" } };
    const stripeBilling = { name: "Ada Lovelace", address: { line1: "1 Main St", city: "Toronto", postal_code: "M5V 1A1", country: "CA" } };
    await w.t.pool.query("update base.cm__orders set shipping_address = $2, billing_address = $3 where id = $1", [order.id, stripeShipping, stripeBilling]);
    await w.t.pool.query("update base.cm__draft_orders set shipping_address = $2, billing_address = $3 where id = $1", [draft.id, { firstName: "Grace", lastName: "Hopper", address1: "9 Pier Rd", city: "Halifax", provinceCode: "NS", countryCode: "CA", zip: "B3H 1A1" },
      { first_name: "Alan", last_name: "Turing", address1: "7 Bletchley Pk", city: "Milton Keynes", country_code: "GB", zip: "MK3 6EB" }]);
    // An order that has no address, and one whose object holds nothing to show.
    const bare = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.t.pool.query("update base.cm__orders set shipping_address = null, billing_address = $2 where id = $1", [bare.id, { address: {} }]);
    const snapshot = async () => (await w.t.pool.query("select id, shipping_address, billing_address, updated_at, version from base.cm__orders order by id")).rows;
    const before = await snapshot();

    await w.t.pool.query(MIGRATION);
    const after = await snapshot();
    const rowOf = (rows: typeof after, id: string) => rows.find((r) => r.id === id)!;
    assert.deepEqual(rowOf(after, order.id).shipping_address, mine.s, "a checkout order is what checkout stores for the same session");
    assert.deepEqual(rowOf(after, order.id).billing_address, mine.b);
    assert.equal(rowOf(after, bare.id).shipping_address, null);
    assert.equal(rowOf(after, bare.id).billing_address, null, "an object with nothing in it is no address");
    assert.equal(rowOf(after, order.id).version, rowOf(before, order.id).version, "no order changed, so its version stands");
    assert.deepEqual(rowOf(after, order.id).updated_at, rowOf(before, order.id).updated_at);
    const draftAfter = (await w.t.pool.query("select shipping_address as s, billing_address as b from base.cm__draft_orders where id = $1", [draft.id])).rows[0];
    assert.deepEqual(draftAfter.s, draftStored.s, "a flat draft address gets the rest of the keys");
    assert.equal(draftAfter.b.name, "Alan Turing", "the draft's billing address is rewritten from its own value, not the shipping one");
    assert.deepEqual(draftAfter.b, mailingAddressFromInput({ first_name: "Alan", last_name: "Turing", address1: "7 Bletchley Pk", city: "Milton Keynes", country_code: "GB", zip: "MK3 6EB" }, "billingAddress"));

    // A replay, and an edit made after the migration, stay as they are.
    await w.t.pool.query("update base.cm__orders set shipping_address = shipping_address || '{\"address2\": \"Suite 9\"}'::jsonb where id = $1", [order.id]);
    const edited = await snapshot();
    await w.t.pool.query(MIGRATION);
    assert.deepEqual(await snapshot(), edited, "replaying the file changes nothing");
    assert.equal(rowOf(edited, order.id).shipping_address.address2, "Suite 9");
  });
});
