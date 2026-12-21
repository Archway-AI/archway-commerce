// A governed request is the erased person's by the record it acts on. db/0623 records as a request's owner the one customer it names by
// id before the order it acts on, so another customer's id typed into its words (a gift recipient's, in address2 or a note) makes that customer the
// owner. A request that acts on their order, or on a record of
// one (here a fulfilment order), is wiped whole whatever owner was recorded; the other customer's own request, on their own order, is untouched.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { erase, mk } from "./erasure-test-support.ts";

const T = { street: "164 Zqtprivate St", note: "Zqtnote leave it at 9 Zqtside Ave", hold: "Zqthold ring 9 Zqtside Ave", own: "Zqtown keep this" };

/** Each text and jsonb column of every table that holds one of the tokens, as `table.column: token`. */
async function tokensLeft(w: OrderWorld, tokens: string[]): Promise<string[]> {
  const { rows: cols } = await w.t.pool.query(`
    select c.table_schema, c.table_name, c.column_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
    where t.table_type = 'BASE TABLE' and c.table_schema not in ('pg_catalog', 'information_schema')
      and (c.data_type in ('text', 'character varying', 'character', 'jsonb', 'json') or (c.data_type = 'ARRAY' and c.udt_name in ('_text', '_varchar', '_jsonb')))
    order by 1, 2, 3`);
  const hits: string[] = [];
  for (const { table_schema: s, table_name: t, column_name: col } of cols) {
    const found = await w.t.pool.query(`select distinct tok from unnest($1::text[]) tok where exists (select 1 from "${s}"."${t}" where "${col}"::text ilike '%' || tok || '%')`, [tokens]);
    for (const r of found.rows) hits.push(`${s}.${t}.${col}: ${r.tok}`);
  }
  return hits;
}

describe("erasure finds a request by the order it acts on", () => {
  test("an edit of the person's order that names another customer is wiped whole; that customer's own request stays", async () => {
    const w = await orderWorld("erasetarget");
    try {
      const orgId = w.shop.orgId;
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "zqt-buyer@zqt-erase.test" });
      assert.ok(order.customerId, "the setup: the order is the buyer's");
      const recipient = await mk(w, "zqt-recipient@zqt-erase.test", "Zqtrecipient");
      const address = { firstName: "Ada", lastName: "Buyer", address1: T.street, address2: recipient, city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 1A1" };
      await w.ok("PATCH", `/orders/${order.number}`, { shippingAddress: address });
      await w.ok("PATCH", `/orders/${order.number}`, { note: `${T.note} for ${recipient}` });
      const [fo] = (await w.t.pool.query("select id from base.cm__fulfillment_orders where org_id = $1 and order_id = $2", [orgId, order.id])).rows;
      await w.ok("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "OTHER", reasonNotes: T.hold, externalId: recipient });
      // A customer's id as a whole value makes them the owner (an id inside a sentence does not: the note's request stays the buyer's).
      const owners = (await w.t.pool.query(`select action, subject_owner_id::text o from base.cm__gov_requests where org_id = $1
        and action in ('cm.order.update', 'cm.fulfillment_order.hold') order by created_at`, [orgId])).rows;
      assert.deepEqual(owners.map((r) => [r.action, r.o]), [["cm.order.update", recipient], ["cm.order.update", order.customerId], ["cm.fulfillment_order.hold", recipient]],
        "the setup: db/0623 records the recipient as the address edit's and the hold's owner");

      // The recipient's own order, and an edit of it that names nothing of the buyer's.
      const theirs = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "zqt-recipient@zqt-erase.test" });
      assert.equal(theirs.customerId, recipient, "the setup: the second order is the recipient's");
      await w.ok("PATCH", `/orders/${theirs.number}`, { note: T.own });
      const own = async () => (await w.t.pool.query(`select params, outcome, execution_result, subject_owner_id::text o from base.cm__gov_requests
        where org_id = $1 and action = 'cm.order.update' and params ->> 'idOrNumber' = $2`, [orgId, theirs.id])).rows;
      const ownBefore = await own();
      assert.equal(ownBefore.length, 1);

      await erase(w, order.customerId!);

      assert.deepEqual(await tokensLeft(w, [T.street, "Zqtnote", "Zqthold", "Zqtside"]), [], "nothing the buyer's requests carried is left anywhere");
      const wiped = (await w.t.pool.query(`select params from base.cm__gov_requests where org_id = $1 and action in ('cm.order.update', 'cm.fulfillment_order.hold')
        and params ->> 'idOrNumber' is distinct from $2 order by created_at`, [orgId, theirs.id])).rows.map((r) => r.params);
      assert.deepEqual(wiped, [{ redacted: true }, { redacted: true }, { redacted: true }], "the buyer's three requests are wiped whole");
      const held = (await w.t.pool.query("select reason_notes from base.cm__fulfillment_holds where org_id = $1 and fulfillment_order_id = $2", [orgId, fo.id])).rows;
      assert.deepEqual(held.map((h) => h.reason_notes), [null], "the setup ran: the hold itself lost its words");
      assert.deepEqual(await own(), ownBefore, "the recipient's own request keeps its parameters, outcome and owner");
      assert.deepEqual(await tokensLeft(w, [T.own]).then((hits) => hits.some((h) => h.startsWith("base.cm__gov_requests.params"))), true);
    } finally { await w.done(); }
  });
});
