// Erasing a customer empties the receipts of their return's governed requests the way db/0621 allows and no other way:
// `detail` becomes exactly {"redacted": true} and `note` exactly '[redacted]'. #35's erasure code once wrote another shape (db/0718, deleted in this merge).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { withTx } from "../db/client.ts";
import { redactCustomer } from "./privacy.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

const EMAIL = "erased-return@example.com";
const NOTE = "approver note: refund to erased-return@example.com";

describe("erasing a customer with a return: the receipts of the return's requests", () => {
  let w: OrderWorld;
  let order: Json;
  let requestId = "";

  before(async () => {
    w = await orderWorld("rcpterase");
    order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: EMAIL });
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const asked = await w.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: line.id, quantity: 1, returnReason: "OTHER" }] }, 201);
    await w.ok("POST", `/returns/${asked.return.id}/decline`, { declineReason: "OTHER", declineNote: `told ${EMAIL} no`, expectedVersion: asked.return.version });
    const { rows } = await w.t.pool.query(
      "select id from base.cm__gov_requests where org_id = $1 and action like 'cm.return.%' and position($2 in lower(params::text)) > 0 or (org_id = $1 and params::text like '%' || $3 || '%')",
      [w.shop.orgId, EMAIL, asked.return.id]);
    assert.ok(rows.length > 0, "the return's governed request exists");
    requestId = rows[0].id;
    // The receipts hold the order's email and the approver's note, as the return's detail does (RET2).
    await w.t.pool.query(
      `insert into base.cm__gov_receipts (org_id, id, request_id, mode, action, event, decision, requester_id, requester_display, approver_id, note, params_sha256, detail)
       select org_id, gen_random_uuid(), id, 'standalone', action, 'executed', 'allow', requester_id, 'Bot', null, $3, params_sha256, jsonb_build_object('email', $2::text, 'note', 'refund to ' || $2::text)
       from base.cm__gov_requests where org_id = $1 and id = $4`,
      [w.shop.orgId, EMAIL, NOTE, requestId]);
  });
  after(async () => { await w.done(); });

  test("every receipt of the return's request ends with detail {\"redacted\": true} and note '[redacted]'", async () => {
    const before = (await w.t.pool.query("select detail, note from base.cm__gov_receipts where org_id = $1 and request_id = $2", [w.shop.orgId, requestId])).rows;
    assert.ok(before.some((r) => JSON.stringify(r.detail ?? "").includes(EMAIL)), "the planted receipt holds the email");
    await withTx(w.db, (tx) => redactCustomer(tx, w.shop.orgId, String(order.customerId), { by: "owner", reason: null }, true, new Date()));
    const rows = (await w.t.pool.query("select detail, note from base.cm__gov_receipts where org_id = $1 and request_id = $2", [w.shop.orgId, requestId])).rows;
    assert.ok(rows.length >= 2);
    for (const r of rows) {
      if (r.detail !== null) assert.deepEqual(r.detail, { redacted: true });
      if (r.note !== null) assert.equal(r.note, "[redacted]");
    }
    assert.ok(rows.some((r) => r.detail !== null && r.note !== null), "the planted receipt was redacted in both columns");
    const text = JSON.stringify(rows);
    assert.equal(text.includes(EMAIL), false, "the email is gone from every receipt");
    const [stored] = (await w.t.pool.query("select params from base.cm__gov_requests where org_id = $1 and id = $2", [w.shop.orgId, requestId])).rows;
    assert.equal(JSON.stringify(stored.params).includes(EMAIL), false, "and from the request's parameters");
  });

  test("db/0718 is gone: the receipt trigger is db/0621's, which refuses any other detail or note", async () => {
    await assert.rejects(
      w.t.pool.query("select set_config('cm.privacy_erasure', 'on', false)").then(() => w.t.pool.query(
        "update base.cm__gov_receipts set detail = '{\"other\": 1}'::jsonb where org_id = $1 and request_id = $2", [w.shop.orgId, requestId])),
      /immutable_column/);
  });
});
