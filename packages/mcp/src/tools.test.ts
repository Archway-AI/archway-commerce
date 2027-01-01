// Application-response validation for MCP write and read tools.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { operatorManifest } from "../../../src/events/manifest.ts";
import type { Config } from "./config.ts";
import { engineClient } from "./engine.ts";
import { buildTools } from "./tools.ts";
import type { Tool } from "./tools.ts";

const ORG = "00000000-0000-4000-8000-000000000001";
const full = operatorManifest("/admin/v1/orgs/{orgId}");
const manifest = { ...full, writes: full.writes.map(({ over: _over, ...w }) => w) };
const config: Config = { apiUrl: "http://engine.test", orgId: ORG, agentKey: `cmk_${"a".repeat(43)}`, timeoutMs: 250 };
const REFUND = { idOrNumber: "1042", amountMinor: 100, reason: "damaged" };
const PRODUCT_UPDATE = { id: "00000000-0000-4000-8000-0000000000aa", expectedVersion: 1, body: { title: "Mug" } };

const parse = (result: Awaited<ReturnType<Tool["run"]>>) => JSON.parse(result.content[0].text) as Record<string, unknown>;

function toolWith(fetchImpl: typeof fetch, name: string): Tool {
  const { byName } = buildTools(manifest, engineClient(config, fetchImpl));
  return byName.get(name)!;
}

