// TAXREV2 6(b): every field an orders/edited event's order_edit carries is declared in the catalogue, from a one-step edit and from a staged commit.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { EVENT_CATALOGUE } from "./catalogue.ts";

let w: OrderWorld;
before(async () => { w = await orderWorld("editcatalogue", { stockA: 20 }); });
after(async () => { await settleBackgroundEmails(); await w.done(); });

const undeclared = (raw: Record<string, unknown>) =>
  Object.keys(raw).filter((k) => !(k in (EVENT_CATALOGUE["orders/edited"].payload.properties!.order_edit as { properties: object }).properties));

test("orders/edited: a one-step edit's and a commit's order_edit fields are all declared", async () => {
  const order = await w.place([{ variant: w.shop.A, quantity: 3 }]);
  const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where order_id = $1", [order.id]);
  await w.ok("POST", `/orders/${order.number}/edits`, { by: "staff", note: "one", changes: [{ op: "set_quantity", lineId: line.id, quantity: 2 }] }, 201);
  assert.deepEqual(undeclared((await w.events("orders/edited")).at(-1)!.order_edit), []);
  const session = (await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201)).calculatedOrder;
  await w.ok("PUT", `/edit-sessions/${session.id}/line-items/${line.id}/quantity`, { quantity: 1 });
  await w.ok("POST", `/edit-sessions/${session.id}/commit`, {}, 201);
  assert.deepEqual(undeclared((await w.events("orders/edited")).at(-1)!.order_edit), []);
});
