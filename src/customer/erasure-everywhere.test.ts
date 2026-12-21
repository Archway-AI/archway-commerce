// Erasing a customer leaves no copy of their personal data in any table. Canary values go in through every route that
// takes them, the customer is erased, and every text and jsonb column of every table is searched for the canaries. Real app, real Postgres.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

type Json = any;

// One family of canaries for the customer who is erased (A) and one for the customer merged into them (B). A canary is a token no seed or fixture uses.
const A = {
  email: "zqalpha.canary@example.test", first: "Zorblaxalpha", last: "Quillfeatheralpha", phone: "+14155550177", phoneDigits: "4155550177",
  note: "cnote-alpha-7731", street: "77 Quillalpha Wharf", street2: "88 Quillalpha Moved Rd", city: "Quillalphaton", zip: "QA7 7QA",
  comment: "ccomment-alpha-5521", ordernote: "onote-alpha-3319", ordercomment: "ocomment-alpha-4417", hold: "hnote-alpha-9915", fevent: "fmsg-alpha-2208",
  fstreet: "99 Quillalpha Depot", credit: "crreason-alpha-6603", tag: "tag-alpha-1102",
};
const B = {
  email: "zqbravo.canary@example.test", first: "Bravissimobravo", last: "Quillbirdbravo", phone: "+14155550178", phoneDigits: "4155550178",
  note: "cnote-bravo-8842", street: "99 Quillbravo Lane", city: "Quillbravoville", zip: "QB8 8QB", comment: "ccomment-bravo-1357", ordernote: "onote-bravo-2468",
};
// The checkout fixture ships every order to this address; whoever is erased takes it with them.
const FIXTURE = ["Lovelace", "1 Main St", "M5V 1A1"];
const TOKENS = [
  ...[A, B].flatMap((p) => Object.values(p)),
  ...FIXTURE,
];