describe("MCP write application-response validation", () => {
  test("truncated response stream returns uncertain with idempotencyKey preserved", async () => {
    const reqId = "00000000-0000-4000-8000-000000000011";
    const tool = toolWith((async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"refund":'));
          controller.error(new Error("socket closed early"));
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/json", "x-governance-request": reqId } });
    }) as typeof fetch, "cm_payment_refund");

    const res = await tool.run({ ...REFUND, idempotencyKey: "refund-truncated-1" });
    assert.equal(res.isError, true);
    const body = parse(res);
    assert.equal(body.outcome, "uncertain");
    assert.equal(body.idempotencyKey, "refund-truncated-1");
    assert.equal(body.status, 200);
    assert.equal((body.receipt as { requestId: string }).requestId, reqId);
  });

  test("malformed JSON on HTTP 200 returns uncertain with idempotencyKey preserved", async () => {
    const tool = toolWith((async () =>
      new Response('{"ok": true', { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch, "cm_payment_refund");

    const res = await tool.run({ ...REFUND, idempotencyKey: "refund-malformed-1" });
    assert.equal(res.isError, true);
    const body = parse(res);
    assert.equal(body.outcome, "uncertain");
    assert.equal(body.idempotencyKey, "refund-malformed-1");
    assert.equal(body.status, 200);
  });

  test("HTTP 200 empty object {} or unverified object returns uncertain and never applied", async () => {
    for (const [label, payload] of [
      ["empty object", {}],
      ["unrecognized metadata only", { traceId: "abc" }],
      ["empty userErrors without payload", { userErrors: [] }],
      ["unknown status", { status: "mystery_state" }],
      ["nested refund with unknown status", { refund: { id: "rf_1", status: "unmapped_state" } }],
      ["nested refund with null status", { refund: { id: "rf_1", status: null }, order: { id: "ord_1" } }],
      ["nested refund missing status", { refund: { id: "rf_1", amountMinor: 100 }, order: { id: "ord_1" } }],
      ["nested payment missing status", { payment: { id: "pay_1" } }],
      ["nested transaction with null status", { transaction: { id: "tx_1", status: null } }],
      ["nested payment with unknown state", { payment: { id: "pay_1", status: "succeeded", state: "unknown" } }],
      ["nested transaction with unknown state", { transaction: { id: "tx_1", state: "unknown" } }],
    ] as const) {
      const tool = toolWith((async () => Response.json(payload, { status: 200 })) as typeof fetch, "cm_payment_refund");
      const key = `refund-unverified-${label.replaceAll(" ", "-")}`;
      const res = await tool.run({ ...REFUND, idempotencyKey: key });
      assert.equal(res.isError, true, label);
      const body = parse(res);
      assert.equal(body.outcome, "uncertain", label);
      assert.equal(body.idempotencyKey, key, label);
      assert.equal(body.status, 200, label);
    }
  });

  test("HTTP 200 application-level failures return refused and never applied", async () => {
    const cases: [string, Record<string, unknown>][] = [
      ["ok: false", { ok: false }],
      ["success: false", { success: false, id: "rf_1" }],
      ["error string", { error: "provider declined" }],
      ["errors array", { errors: [{ message: "invalid state" }] }],
      ["userErrors array", { userErrors: [{ field: ["amountMinor"], message: "exceeds balance" }] }],
      ["nested data mutation userErrors", { data: { orderCancel: { userErrors: [{ message: "order already fulfilled" }] } } }],
      ["nested result mutation userErrors", { result: { refundCreate: { refund: null, userErrors: [{ field: ["amountMinor"], message: "exceeds balance" }] } } }],
      ["status: failed", { status: "failed" }],
      ["status: refused", { status: "refused" }],
      ["status: rejected", { status: "rejected" }],
      ["nested refund failed", { refund: { id: "rf_1", status: "failed" }, order: { id: "ord_1" } }],
    ];
    for (const [label, payload] of cases) {
      const tool = toolWith((async () => Response.json(payload, { status: 200 })) as typeof fetch, "cm_payment_refund");
      const key = `refund-fail-${label.replaceAll(/[^a-z0-9]+/gi, "-")}`;
      const res = await tool.run({ ...REFUND, idempotencyKey: key });
      assert.equal(res.isError, true, label);
      const body = parse(res);
      assert.equal(body.outcome, "refused", label);
      assert.equal(body.idempotencyKey, key, label);
      assert.equal(body.status, 200, label);
    }
  });

  test("HTTP 409 in_progress, executed_by_base, and idempotency_conflict return uncertain preserving idempotencyKey", async () => {
    const reqId = "00000000-0000-4000-8000-000000000077";
    const cases: [string, Record<string, unknown>][] = [
      ["error=in_progress", { error: "in_progress", requestId: reqId, message: "this request is being run by another call" }],
      ["error=executed_by_base", { error: "executed_by_base", requestId: reqId, message: "handed to Base" }],
      ["code=idempotency_conflict", { error: "that idempotency key was already used", code: "idempotency_conflict" }],
      ["error=idempotency_conflict", { error: "idempotency_conflict", message: "key already used" }],
    ];
    for (const [label, payload] of cases) {
      const tool = toolWith((async () =>
        Response.json(payload, { status: 409, headers: { "x-governance-request": reqId } })) as typeof fetch, "cm_payment_refund");
      const key = `refund-409-${label.replaceAll(/[^a-z0-9]+/gi, "-")}`;
      const res = await tool.run({ ...REFUND, idempotencyKey: key });
      assert.equal(res.isError, true, label);
      const body = parse(res);
      assert.equal(body.outcome, "uncertain", label);
      assert.equal(body.status, 409, label);
      assert.equal(body.idempotencyKey, key, label);
      assert.equal((body.receipt as { requestId: string }).requestId, reqId, label);
      assert.match(String(body.next), /same idempotencyKey/, label);
    }

    const regularConflict = toolWith((async () =>
      Response.json({ error: "Version conflict", code: "CONFLICT" }, { status: 409 })) as typeof fetch, "cm_product_update");
    const regularRes = await regularConflict.run({ ...PRODUCT_UPDATE, idempotencyKey: "prod-409-version" });
    assert.equal(regularRes.isError, true);
    assert.equal(parse(regularRes).outcome, "refused");
    assert.equal(parse(regularRes).status, 409);
  });

  test("HTTP 202 and pending/processing/approval payloads return pending or approval outcomes with idempotencyKey preserved", async () => {
    const pendingCases: [string, number, Record<string, unknown>, string][] = [
      ["HTTP 202 processing", 202, { status: "processing" }, "pending"],
      ["HTTP 202 approved waiting execution", 202, { status: "approved", requestId: "req_1" }, "pending"],
      ["HTTP 202 accepted generic payload", 202, { id: "job_1" }, "pending"],
      ["HTTP 200 status pending", 200, { status: "pending", id: "op_1" }, "pending"],
      ["HTTP 200 status queued", 200, { status: "queued", id: "op_1" }, "pending"],
      ["HTTP 200 status reconciling", 200, { status: "reconciling", operationId: "op_1" }, "pending"],
      ["HTTP 201 nested pending refund", 201, { refund: { id: "rf_1", status: "pending" }, order: { id: "ord_1" } }, "pending"],
      ["HTTP 200 approvalId payload", 200, { approvalId: "apr_42" }, "needs_approval"],
      ["HTTP 202 pending_approval", 202, { status: "pending_approval", requestId: "req_42", level: 2, reason: "moves money" }, "pending_approval"],
    ];
    for (const [label, status, payload, expectedOutcome] of pendingCases) {
      const tool = toolWith((async () => Response.json(payload, { status })) as typeof fetch, "cm_payment_refund");
      const key = `refund-pending-${label.replaceAll(/[^a-z0-9]+/gi, "-")}`;
      const res = await tool.run({ ...REFUND, idempotencyKey: key });
      assert.equal(res.isError, undefined, label);
      const body = parse(res);
      assert.equal(body.outcome, expectedOutcome, label);
      assert.equal(body.idempotencyKey, key, label);
    }
  });

  test("HTTP 500/502/503/504 on writes returns uncertain preserving idempotencyKey, while 4xx returns refused and reads stay refused on 503", async () => {
    for (const status of [500, 502, 503, 504]) {
      const tool = toolWith((async () =>
        Response.json({ error: "upstream unavailable" }, { status })) as typeof fetch, "cm_payment_refund");
      const key = `refund-5xx-${status}`;
      const res = await tool.run({ ...REFUND, idempotencyKey: key });
      assert.equal(res.isError, true, String(status));
      const body = parse(res);
      assert.equal(body.outcome, "uncertain", String(status));
      assert.equal(body.status, status, String(status));
      assert.equal(body.idempotencyKey, key, String(status));
      assert.match(String(body.next), /same idempotencyKey/);
    }

    const clientRefusal = toolWith((async () =>
      Response.json({ error: "invalid amount" }, { status: 422 })) as typeof fetch, "cm_payment_refund");
    const refusedRes = await clientRefusal.run({ ...REFUND, idempotencyKey: "refund-422" });
    assert.equal(refusedRes.isError, true);
    assert.equal(parse(refusedRes).outcome, "refused");
    assert.equal(parse(refusedRes).status, 422);

    const readTool = toolWith((async () =>
      Response.json({ error: "overloaded" }, { status: 503 })) as typeof fetch, "commerce_orders_list");
    const readRes = await readTool.run({});
    assert.equal(readRes.isError, true);
    assert.equal(parse(readRes).outcome, "refused");
    assert.equal(parse(readRes).status, 503);
  });

  test("HTTP 200 and 201 with verified settled payloads return applied", async () => {
    const settledRefund = toolWith((async () =>
      Response.json(
        { refund: { id: "rf_settled_1", status: "succeeded", amountMinor: 100, currency: "USD" }, order: { id: "ord_1", number: 1042 } },
        { status: 201, headers: { "x-governance-request": "00000000-0000-4000-8000-000000000055" } },
      )) as typeof fetch, "cm_payment_refund");
    const refundRes = await settledRefund.run({ ...REFUND, idempotencyKey: "refund-ok-1" });
    assert.equal(refundRes.isError, undefined);
    const refundBody = parse(refundRes);
    assert.equal(refundBody.outcome, "applied");
    assert.equal((refundBody.receipt as { requestId: string }).requestId, "00000000-0000-4000-8000-000000000055");

    const updatedProduct = toolWith((async () =>
      Response.json({ id: PRODUCT_UPDATE.id, title: "Mug", version: 2 }, { status: 200 })) as typeof fetch, "cm_product_update");
    const productRes = await updatedProduct.run({ ...PRODUCT_UPDATE, idempotencyKey: "prod-ok-1" });
    assert.equal(productRes.isError, undefined);
    assert.equal(parse(productRes).outcome, "applied");

    const explicitOk = toolWith((async () =>
      Response.json({ ok: true }, { status: 200 })) as typeof fetch, "cm_product_update");
    const okRes = await explicitOk.run({ ...PRODUCT_UPDATE, idempotencyKey: "prod-ok-2" });
    assert.equal(okRes.isError, undefined);
    assert.equal(parse(okRes).outcome, "applied");
  });
});
