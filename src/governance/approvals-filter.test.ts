import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createKey } from "./keys.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";

describe("GET /approvals order-scoped and target-scoped filtering beyond 200 store approvals (P1-4)", () => {
  let w: OrderWorld;
  let ownerKey = "";
  let staffKey = "";

  before(async () => {
    w = await orderWorld("aprfilt", { stockA: 50 });
    ownerKey = (await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Owner" })).key;
    staffKey = (await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Staff" })).key;
  });

  after(async () => {
    await w.done();
  });

  test("returns target order refund approvals even after >200 newer approvals on other orders, across UUID, number, legacyId, and GID spellings", async () => {
    const targetOrder = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const otherOrder = await w.place([{ variant: w.shop.B, quantity: 1 }]);

    // Create a real pending refund approval on targetOrder via POST /orders/:id/refunds with approval required.
    const askPending = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${targetOrder.id}/refunds`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${staffKey}`,
        "content-type": "application/json",
        "idempotency-key": `target-pending-${randomUUID()}`,
        "x-archway-approval": "required",
      },
      body: JSON.stringify({ amountMinor: 500, reason: "older pending refund" }),
    });
    assert.equal(askPending.status, 202, await askPending.clone().text());
    const pendingId = String((await askPending.json()).requestId);

    // Also seed historical approvals referencing targetOrder by order number, Shopify GID, and params.orderId.
    const numberRefId = randomUUIDv7();
    const gidRefId = randomUUIDv7();
    const orderIdParamRefId = randomUUIDv7();
    const nonRefundOnTargetId = randomUUIDv7();
    const olderAt = new Date(Date.now() - 3_600_000);
    const futureExpiry = new Date(Date.now() + 7 * 86_400_000);
    const requester = JSON.stringify({ kind: "person", id: "staff-1", display: "Staff", role: "staff", orgId: w.shop.orgId });

    await w.t.pool.query(
      `insert into base.cm__gov_requests
        (org_id, id, action, params, params_sha256, moves_money, level, requester, requester_id, idempotency_key, status, executor, reason, expires_at, created_at, updated_at)
       values
        ($1, $2, 'cm.payment.refund', $3::jsonb, $4, true, 1, $5::jsonb, 'staff-1', $6, 'approved', 'commerce', 'number ref', $7, $8, $8),
        ($1, $9, 'cm.payment.refund', $10::jsonb, $11, true, 1, $5::jsonb, 'staff-1', $12, 'executed', 'commerce', 'gid ref', $7, $8, $8),
        ($1, $13, 'cm.payment.refund', $14::jsonb, $15, true, 1, $5::jsonb, 'staff-1', $16, 'pending', 'commerce', 'orderId ref', $7, $8, $8),
        ($1, $17, 'cm.order.release_hold', $18::jsonb, $19, false, 1, $5::jsonb, 'staff-1', $20, 'pending', 'commerce', 'hold release', $7, $8, $8)`,
      [
        w.shop.orgId,
        numberRefId, JSON.stringify({ idOrNumber: String(targetOrder.number), amountMinor: 200 }), randomUUID(), requester, `k-${numberRefId}`, futureExpiry, olderAt,
        gidRefId, JSON.stringify({ idOrNumber: `gid://shopify/Order/${targetOrder.legacyId}`, amountMinor: 300 }), randomUUID(), `k-${gidRefId}`,
        orderIdParamRefId, JSON.stringify({ orderId: targetOrder.id, amountMinor: 400 }), randomUUID(), `k-${orderIdParamRefId}`,
        nonRefundOnTargetId, JSON.stringify({ idOrNumber: targetOrder.id, resolution: "released", note: "ok" }), randomUUID(), `k-${nonRefundOnTargetId}`,
      ],
    );

    // Insert 220 NEWER approvals on unrelated orders so the general limit-200 list evicts targetOrder's approvals.
    await w.t.pool.query(
      `insert into base.cm__gov_requests
        (org_id, id, action, params, params_sha256, moves_money, level, requester, requester_id, idempotency_key, status, executor, reason, expires_at, created_at, updated_at)
       select
         $1,
         gen_random_uuid(),
         'cm.payment.refund',
         jsonb_build_object('idOrNumber', $2::text, 'amountMinor', 100 + g),
         md5(g::text),
         true,
         1,
         $3::jsonb,
         'staff-1',
         'bulk-other-' || g::text,
         'pending',
         'commerce',
         'newer unrelated order approval',
         $4,
         now() + (g * interval '1 second'),
         now() + (g * interval '1 second')
       from generate_series(1, 220) as g`,
      [w.shop.orgId, otherOrder.id, requester, futureExpiry],
    );

    // Unfiltered GET /approvals?status=all returns only the latest 200 -> misses targetOrder's approvals!
    const unfiltered = await w.admin("GET", "/approvals?status=all", undefined, ownerKey);
    assert.equal(unfiltered.status, 200);
    assert.equal((unfiltered.json.approvals as { id: string }[]).length, 200);
    assert.equal(
      (unfiltered.json.approvals as { id: string }[]).some((a) => a.id === pendingId),
      false,
      "unfiltered list must be evicted past 200 newer approvals",
    );

    // Order-scoped + action-scoped query finds ALL 4 refund approvals for targetOrder across UUID, number, legacyId, and GID!
    const expectedRefundApprovalIds = [pendingId, numberRefId, gidRefId, orderIdParamRefId].sort();
    for (const ref of [targetOrder.id, String(targetOrder.number), String(targetOrder.legacyId), `gid://shopify/Order/${targetOrder.legacyId}`]) {
      const scoped = await w.admin(
        "GET",
        `/approvals?status=all&action=cm.payment.refund&orderId=${encodeURIComponent(ref)}`,
        undefined,
        ownerKey,
      );
      assert.equal(scoped.status, 200, JSON.stringify(scoped.json));
      const ids = (scoped.json.approvals as { id: string }[]).map((a) => a.id).sort();
      assert.deepEqual(ids, expectedRefundApprovalIds, `ref=${ref}`);
    }

    // Status filter combines cleanly with action + orderId.
    const pendingOnly = await w.admin(
      "GET",
      `/approvals?status=pending&action=cm.payment.refund&orderId=${encodeURIComponent(targetOrder.id)}`,
      undefined,
      ownerKey,
    );
    assert.equal(pendingOnly.status, 200);
    assert.deepEqual(
      (pendingOnly.json.approvals as { id: string }[]).map((a) => a.id).sort(),
      [pendingId, orderIdParamRefId].sort(),
    );

    // targetId without action returns both refund AND hold-release approvals for targetOrder.
    const byTarget = await w.admin(
      "GET",
      `/approvals?status=all&targetId=${encodeURIComponent(targetOrder.id)}`,
      undefined,
      ownerKey,
    );
    assert.equal(byTarget.status, 200);
    assert.deepEqual(
      (byTarget.json.approvals as { id: string }[]).map((a) => a.id).sort(),
      [...expectedRefundApprovalIds, nonRefundOnTargetId].sort(),
    );

    // Unknown order UUID returns empty list cleanly.
    const none = await w.admin(
      "GET",
      `/approvals?status=all&action=cm.payment.refund&orderId=${randomUUID()}`,
      undefined,
      ownerKey,
    );
    assert.equal(none.status, 200);
    assert.deepEqual(none.json.approvals, []);

    // Invalid filter values fail closed with 400.
    const badAction = await w.admin("GET", "/approvals?status=all&action=not.a.real.action", undefined, ownerKey);
    assert.equal(badAction.status, 400);
    const emptyOrderId = await w.admin("GET", "/approvals?status=all&orderId=", undefined, ownerKey);
    assert.equal(emptyOrderId.status, 400);
    const emptyTargetId = await w.admin("GET", "/approvals?status=all&targetId=", undefined, ownerKey);
    assert.equal(emptyTargetId.status, 400);
  });

  test("resolves short Shopify GIDs against orders.legacyId (never orders.number) and #<number> against orders.number", async () => {
    const orderByNumber = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const orderByShortLegacy = await w.place([{ variant: w.shop.B, quantity: 1 }]);

    // Force orderByShortLegacy.legacy_id to collide numerically with orderByNumber.number (1-9 digits).
    const shortLegacyId = orderByNumber.number;
    assert.notEqual(orderByShortLegacy.number, shortLegacyId);
    await w.t.pool.query(
      "update base.cm__orders set legacy_id = $1 where org_id = $2 and id = $3",
      [shortLegacyId, w.shop.orgId, orderByShortLegacy.id],
    );

    const reqNumberHash = randomUUIDv7();
    const reqNumberPlain = randomUUIDv7();
    const reqShortGid = randomUUIDv7();
    const reqShortLegacyOrderUuid = randomUUIDv7();
    const futureExpiry = new Date(Date.now() + 7 * 86_400_000);
    const now = new Date();
    const requester = JSON.stringify({ kind: "person", id: "staff-1", display: "Staff", role: "staff", orgId: w.shop.orgId });

    await w.t.pool.query(
      `insert into base.cm__gov_requests
        (org_id, id, action, params, params_sha256, moves_money, level, requester, requester_id, idempotency_key, status, executor, reason, expires_at, created_at, updated_at)
       values
        ($1, $2, 'cm.payment.refund', $3::jsonb, $4, true, 1, $5::jsonb, 'staff-1', $6, 'pending', 'commerce', 'hash number ref', $7, $8, $8),
        ($1, $9, 'cm.payment.refund', $10::jsonb, $11, true, 1, $5::jsonb, 'staff-1', $12, 'pending', 'commerce', 'plain number ref', $7, $8, $8),
        ($1, $13, 'cm.payment.refund', $14::jsonb, $15, true, 1, $5::jsonb, 'staff-1', $16, 'pending', 'commerce', 'short gid ref', $7, $8, $8),
        ($1, $17, 'cm.payment.refund', $18::jsonb, $19, true, 1, $5::jsonb, 'staff-1', $20, 'pending', 'commerce', 'uuid ref for short legacy order', $7, $8, $8)`,
      [
        w.shop.orgId,
        reqNumberHash, JSON.stringify({ idOrNumber: `#${orderByNumber.number}`, amountMinor: 100 }), randomUUID(), requester, `k-${reqNumberHash}`, futureExpiry, now,
        reqNumberPlain, JSON.stringify({ idOrNumber: String(orderByNumber.number), amountMinor: 150 }), randomUUID(), `k-${reqNumberPlain}`,
        reqShortGid, JSON.stringify({ idOrNumber: `gid://shopify/Order/${shortLegacyId}`, amountMinor: 200 }), randomUUID(), `k-${reqShortGid}`,
        reqShortLegacyOrderUuid, JSON.stringify({ orderId: orderByShortLegacy.id, amountMinor: 250 }), randomUUID(), `k-${reqShortLegacyOrderUuid}`,
      ],
    );

    // gid://shopify/Order/<shortLegacyId> MUST resolve to orderByShortLegacy (via legacyId), NOT orderByNumber (via number)!
    const byShortGid = await w.admin(
      "GET",
      `/approvals?status=all&action=cm.payment.refund&orderId=${encodeURIComponent(`gid://shopify/Order/${shortLegacyId}`)}`,
      undefined,
      ownerKey,
    );
    assert.equal(byShortGid.status, 200, JSON.stringify(byShortGid.json));
    assert.deepEqual(
      (byShortGid.json.approvals as { id: string }[]).map((a) => a.id).sort(),
      [reqShortGid, reqShortLegacyOrderUuid].sort(),
    );

    // #<orderNumber> MUST resolve directly to orders.number and match both #<number> and plain <number> approvals!
    const byHashNumber = await w.admin(
      "GET",
      `/approvals?status=all&action=cm.payment.refund&orderId=${encodeURIComponent(`#${orderByNumber.number}`)}`,
      undefined,
      ownerKey,
    );
    assert.equal(byHashNumber.status, 200, JSON.stringify(byHashNumber.json));
    assert.deepEqual(
      (byHashNumber.json.approvals as { id: string }[]).map((a) => a.id).sort(),
      [reqNumberHash, reqNumberPlain].sort(),
    );

    // targetId with #<number> and short Shopify GID follows the same exact routing.
    const byTargetHash = await w.admin(
      "GET",
      `/approvals?status=all&targetId=${encodeURIComponent(`#${orderByNumber.number}`)}`,
      undefined,
      ownerKey,
    );
    assert.equal(byTargetHash.status, 200);
    assert.deepEqual(
      (byTargetHash.json.approvals as { id: string }[]).map((a) => a.id).sort(),
      [reqNumberHash, reqNumberPlain].sort(),
    );

    const byTargetShortGid = await w.admin(
      "GET",
      `/approvals?status=all&targetId=${encodeURIComponent(`gid://shopify/Order/${shortLegacyId}`)}`,
      undefined,
      ownerKey,
    );
    assert.equal(byTargetShortGid.status, 200);
    assert.deepEqual(
      (byTargetShortGid.json.approvals as { id: string }[]).map((a) => a.id).sort(),
      [reqShortGid, reqShortLegacyOrderUuid].sort(),
    );
  });
});