describe("erasure leaves no copy of the person", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("mq7b6erase"); });
  after(async () => { await w.done(); });

  /** Every text, varchar, jsonb and text[] column of every table, searched for each token (case-insensitive). Returns `table.column: token` for each hit. */
  async function survivors(tokens: string[]): Promise<string[]> {
    const { rows: cols } = await w.t.pool.query(`
      select c.table_schema, c.table_name, c.column_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
      where t.table_type = 'BASE TABLE' and c.table_schema not in ('pg_catalog', 'information_schema')
        and (c.data_type in ('text', 'character varying', 'character', 'jsonb', 'json', 'USER-DEFINED') or (c.data_type = 'ARRAY' and c.udt_name in ('_text', '_varchar', '_jsonb')))
      order by 1, 2, 3`);
    const hits: string[] = [];
    for (const { table_schema: s, table_name: t, column_name: col } of cols) {
      const found = await w.t.pool.query(`select distinct tok from unnest($1::text[]) tok where exists (select 1 from "${s}"."${t}" where "${col}"::text ilike '%' || replace(replace(tok, '\\', '\\\\'), '%', '\\%') || '%')`, [tokens]);
      for (const r of found.rows) {
        // Name the topic of an event row, so a failure says which event still holds the value.
        const topics = col === "payload" && t === "cm__outbox" ? (await w.t.pool.query(`select distinct topic from "${s}"."${t}" where "${col}"::text ilike '%' || $1 || '%'`, [r.tok])).rows.map((x) => x.topic).join(",") : "";
        hits.push(`${s}.${t}.${col}: ${r.tok}${topics ? ` [${topics}]` : ""}`);
      }
    }
    return hits;
  }

  /** Everything a person can be written into through the admin routes and the checkout, for one customer. Returns their customer id and order. */
  async function plantA() {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }, { variant: w.shop.A, quantity: 1 }], { email: A.email });
    const id = String(order.customerId);
    const got = (await w.admin("GET", `/customers/${id}`)).json;
    await w.ok("PATCH", `/customers/${id}`, { expectedVersion: got.version, email: A.email, firstName: A.first, lastName: A.last, phone: A.phone, note: A.note, tags: [A.tag] });
    const addr = (street: string) => ({ firstName: A.first, lastName: A.last, address1: street, city: A.city, provinceCode: "ON", zip: A.zip, countryCode: "CA", phone: A.phone });
    const made = await w.ok("POST", `/customers/${id}/addresses`, { address: addr(A.street) }, 201);
    const addressId = String(made.address?.id ?? made.customerAddress?.id ?? made.id);
    await w.ok("PATCH", `/customers/${id}/addresses/${addressId}`, { address: addr(A.street2) });
    await w.ok("PUT", `/customers/${id}/default-address`, { addressId });
    await w.ok("POST", `/customers/${id}/comments`, { message: A.comment }, 201);
    await w.ok("POST", `/customers/${id}/store-credit/credit`, { creditAmount: { amount: "5.00" }, reason: A.credit });
    await w.ok("POST", `/customers/${id}/marketing-consent`, { channel: "email", state: "subscribed", source: "admin" });
    await w.ok("PATCH", `/orders/${order.number}`, { note: A.ordernote });
    await w.ok("POST", `/orders/${order.number}/comments`, { message: A.ordercomment }, 201);
    const [fo] = (await w.admin("GET", `/orders/${order.number}/fulfillment-orders`)).json.fulfillmentOrders;
    await w.ok("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "OTHER", reasonNotes: A.hold, handle: "canary" });
    await w.ok("POST", `/fulfillment-orders/${fo.id}/release-hold`, { handle: "canary" });
    const shipped = await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const fulfillmentId = String(shipped.fulfillment?.id ?? shipped.id);
    await w.ok("POST", `/fulfillments/${fulfillmentId}/events`, { status: "IN_TRANSIT", message: A.fevent, address1: A.fstreet, city: A.city, zip: A.zip }, 201);
    return { id, order, fulfillmentId };
  }

  async function plantB() {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: B.email });
    const id = String(order.customerId);
    const got = (await w.admin("GET", `/customers/${id}`)).json;
    await w.ok("PATCH", `/customers/${id}`, { expectedVersion: got.version, email: B.email, firstName: B.first, lastName: B.last, phone: B.phone, note: B.note });
    await w.ok("POST", `/customers/${id}/addresses`, { address: { firstName: B.first, lastName: B.last, address1: B.street, city: B.city, provinceCode: "ON", zip: B.zip, countryCode: "CA" } }, 201);
    await w.ok("POST", `/customers/${id}/comments`, { message: B.comment }, 201);
    await w.ok("PATCH", `/orders/${order.number}`, { note: B.ordernote });
    return { id, order };
  }

  test("the canary scan finds the plants before erasure (so an empty scan after means something)", async () => {
    const a = await plantA();
    const before = await survivors(TOKENS);
    for (const token of [A.email, A.first, A.street, A.comment, A.fevent, A.hold, A.ordernote, A.credit]) assert.ok(before.some((h) => h.includes(`: ${token}`)), `${token} is planted and found`);
    void a;
  });

  test("after A is erased, no table holds anything of A, nor of B who was merged into A, nor the checkout fixture's address", async () => {
    const b = await plantB();
    const a = await (async () => (await w.t.pool.query("select id from base.cm__customers where org_id = $1 and email = $2", [w.shop.orgId, A.email])).rows[0]!)();
    const merged = await w.admin("POST", "/customers/merge", { customerOneId: a.id, customerTwoId: b.id, overrideFields: { customerIdOfEmailToKeep: a.id, customerIdOfFirstNameToKeep: a.id, customerIdOfLastNameToKeep: a.id, customerIdOfPhoneNumberToKeep: a.id, note: A.note } });
    assert.equal(merged.status, 200, JSON.stringify(merged.json));
    const planted = await survivors(TOKENS);
    for (const token of [B.email, B.first, B.street, B.comment, B.ordernote]) assert.ok(planted.some((h) => h.includes(`: ${token}`)), `${token} is planted and found before erasure`);

    const done = await w.admin("POST", `/customers/${a.id}/privacy/redact`, { by: "mike", force: true });
    assert.equal(done.status, 200, JSON.stringify(done.json));

    const left = await survivors(TOKENS);
    assert.deepEqual(left, [], `personal data survives erasure in:\n${left.join("\n")}`);
  });

  test("what the books need stays: the orders, their totals and ids, and the ledger", async () => {
    const orders = (await w.t.pool.query("select number, total_minor, currency, placed_at from base.cm__orders where org_id = $1 order by number", [w.shop.orgId])).rows;
    assert.ok(orders.length >= 2 && orders.every((o) => o.total_minor > 0n && o.placed_at), "orders keep their amounts and times");
    assert.ok((await w.t.pool.query("select 1 from base.cm__store_credit_entries where org_id = $1", [w.shop.orgId])).rowCount! >= 1, "the store credit ledger keeps its rows");
    assert.ok((await w.t.pool.query("select 1 from base.cm__gov_requests where org_id = $1 and action = 'cm.customer.comment_add'", [w.shop.orgId])).rowCount! >= 1, "the governed requests stay, with their digests");
    assert.equal((await w.t.pool.query("select 1 from base.cm__gov_requests where org_id = $1 and params_sha256 is null", [w.shop.orgId])).rowCount, 0);
    // The erased customer's store credit stays in the ledger (no personal data in a row), and nobody can add to or spend it: the customer is gone.
    const erased = (await w.t.pool.query("select customer_id from base.cm__store_credit_entries where org_id = $1 limit 1", [w.shop.orgId])).rows[0]!.customer_id;
    assert.equal((await w.admin("POST", `/customers/${erased}/store-credit/credit`, { creditAmount: { amount: "1.00" } })).status, 404);
    assert.equal((await w.admin("POST", `/customers/${erased}/store-credit/debit`, { debitAmount: { amount: "1.00" } })).status, 404);
  });
});
