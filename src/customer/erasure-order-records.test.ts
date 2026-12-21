// What staff wrote on an erased person's orders, beside the order's own note: why a hold was ended, an edit's note, and the words of a staged edit
// (a custom item's title, a discount's description). The edit's history (`changes`), titles on order lines and tags are kept: see the report in privacy.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { erase } from "./erasure-test-support.ts";

async function editOrder(w: OrderWorld, orderNumber: number, words: string, commit: boolean) {
  const begun = await w.ok("POST", `/orders/${orderNumber}/edit-sessions`, { by: "mike" }, 201);
  const id = String(begun.calculatedOrder.id).split("/").pop()!;
  await w.ok("POST", `/edit-sessions/${id}/custom-items`, { title: `title-${words}`, price: { amount: "5.00", currencyCode: "CAD" }, quantity: 1 }, 201);
  const view = (await w.admin("GET", `/edit-sessions/${id}`)).json.calculatedOrder;
  const custom = view.lines.find((l: { title: string }) => l.title === `title-${words}`);
  await w.ok("POST", `/edit-sessions/${id}/line-items/${custom.id}/discounts`, { discount: { description: `discount-${words}`, percentValue: 10 } }, 201);
  if (commit) await w.ok("POST", `/edit-sessions/${id}/commit`, { staffNote: `staff-${words}`, by: "mike" }, 201);
}

const rows = async (w: OrderWorld, text: string, orderId: string) => (await w.t.pool.query(text, [w.shop.orgId, orderId])).rows;
const sessionOf = async (w: OrderWorld, orderId: string) => (await rows(w, "select status, lines, discounts from base.cm__order_edit_sessions where org_id = $1 and order_id = $2", orderId))[0];
const editOf = async (w: OrderWorld, orderId: string) => (await rows(w, "select note, changes, price_difference_minor, tax_difference_minor from base.cm__order_edits where org_id = $1 and order_id = $2", orderId))[0];
const holdNoteOf = async (w: OrderWorld, orderId: string) => (await rows(w, "select hold_resolution_note as n from base.cm__orders where org_id = $1 and id = $2", orderId))[0].n;

test("erasure removes the hold note, edit notes and staged edit words of a person's orders, and keeps the edit's money", async () => {
  const w = await orderWorld("erasurerecords");
  try {
    const email = "records@zqr-records.test";
    const committed = await w.place([{ variant: w.shop.B, quantity: 1 }], { email });
    await editOrder(w, committed.number, "committed", true);
    const open = await w.place([{ variant: w.shop.B, quantity: 1 }], { email });
    await editOrder(w, open.number, "open", false);
    await w.t.pool.query("update base.cm__orders set hold_resolution = 'released', hold_resolved_by = 'mike', hold_resolved_at = now(), hold_resolution_note = 'holdnote-words' where org_id = $1 and id = $2", [w.shop.orgId, committed.id]);
    const other = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "other@zqr-records.test" });
    await editOrder(w, other.number, "bystander", true);
    const [{ customer_id: customerId }] = await rows(w, "select customer_id from base.cm__orders where org_id = $1 and id = $2", committed.id);
    const before = { edit: await editOf(w, committed.id), bystander: [await editOf(w, other.id), await sessionOf(w, other.id)] };
    assert.equal(before.edit.note, "staff-committed");

    await erase(w, String(customerId));

    assert.equal(await holdNoteOf(w, committed.id), "[redacted]");
    assert.equal(await holdNoteOf(w, open.id), null);
    assert.deepEqual(await editOf(w, committed.id), { ...before.edit, note: "[redacted]" });
    const done = await sessionOf(w, committed.id);
    assert.doesNotMatch(JSON.stringify([done.lines, done.discounts]), /title-committed|discount-committed/);
    const staged = await sessionOf(w, open.id);
    assert.match(JSON.stringify(staged.lines), /title-open/, "a staged item not yet on the order may still be made");
    assert.doesNotMatch(JSON.stringify(staged.discounts), /discount-open/);
    assert.deepEqual([await editOf(w, other.id), await sessionOf(w, other.id)], before.bystander);
  } finally { await w.done(); }
});

test("an order edit lets only a privacy erasure change it, and only its note, only to the marker", async () => {
  const w = await orderWorld("erasureedittrigger");
  try {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "guard@zqr-records.test" });
    await editOrder(w, order.number, "guarded", true);
    const update = async (flag: string | null, set: string) => {
      const client = await w.t.pool.connect();
      try {
        await client.query("begin");
        if (flag !== null) await client.query("select set_config('cm.privacy_erasure', $1, true)", [flag]);
        return (await client.query(`update base.cm__order_edits set ${set} where org_id = $1 and order_id = $2`, [w.shop.orgId, order.id])).rowCount;
      } finally {
        await client.query("rollback");
        client.release();
      }
    };
    const clear = "note = '[redacted]'";
    for (const flag of [null, "", "off"]) await assert.rejects(update(flag, clear), /immutable_column: cm__order_edits\.note/, `flag ${flag}`);
    assert.equal(await update("on", clear), 1);
    for (const value of ["null", "'rewritten'"]) await assert.rejects(update("on", `note = ${value}`), /immutable_column: cm__order_edits\.note/, value);
    const frozen: Record<string, string> = {
      org_id: "gen_random_uuid()", id: "gen_random_uuid()", order_id: "gen_random_uuid()", actor: "'x'", changes: "'[]'::jsonb",
      price_difference_minor: "price_difference_minor + 1", created_at: "created_at + interval '1 second'",
    };
    for (const [column, value] of Object.entries(frozen)) {
      await assert.rejects(update("on", `${clear}, ${column} = ${value}`), new RegExp(`immutable_column: cm__order_edits\\.${column}`), column);
    }
  } finally { await w.done(); }
});

test("erasure clears fulfillment messages and label PII while preserving postage, tracking and bystanders", async () => {
  const w = await orderWorld("erasurelabels");
  try {
    const seed = async (email: string) => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email });
      await w.t.pool.query(
        "update base.cm__fulfillment_orders set request_message = $3 where org_id = $1 and order_id = $2",
        [w.shop.orgId, order.id, email],
      );
      await w.t.pool.query(`
        insert into base.cm__shipping_labels
          (org_id, id, order_id, direction, reference, provider, status, cost_minor, currency, tracking_number, label_url, last_error, service_name)
        values ($1, gen_random_uuid(), $2, 'outbound', $3, 'easypost', 'purchased', 725, 'CAD', 'TRACK123', $4, $5, $6)`,
        [w.shop.orgId, order.id, `out:${order.id}:1`, `https://labels.test/${email}`, `error for ${email}`, `delivery for ${email}`],
      );
      return order.id;
    };
    const snapshot = async (orderId: string) => {
      const result = await rows(w, `
        select to_jsonb(f) as fulfillment, to_jsonb(l) as label
        from base.cm__fulfillment_orders f join base.cm__shipping_labels l using (org_id, order_id)
        where f.org_id = $1 and f.order_id = $2`, orderId);
      assert.equal(result.length, 1);
      return result[0];
    };
    const target = await seed("target@labels.test");
    const other = await seed("other@labels.test");
    const before = await snapshot(target);
    const bystander = await snapshot(other);
    const [{ customer_id }] = await rows(w, "select customer_id from base.cm__orders where org_id = $1 and id = $2", target);

    await erase(w, customer_id);

    assert.deepEqual(await snapshot(target), {
      fulfillment: { ...before.fulfillment, request_message: null },
      label: { ...before.label, label_url: null, last_error: null, service_name: null },
    });
    assert.deepEqual(await snapshot(other), bystander);
  } finally { await w.done(); }
});
