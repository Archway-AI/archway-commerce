// Application-response validation for MCP write and read tools.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { operatorManifest } from "../../../src/events/manifest.ts";
import { viewOf } from "../../../src/governance/http.ts";
import { redactPersonal } from "../../../src/governance/pii.ts";
import type { GovRequest } from "../../../src/governance/port.ts";
import type { OrderRow } from "../../../src/orders/common.ts";
import { orderBrief } from "../../../src/orders/views.ts";
import { validateReconciliationResolveResponse } from "../../../src/payments/reconciliation-contract.ts";
import { parseReconciliationResolveResponse as parseCliReconciliationResolveResponse } from "../../cli/src/reconciliation.ts";
import type { Config } from "./config.ts";
import { engineClient } from "./engine.ts";
import { buildTools, classifyWriteAnswer } from "./tools.ts";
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

  test("all four v4 audit malformed refund counterexamples never return applied", async () => {
    const cases: [string, Record<string, unknown>, "refused" | "uncertain"][] = [
      ["applied: false", { applied: false }, "refused"],
      ["refund: null with empty order", { refund: null, order: {} }, "uncertain"],
      ["nested result.refund.status failed", { result: { refund: { status: "failed" } } }, "refused"],
      ["top-level status cancelled", { status: "cancelled" }, "refused"],
      ["top-level status canceled", { status: "canceled" }, "refused"],
      ["refund: null with populated order", { refund: null, order: { id: "ord_1" } }, "uncertain"],
      ["ok: true with null refund", { ok: true, refund: null }, "uncertain"],
      ["order only without refund proof", { order: { id: "ord_1", number: 1042 } }, "uncertain"],
      ["refund missing id", { refund: { status: "succeeded" } }, "uncertain"],
      ["deeply nested data refund cancelled", { data: { refundCreate: { refund: { id: "rf_1", status: "cancelled" } } } }, "refused"],
    ];

    for (const [label, payload, expectedOutcome] of cases) {
      const tool = toolWith((async () => Response.json(payload, { status: 200 })) as typeof fetch, "cm_payment_refund");
      const key = `refund-v4-${label.replaceAll(/[^a-z0-9]+/gi, "-")}`;
      const res = await tool.run({ ...REFUND, idempotencyKey: key });
      assert.equal(res.isError, true, label);
      const body = parse(res);
      assert.notEqual(body.outcome, "applied", label);
      assert.equal(body.outcome, expectedOutcome, label);
      assert.equal(body.idempotencyKey, key, label);
    }

    // Legitimate refund on an already-cancelled order still returns applied when refund itself settled.
    const cancelledOrderRefund = toolWith((async () =>
      Response.json(
        { refund: { id: "rf_ok_cancelled_order", status: "succeeded" }, order: { id: "ord_1", status: "cancelled" } },
        { status: 201 },
      )) as typeof fetch, "cm_payment_refund");
    const okRes = await cancelledOrderRefund.run({ ...REFUND, idempotencyKey: "refund-cancelled-order-ok" });
    assert.equal(okRes.isError, undefined);
    assert.equal(parse(okRes).outcome, "applied");
  });

  test("multi-leg refunds detect partial pending, failed, and null legs and only report applied when all legs settle", async () => {
    const partialPending = toolWith((async () =>
      Response.json({
        refund: { id: "rf_1", status: "succeeded" },
        legs: [
          { id: "rf_1", status: "succeeded" },
          { id: "rf_2", status: "pending" },
        ],
      }, { status: 201 })) as typeof fetch, "cm_payment_refund");
    const pendingRes = await partialPending.run({ ...REFUND, idempotencyKey: "refund-multi-pending" });
    assert.equal(pendingRes.isError, undefined);
    assert.equal(parse(pendingRes).outcome, "pending");

    const submittedLeg = toolWith((async () =>
      Response.json({
        refund: { id: "rf_1", status: "succeeded" },
        refunds: [
          { id: "rf_1", status: "succeeded" },
          { id: "rf_2", status: "submitted_for_settlement" },
        ],
      }, { status: 201 })) as typeof fetch, "cm_payment_refund");
    assert.equal(parse(await submittedLeg.run({ ...REFUND, idempotencyKey: "refund-multi-submitted" })).outcome, "pending");

    const failedLeg = toolWith((async () =>
      Response.json({
        refund: { id: "rf_1", status: "succeeded" },
        legs: [
          { id: "rf_1", status: "succeeded" },
          { id: "rf_2", status: "failed" },
        ],
      }, { status: 201 })) as typeof fetch, "cm_payment_refund");
    const failedRes = await failedLeg.run({ ...REFUND, idempotencyKey: "refund-multi-failed" });
    assert.equal(failedRes.isError, true);
    assert.equal(parse(failedRes).outcome, "refused");

    const nullStatusLeg = toolWith((async () =>
      Response.json({
        refund: { id: "rf_1", status: "succeeded" },
        legs: [
          { id: "rf_1", status: "succeeded" },
          { id: "rf_2", status: null },
        ],
      }, { status: 201 })) as typeof fetch, "cm_payment_refund");
    const uncertainRes = await nullStatusLeg.run({ ...REFUND, idempotencyKey: "refund-multi-null" });
    assert.equal(uncertainRes.isError, true);
    assert.equal(parse(uncertainRes).outcome, "uncertain");

    const incompatibleLeg = toolWith((async () =>
      Response.json({
        refund: { id: "rf_1", status: "succeeded" },
        legs: [
          { refundId: "rf_1", provider: "stripe", status: "succeeded", amountMinor: "50" },
          { refundId: "rf_2", provider: "stripe", status: "paid", amountMinor: "50" },
        ],
      }, { status: 201 })) as typeof fetch, "cm_payment_refund");
    const incompatibleLegRes = await incompatibleLeg.run({ ...REFUND, idempotencyKey: "refund-multi-paid-leg" });
    assert.equal(incompatibleLegRes.isError, true);
    assert.equal(parse(incompatibleLegRes).outcome, "uncertain");

    const nestedPendingLeg = toolWith((async () =>
      Response.json({
        refund: {
          id: "rf_1",
          status: "succeeded",
          legs: [
            { refundId: "rf_1", provider: "gift_card", status: "succeeded", amountMinor: "50" },
            { refundId: "rf_2", provider: "stripe", status: "pending", amountMinor: "50" },
          ],
        },
      }, { status: 201 })) as typeof fetch, "cm_payment_refund");
    assert.equal(parse(await nestedPendingLeg.run({ ...REFUND, idempotencyKey: "refund-nested-pending" })).outcome, "pending");

    const allSettled = toolWith((async () =>
      Response.json({
        refund: {
          id: "rf_1",
          status: "succeeded",
          refundIds: ["rf_1", "rf_2"],
          legs: [
            { refundId: "rf_1", provider: "gift_card", status: "succeeded", amountMinor: "50" },
            { refundId: "rf_2", provider: "stripe", status: "succeeded", amountMinor: "50" },
          ],
        },
        refundIds: ["rf_1", "rf_2"],
        legs: [
          { refundId: "rf_1", provider: "gift_card", status: "succeeded", amountMinor: "50" },
          { refundId: "rf_2", provider: "stripe", status: "succeeded", amountMinor: "50" },
        ],
      }, { status: 201 })) as typeof fetch, "cm_payment_refund");
    const settledRes = await allSettled.run({ ...REFUND, idempotencyKey: "refund-multi-ok" });
    assert.equal(settledRes.isError, undefined);
    assert.equal(parse(settledRes).outcome, "applied");

    // P1-8: missing declared refundIds, duplicated refundId legs, and contradictory leg statuses never return applied.
    for (const [label, payload] of [
      ["2 declared refundIds with only 1 succeeded leg (r2 missing)", {
        refund: {
          id: "r1",
          status: "succeeded",
          refundIds: ["r1", "r2"],
          legs: [{ refundId: "r1", provider: "gift_card", status: "succeeded", amountMinor: "50" }],
        },
      }],
      ["2 declared refundIds with duplicated r1 legs (r2 missing)", {
        refund: {
          id: "r1",
          status: "succeeded",
          refundIds: ["r1", "r2"],
          legs: [
            { refundId: "r1", provider: "gift_card", status: "succeeded", amountMinor: "50" },
            { refundId: "r1", provider: "gift_card", status: "succeeded", amountMinor: "50" },
          ],
        },
      }],
      ["duplicated r1 with contradictory statuses (succeeded + pending)", {
        refund: {
          id: "r1",
          status: "succeeded",
          refundIds: ["r1"],
          legs: [
            { refundId: "r1", provider: "stripe", status: "succeeded", amountMinor: "50" },
            { refundId: "r1", provider: "stripe", status: "pending", amountMinor: "50" },
          ],
        },
      }],
      ["duplicated r1 with contradictory statuses (succeeded + failed)", {
        refund: {
          id: "r1",
          status: "succeeded",
          legs: [
            { refundId: "r1", provider: "stripe", status: "succeeded", amountMinor: "50" },
            { refundId: "r1", provider: "stripe", status: "failed", amountMinor: "50" },
          ],
        },
      }],
      ["empty refundId on leg", {
        refund: {
          id: "r1",
          status: "succeeded",
          refundIds: ["r1"],
          legs: [{ refundId: "", provider: "stripe", status: "succeeded", amountMinor: "50" }],
        },
      }],
      ["High #7: duplicate refundIds", {
        refund: {
          id: "r1",
          status: "succeeded",
          refundIds: ["r1", "r1"],
          legs: [{ refundId: "r1", provider: "stripe", status: "succeeded", amountMinor: "50" }],
        },
      }],
      ["High #7: extra undeclared leg not in refundIds", {
        refund: {
          id: "r1",
          status: "succeeded",
          refundIds: ["r1"],
          legs: [
            { refundId: "r1", provider: "stripe", status: "succeeded", amountMinor: "50" },
            { refundId: "r2", provider: "stripe", status: "succeeded", amountMinor: "50" },
          ],
        },
      }],
      ["High #7: contradicting top-level body.status pending vs refund.status succeeded", {
        refund: { id: "r1", status: "succeeded" },
        status: "pending",
      }],
      ["High #7: contradicting top-level body.status bogus vs refund.status succeeded", {
        refund: { id: "r1", status: "succeeded" },
        status: "bogus_status",
      }],
    ] as const) {
      const tool = toolWith((async () => Response.json(payload, { status: 201 })) as typeof fetch, "cm_payment_refund");
      const res = await tool.run({ ...REFUND, idempotencyKey: `refund-p1-8-${label.replaceAll(/[^a-z0-9]+/gi, "-")}` });
      assert.equal(res.isError, true, label);
      assert.equal(parse(res).outcome, "uncertain", label);
    }

    // High #7: contradicting body.status failed vs refund.status succeeded refuses cleanly.
    const conflictFailedTop = toolWith((async () =>
      Response.json({ refund: { id: "r1", status: "succeeded" }, status: "failed" }, { status: 201 })) as typeof fetch, "cm_payment_refund");
    const conflictFailedRes = await conflictFailedTop.run({ ...REFUND, idempotencyKey: "refund-conflict-failed" });
    assert.equal(conflictFailedRes.isError, true);
    assert.equal(parse(conflictFailedRes).outcome, "refused");
  });

  test("reconciliation resolve requires positive ok=true, resolved=true, resolutionStatus=resolved, and null nextDueAt", () => {
    const engine = engineClient(config, (async () => Response.json({})) as typeof fetch);
    const classify = (body: unknown, status = 200) =>
      classifyWriteAnswer(engine, "cm.payment.reconciliation_resolve", { status, body, governanceRequest: null }, "recon-key-1");

    const settled = classify({
      ok: true,
      operationId: "op_1",
      resolution: "confirm",
      state: "confirmed",
      resolutionStatus: "resolved",
      resolved: true,
      providerStatus: "COMPLETED",
      nextDueAt: null,
    });
    assert.equal(settled.isError, undefined);
    assert.equal(parse(settled).outcome, "applied");

    // Confirmed void operations legitimately pair resolution=confirm + state=confirmed + providerStatus=voided.
    const confirmedVoid = classify({
      ok: true,
      operationId: "op_void_1",
      resolution: "confirm",
      state: "confirmed",
      resolutionStatus: "resolved",
      resolved: true,
      providerStatus: "voided",
      nextDueAt: null,
    });
    assert.equal(confirmedVoid.isError, undefined);
    assert.equal(parse(confirmedVoid).outcome, "applied");

    // H2: resolved refund_or_void and mark_failed return state="refused" with resolved=true and must classify as applied.
    for (const [label, body] of [
      ["resolved refund_or_void", {
        ok: true,
        operationId: "op_2",
        resolution: "refund_or_void",
        state: "refused",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "REFUNDED",
        nextDueAt: null,
      }],
      ["resolved mark_failed", {
        ok: true,
        operationId: "op_3",
        resolution: "mark_failed",
        state: "refused",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "declined",
        nextDueAt: null,
      }],
    ] as const) {
      const res = classify(body);
      assert.equal(res.isError, undefined, label);
      assert.equal(parse(res).outcome, "applied", label);
    }

    for (const resolutionStatus of [
      "ownership_bound_pending",
      "provider_pending",
      "local_settlement_pending",
      "checkout_release_pending",
    ] as const) {
      const res = classify({
        ok: true,
        operationId: "op_1",
        provider: "paypal",
        resolution: "bind_candidate",
        state: "reconciling",
        resolutionStatus,
        resolved: false,
        providerStatus: "PENDING",
        nextDueAt: "2026-04-01T10:10:00.000Z",
        ...(resolutionStatus === "checkout_release_pending" ? { checkoutReleased: false } : {}),
      });
      assert.equal(res.isError, undefined, resolutionStatus);
      assert.equal(parse(res).outcome, "pending", resolutionStatus);
    }

    const providerFailed = classify({
      ok: true,
      operationId: "op_1",
      provider: "paypal",
      resolution: "bind_candidate",
      state: "needs_manual_resolution",
      resolutionStatus: "provider_failed",
      resolved: false,
      providerStatus: "FAILED",
      nextDueAt: null,
    });
    assert.equal(providerFailed.isError, true);
    assert.equal(parse(providerFailed).outcome, "refused");

    const reversalProviderFailed = classify({
      ok: true,
      operationId: "op_4",
      resolution: "refund_or_void",
      state: "needs_manual_resolution",
      resolutionStatus: "provider_failed",
      resolved: false,
      providerStatus: "FAILED",
      nextDueAt: null,
    });
    assert.equal(reversalProviderFailed.isError, true);
    assert.equal(parse(reversalProviderFailed).outcome, "refused");

    // Missing L1 contract fields (including omitted nextDueAt, providerStatus, resolution, or invalid state) never classify as applied.
    for (const [label, incomplete] of [
      ["missing resolutionStatus and resolved", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
      }],
      ["missing nextDueAt", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "COMPLETED",
      }],
      ["missing providerStatus", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        nextDueAt: null,
      }],
      ["missing resolution", {
        ok: true,
        operationId: "op_1",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "COMPLETED",
        nextDueAt: null,
      }],
      ["invalid state", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "bogus_state",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "COMPLETED",
        nextDueAt: null,
      }],
    ] as const) {
      const res = classify(incomplete);
      assert.equal(res.isError, true, label);
      assert.notEqual(parse(res).outcome, "applied", label);
      assert.equal(parse(res).outcome, "uncertain", label);
    }

    // P1-6: contradictory reconciliation responses (including exact v5 audit fixture) MUST fail closed with isError=true and never return applied or non-error pending.
    const contradictoryCases: [string, Record<string, unknown>][] = [
      ["v5 audit fixture (reconciling + resolved=true + pending + checkoutReleased=false)", {
        ok: true,
        operationId: "op_v5_1",
        resolution: "refund_or_void",
        state: "reconciling",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "pending",
        nextDueAt: null,
        checkoutReleased: false,
      }],
      ["resolved=true with non-null nextDueAt", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "COMPLETED",
        nextDueAt: "2026-04-01T10:15:00.000Z",
      }],
      ["resolved=true with state=reconciling", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "reconciling",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "COMPLETED",
        nextDueAt: null,
      }],
      ["resolved=true with state=unknown", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "unknown",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "COMPLETED",
        nextDueAt: null,
      }],
      ["resolved=true with state=sent", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "sent",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "COMPLETED",
        nextDueAt: null,
      }],
      ["resolved=true with state=pending", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "pending",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "COMPLETED",
        nextDueAt: null,
      }],
      ["resolved=true with confirm + refused state mismatch", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "refused",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "COMPLETED",
        nextDueAt: null,
      }],
      ["resolved=true with refund_or_void + confirmed state mismatch", {
        ok: true,
        operationId: "op_1",
        resolution: "refund_or_void",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "REFUNDED",
        nextDueAt: null,
      }],
      ["resolved=true with mark_failed + confirmed state mismatch", {
        ok: true,
        operationId: "op_1",
        resolution: "mark_failed",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "FAILED",
        nextDueAt: null,
      }],
      ["resolved=true with pending providerStatus", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "pending",
        nextDueAt: null,
      }],
      ["resolved=true with processing providerStatus", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "processing",
        nextDueAt: null,
      }],
      ["resolved=true with submitted_for_settlement providerStatus", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "submitted_for_settlement",
        nextDueAt: null,
      }],
      ["resolved=true with settling providerStatus", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "settling",
        nextDueAt: null,
      }],
      ["resolved=true with unknown providerStatus", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "unknown",
        nextDueAt: null,
      }],
      ["resolved=true with checkoutReleased=false", {
        ok: true,
        operationId: "op_1",
        resolution: "refund_or_void",
        state: "refused",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "REFUNDED",
        nextDueAt: null,
        checkoutReleased: false,
      }],
      ["resolved=false with resolutionStatus=resolved", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: false,
        providerStatus: "COMPLETED",
        nextDueAt: null,
      }],
      ["R2 bypass: resolved=true with providerStatus=created", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "created",
        nextDueAt: null,
      }],
      ["R2 bypass: resolved=true with providerStatus=saved", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "saved",
        nextDueAt: null,
      }],
      ["R2 bypass: resolved=true with providerStatus=approved", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "approved",
        nextDueAt: null,
      }],
      ["R2 bypass: resolved=true with providerStatus=payer_action_required", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "payer_action_required",
        nextDueAt: null,
      }],
      ["R2 bypass: resolved=true with providerStatus=requires_payment_method", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "requires_payment_method",
        nextDueAt: null,
      }],
      ["R2 bypass: resolved=true with providerStatus=null", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: null,
        nextDueAt: null,
      }],
      ["R2 bypass: resolved=true with state=confirmed and providerStatus=failed", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "failed",
        nextDueAt: null,
      }],
      ["R2 bypass: resolved=true with state=confirmed and providerStatus=declined", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "declined",
        nextDueAt: null,
      }],
      ["R2 bypass: resolved=true with state=confirmed and providerStatus=settlement_declined", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "settlement_declined",
        nextDueAt: null,
      }],
      ["R2 bypass: resolved=true with state=confirmed and providerStatus=gateway_rejected", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus: "gateway_rejected",
        nextDueAt: null,
      }],
      ["R2 bypass: checkout_release_pending with checkoutReleased=true", {
        ok: true,
        operationId: "op_1",
        resolution: "refund_or_void",
        state: "reconciling",
        resolutionStatus: "checkout_release_pending",
        resolved: false,
        providerStatus: "REFUNDED",
        nextDueAt: "2026-04-01T10:20:00.000Z",
        checkoutReleased: true,
      }],
      ["R2 bypass: provider_pending with terminal state=confirmed and nextDueAt=null", {
        ok: true,
        operationId: "op_1",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "provider_pending",
        resolved: false,
        providerStatus: "PENDING",
        nextDueAt: null,
      }],
      ["R2 bypass: ownership_bound_pending with nextDueAt=null", {
        ok: true,
        operationId: "op_1",
        resolution: "bind_candidate",
        state: "reconciling",
        resolutionStatus: "ownership_bound_pending",
        resolved: false,
        providerStatus: "PENDING",
        nextDueAt: null,
      }],
      ["R2 bypass: provider_failed with terminal state=refused", {
        ok: true,
        operationId: "op_4",
        resolution: "refund_or_void",
        state: "refused",
        resolutionStatus: "provider_failed",
        resolved: false,
        providerStatus: "FAILED",
        nextDueAt: null,
      }],
      ["R2 bypass: provider_failed with non-null nextDueAt", {
        ok: true,
        operationId: "op_4",
        resolution: "bind_candidate",
        state: "needs_manual_resolution",
        resolutionStatus: "provider_failed",
        resolved: false,
        providerStatus: "FAILED",
        nextDueAt: "2026-04-01T10:20:00.000Z",
      }],
      ["R2 bypass: local_settlement_pending with terminal state=confirmed", {
        ok: true,
        operationId: "op_5",
        resolution: "confirm",
        state: "confirmed",
        resolutionStatus: "local_settlement_pending",
        resolved: false,
        providerStatus: "COMPLETED",
        nextDueAt: "2026-04-01T10:20:00.000Z",
      }],
    ];
    for (const [label, body] of contradictoryCases) {
      const res = classify(body);
      assert.equal(res.isError, true, label);
      const parsed = parse(res);
      assert.equal(parsed.outcome, "uncertain", label);
      assert.match(String(parsed.message), /contradictory reconciliation response/, label);
    }

    // P1-10: canonical positive allowlist rejects all v6 probes and enforces operation-family narrowing identically to CLI.
    const v6Probes = [
      "cancelled",
      "canceled",
      "authorization_expired",
      "payment_failed",
      "requires_review",
      "pending",
      "submitted_for_settlement",
      "failed",
      "unknown_provider_status",
    ] as const;

    for (const providerStatus of v6Probes) {
      for (const [resolution, state] of [
        ["confirm", "confirmed"],
        ["bind_candidate", "confirmed"],
        ["refund_or_void", "refused"],
      ] as const) {
        const res = classify({
          ok: true,
          operationId: "op_v6",
          ...(resolution === "bind_candidate" ? { provider: "paypal" } : {}),
          resolution,
          state,
          resolutionStatus: "resolved",
          resolved: true,
          providerStatus,
          nextDueAt: null,
        });
        assert.equal(res.isError, true, `${resolution} rejects ${providerStatus}`);
        assert.equal(parse(res).outcome, "uncertain", `${resolution} rejects ${providerStatus}`);
      }
    }

    // mark_failed rejects non-terminal/unknown/settled probes, accepts explicit failure statuses (including not_found/absent).
    for (const providerStatus of ["requires_review", "pending", "submitted_for_settlement", "unknown_provider_status", "succeeded", "completed", "settled", "captured", "refunded"] as const) {
      const res = classify({
        ok: true,
        operationId: "op_v6_mf",
        resolution: "mark_failed",
        state: "refused",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus,
        nextDueAt: null,
      });
      assert.equal(res.isError, true, `mark_failed rejects ${providerStatus}`);
      assert.equal(parse(res).outcome, "uncertain", `mark_failed rejects ${providerStatus}`);
    }
    for (const providerStatus of ["failed", "declined", "authorization_expired", "payment_failed", "not_found", "absent"] as const) {
      const res = classify({
        ok: true,
        operationId: "op_v6_mf_ok",
        resolution: "mark_failed",
        state: "refused",
        resolutionStatus: "resolved",
        resolved: true,
        providerStatus,
        nextDueAt: null,
      });
      assert.equal(res.isError, undefined, `mark_failed accepts ${providerStatus}`);
      assert.equal(parse(res).outcome, "applied", `mark_failed accepts ${providerStatus}`);
    }

    // Operation-family narrowing when `operation` is present on resolve response.
    const operationChecks: [string, Record<string, unknown>, "applied" | "uncertain"][] = [
      ["capture confirm allows captured", { operation: "capture", resolution: "confirm", state: "confirmed", providerStatus: "captured" }, "applied"],
      ["order_capture confirm rejects authorized", { operation: "order_capture", resolution: "confirm", state: "confirmed", providerStatus: "authorized" }, "uncertain"],
      ["capture confirm rejects voided", { operation: "capture", resolution: "confirm", state: "confirmed", providerStatus: "voided" }, "uncertain"],
      ["capture mark_failed allows authorized", { operation: "capture", resolution: "mark_failed", state: "refused", providerStatus: "authorized" }, "applied"],
      ["capture mark_failed rejects paid", { operation: "capture", resolution: "mark_failed", state: "refused", providerStatus: "paid" }, "uncertain"],
      ["void confirm allows voided", { operation: "void", resolution: "confirm", state: "confirmed", providerStatus: "voided" }, "applied"],
      ["order_void confirm rejects paid", { operation: "order_void", resolution: "confirm", state: "confirmed", providerStatus: "paid" }, "uncertain"],
      ["void mark_failed allows authorized", { operation: "void", resolution: "mark_failed", state: "refused", providerStatus: "authorized" }, "applied"],
      ["void mark_failed rejects voided", { operation: "void", resolution: "mark_failed", state: "refused", providerStatus: "voided" }, "uncertain"],
      ["order_void mark_failed rejects cancelled", { operation: "order_void", resolution: "mark_failed", state: "refused", providerStatus: "cancelled" }, "uncertain"],
      ["void mark_failed rejects canceled", { operation: "void", resolution: "mark_failed", state: "refused", providerStatus: "canceled" }, "uncertain"],
      ["refund confirm allows refunded", { provider: "paypal", operation: "refund", resolution: "confirm", state: "confirmed", providerStatus: "refunded" }, "applied"],
      ["refund_poll confirm rejected even on refunded", { provider: "paypal", operation: "refund_poll", resolution: "confirm", state: "confirmed", providerStatus: "refunded" }, "uncertain"],
      ["refund_poll bind_candidate rejected", { provider: "paypal", operation: "refund_poll", resolution: "bind_candidate", state: "confirmed", providerStatus: "settled" }, "uncertain"],
      ["refund_poll mark_failed allows failed", { provider: "stripe", operation: "refund_poll", resolution: "mark_failed", state: "refused", providerStatus: "failed" }, "applied"],
      ["credit confirm rejected", { provider: "paypal", operation: "credit", resolution: "confirm", state: "confirmed", providerStatus: "settled" }, "uncertain"],
      ["credit bind_candidate rejected", { provider: "paypal", operation: "credit", resolution: "bind_candidate", state: "confirmed", providerStatus: "settled" }, "uncertain"],
      ["credit mark_failed allows failed", { provider: "paypal", operation: "credit", resolution: "mark_failed", state: "refused", providerStatus: "failed" }, "applied"],
      ["external_refund mark_failed rejects authorized", { provider: "paypal", operation: "external_refund", resolution: "mark_failed", state: "refused", providerStatus: "authorized" }, "uncertain"],
      ["external_refund stripe confirm rejected", { provider: "stripe", operation: "external_refund", resolution: "confirm", state: "confirmed", providerStatus: "refunded" }, "uncertain"],
      ["external_refund stripe mark_failed rejected", { provider: "stripe", operation: "external_refund", resolution: "mark_failed", state: "refused", providerStatus: "failed" }, "uncertain"],
      ["refund stripe confirm rejected", { provider: "stripe", operation: "refund", resolution: "confirm", state: "confirmed", providerStatus: "refunded" }, "uncertain"],
      ["refund mark_failed rejects paid", { provider: "paypal", operation: "refund", resolution: "mark_failed", state: "refused", providerStatus: "paid" }, "uncertain"],
      ["confirm confirm allows authorized", { operation: "confirm", resolution: "confirm", state: "confirmed", providerStatus: "authorized" }, "applied"],
      ["confirm refund_or_void allows refunded", { operation: "confirm", resolution: "refund_or_void", state: "refused", providerStatus: "refunded" }, "applied"],
      ["chargeMit confirm rejects authorized", { operation: "chargeMit", resolution: "confirm", state: "confirmed", providerStatus: "authorized" }, "uncertain"],
      ["chargeMit confirm allows paid", { operation: "chargeMit", resolution: "confirm", state: "confirmed", providerStatus: "paid" }, "applied"],
      ["payment refund_or_void rejected", { operation: "payment", resolution: "refund_or_void", state: "refused", providerStatus: "refunded" }, "uncertain"],
      ["authorize refund_or_void rejected", { operation: "authorize", resolution: "refund_or_void", state: "refused", providerStatus: "voided" }, "uncertain"],
      ["chargeMit refund_or_void rejected", { operation: "chargeMit", resolution: "refund_or_void", state: "refused", providerStatus: "refunded" }, "uncertain"],
      ["authorize mark_failed rejects authorized", { operation: "authorize", resolution: "mark_failed", state: "refused", providerStatus: "authorized" }, "uncertain"],
      ["payment mark_failed rejects paid", { operation: "payment", resolution: "mark_failed", state: "refused", providerStatus: "paid" }, "uncertain"],
      ["payment mark_failed allows authorization_expired", { operation: "payment", resolution: "mark_failed", state: "refused", providerStatus: "authorization_expired" }, "applied"],
      // High #8, Medium #9/#10, Low #11: unknown provider, missing provider on bind_candidate, and exact case on wire.
      ["unknown provider rejected", { provider: "mystery_psp", operation: "confirm", resolution: "confirm", state: "confirmed", providerStatus: "paid" }, "uncertain"],
      ["provider='unknown' rejected", { provider: "unknown", operation: "confirm", resolution: "confirm", state: "confirmed", providerStatus: "paid" }, "uncertain"],
      ["operation='unknown' rejected", { provider: "paypal", operation: "unknown", resolution: "confirm", state: "confirmed", providerStatus: "paid" }, "uncertain"],
      ["bind_candidate without provider rejected", { resolution: "bind_candidate", state: "confirmed", providerStatus: "refunded" }, "uncertain"],
      ["bind_candidate with stripe rejected", { provider: "stripe", resolution: "bind_candidate", state: "confirmed", providerStatus: "refunded" }, "uncertain"],
      ["Low #11: uppercase resolution CONFIRM rejected", { provider: "stripe", resolution: "CONFIRM", state: "confirmed", providerStatus: "paid" }, "uncertain"],
      ["Low #11: uppercase state CONFIRMED rejected", { provider: "stripe", resolution: "confirm", state: "CONFIRMED", providerStatus: "paid" }, "uncertain"],
      ["Low #11: uppercase resolutionStatus RESOLVED rejected", { provider: "stripe", resolution: "confirm", state: "confirmed", resolutionStatus: "RESOLVED", providerStatus: "paid" }, "uncertain"],
    ];
    for (const [label, fields, expected] of operationChecks) {
      const res = classify({
        ok: true,
        operationId: "op_family",
        resolutionStatus: "resolved",
        resolved: true,
        nextDueAt: null,
        ...fields,
      });
      assert.equal(parse(res).outcome, expected, label);
      assert.equal(res.isError, expected === "applied" ? undefined : true, label);
    }

    // Medium #9/#10: disallowed (provider, operation) and missing bind_candidate provider ALSO rejected when resolved=false!
    for (const [label, payload] of [
      ["resolved=false stripe refund confirm", {
        ok: true, operationId: "op_unres_1", provider: "stripe", operation: "refund", resolution: "confirm",
        state: "reconciling", resolutionStatus: "provider_pending", resolved: false, providerStatus: "pending", nextDueAt: "2026-04-01T10:15:00.000Z",
      }],
      ["resolved=false stripe external_refund mark_failed", {
        ok: true, operationId: "op_unres_2", provider: "stripe", operation: "external_refund", resolution: "mark_failed",
        state: "needs_manual_resolution", resolutionStatus: "provider_failed", resolved: false, providerStatus: "failed", nextDueAt: null,
      }],
      ["resolved=false bind_candidate missing provider", {
        ok: true, operationId: "op_unres_3", resolution: "bind_candidate",
        state: "reconciling", resolutionStatus: "ownership_bound_pending", resolved: false, providerStatus: "pending", nextDueAt: "2026-04-01T10:15:00.000Z",
      }],
      ["resolved=false unknown provider", {
        ok: true, operationId: "op_unres_4", provider: "mystery_psp", resolution: "confirm",
        state: "reconciling", resolutionStatus: "provider_pending", resolved: false, providerStatus: "pending", nextDueAt: "2026-04-01T10:15:00.000Z",
      }],
    ] as const) {
      const res = classify(payload);
      assert.equal(res.isError, true, label);
      assert.equal(parse(res).outcome, "uncertain", label);
    }
  });

  test("reconciliation resolve matches 100% of shared src/payments/reconciliation-contract.fixtures.json across direct classifier and writeTool HTTP path (P1-16)", async (t) => {
    const repoRootPkg = fileURLToPath(new URL("../../../package.json", import.meta.url));
    const fixturePath = fileURLToPath(new URL("../../../src/payments/reconciliation-contract.fixtures.json", import.meta.url));
    if (!existsSync(fixturePath)) {
      if (!existsSync(repoRootPkg)) {
        t.skip("shared monorepo fixtures not present in standalone package environment");
        return;
      }
      assert.fail(`shared reconciliation contract fixtures missing at ${fixturePath}`);
    }

    const fixtures = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      resolveResponseCases: {
        id: string;
        description: string;
        expectValid: boolean;
        envelopeError?: boolean;
        request?: { operationId?: string; resolution?: string };
        payload: Record<string, unknown> & { operationId?: string; resolution?: string; resolved: boolean; resolutionStatus: string };
      }[];
    };

    const knownResolutions = new Set(["confirm", "refund_or_void", "bind_candidate", "mark_failed"]);
    const reconManifest = {
      version: "2026-10",
      writes: [
        {
          tool: "cm_payment_reconciliation_resolve",
          action: "cm.payment.reconciliation_resolve",
          summary: "Resolve reconciliation item",
          inputSchema: {
            type: "object",
            properties: {
              operationId: { type: "string" },
              resolution: { type: "string", enum: ["confirm", "refund_or_void", "bind_candidate", "mark_failed"] },
              providerReferenceId: { type: "string" },
              reason: { type: "string" },
            },
            required: ["operationId", "resolution", "reason"],
          },
          http: { method: "POST", path: "/admin/v1/orgs/{orgId}/payments/reconciliation/{operationId}/resolve" },
          agent_outcome: "is proposed: it waits for a person to approve it",
          moves_money: true,
        },
      ],
      reads: [],
    };

    const engine = engineClient(config, (async () => Response.json({})) as typeof fetch);
    assert.ok(fixtures.resolveResponseCases.length >= 75, "expected full shared resolveResponseCases corpus");
    const seenIds = new Set<string>();
    for (const tc of fixtures.resolveResponseCases) {
      assert.equal(seenIds.has(tc.id), false, `duplicate resolveResponseCases id: ${tc.id}`);
      seenIds.add(tc.id);
      const reqContext = tc.request ? { operationId: tc.request.operationId, resolution: tc.request.resolution } : undefined;
      const reqOperationId = tc.request?.operationId ?? (typeof tc.payload.operationId === "string" ? tc.payload.operationId : "op_1");
      const reqResolution = tc.request?.resolution
        ?? (typeof tc.payload.resolution === "string" && knownResolutions.has(tc.payload.resolution)
          ? tc.payload.resolution
          : "confirm");

      const directRes = classifyWriteAnswer(
        engine,
        "cm.payment.reconciliation_resolve",
        { status: 200, body: tc.payload, governanceRequest: null },
        `fixture-${tc.id}`,
        reqContext,
      );
      const reconTool = buildTools(
        reconManifest,
        engineClient(config, (async () => Response.json(tc.payload, { status: 200 })) as typeof fetch),
      ).byName.get("cm_payment_reconciliation_resolve")!;
      const toolRes = await reconTool.run({
        operationId: reqOperationId,
        resolution: reqResolution,
        reason: "fixture verification",
        idempotencyKey: `fixture-tool-${tc.id}`,
      });

      for (const [mode, res] of [["classifyWriteAnswer", directRes], ["writeTool", toolRes]] as const) {
        const parsed = parse(res);
        if (tc.expectValid && tc.payload.resolved === true) {
          assert.equal(res.isError, undefined, `${tc.id} (${mode}): ${tc.description}`);
          assert.equal(parsed.outcome, "applied", `${tc.id} (${mode}): ${tc.description}`);
        } else if (tc.expectValid && tc.payload.resolved === false) {
          assert.notEqual(parsed.outcome, "applied", `${tc.id} (${mode}): ${tc.description}`);
          assert.notEqual(parsed.outcome, "uncertain", `${tc.id} (${mode}): ${tc.description}`);
          if (tc.payload.resolutionStatus === "provider_failed") {
            assert.equal(res.isError, true, `${tc.id} (${mode}): ${tc.description}`);
            assert.equal(parsed.outcome, "refused", `${tc.id} (${mode}): ${tc.description}`);
          } else {
            assert.equal(res.isError, undefined, `${tc.id} (${mode}): ${tc.description}`);
            assert.equal(parsed.outcome, "pending", `${tc.id} (${mode}): ${tc.description}`);
          }
        } else if (tc.envelopeError) {
          assert.equal(res.isError, true, `${tc.id} (${mode}) envelope error must fail closed`);
          assert.equal(parsed.outcome, "refused", `${tc.id} (${mode}) envelope error must classify as refused`);
          assert.notEqual(parsed.outcome, "applied", `${tc.id} (${mode}) must never classify as applied`);
        } else {
          assert.equal(res.isError, true, `${tc.id} (${mode}: ${tc.description}) must fail closed`);
          assert.equal(parsed.outcome, "uncertain", `${tc.id} (${mode}: ${tc.description}) must classify as uncertain`);
          assert.notEqual(parsed.outcome, "applied", `${tc.id} (${mode}: ${tc.description}) must never classify as applied`);
        }
      }
    }
  });

  test("capture, void, refund, and order cancel enforce action-specific positive proof and reject opposite financial outcomes", async () => {
    const engine = engineClient(config, (async () => Response.json({})) as typeof fetch);
    const runAction = (action: string, body: unknown) =>
      classifyWriteAnswer(engine, action, { status: 200, body, governanceRequest: null }, `k-${action}`);

    // Capture accepts ONLY paid, partially_paid, captured with resource identity.
    for (const action of ["cm.orders.capture", "cm.payment.capture"] as const) {
      assert.equal(parse(runAction(action, { order: { id: "ord_1", status: "open", financialStatus: "paid" } })).outcome, "applied");
      assert.equal(parse(runAction(action, { order: { id: "ord_1", status: "open", financialStatus: "partially_paid" } })).outcome, "applied");
      assert.equal(parse(runAction(action, { payment: { id: "pay_1", status: "captured" } })).outcome, "applied");
      assert.equal(parse(runAction(action, { order: { id: "ord_1", status: "open", financialStatus: "pending" } })).outcome, "pending");

      for (const [label, bad] of [
        ["v5 probe: payment voided", { payment: { id: "pay_1", status: "voided" } }],
        ["order voided", { order: { id: "ord_1", status: "cancelled", financialStatus: "voided" } }],
        ["order refunded", { order: { id: "ord_1", status: "open", financialStatus: "refunded" } }],
        ["order partially_refunded", { order: { id: "ord_1", status: "open", financialStatus: "partially_refunded" } }],
        ["order authorized", { order: { id: "ord_1", status: "open", financialStatus: "authorized" } }],
        ["payment declined", { payment: { id: "pay_1", status: "declined" } }],
        ["payment failed", { payment: { id: "pay_1", status: "failed" } }],
        ["payment succeeded without capture status", { payment: { id: "pay_1", status: "succeeded" } }],
        ["capture null with empty order", { capture: null, order: {} }],
        ["order missing id", { order: { status: "open", financialStatus: "paid" } }],
        ["top-level status paid without resource id", { status: "paid" }],
        ["contradictory order voided with captured payment", { payment: { id: "pay_1", status: "captured" }, order: { id: "ord_1", financialStatus: "voided" } }],
      ] as const) {
        const res = runAction(action, bad);
        assert.equal(res.isError, true, `${action} ${label}`);
        assert.notEqual(parse(res).outcome, "applied", `${action} ${label}`);
      }
    }

    // Void accepts ONLY voided with resource identity.
    for (const action of ["cm.orders.void", "cm.payment.void"] as const) {
      assert.equal(parse(runAction(action, { order: { id: "ord_1", status: "cancelled", financialStatus: "voided" } })).outcome, "applied");
      assert.equal(parse(runAction(action, { payment: { id: "pay_1", status: "voided" } })).outcome, "applied");
      assert.equal(parse(runAction(action, { order: { id: "ord_1", status: "open", financialStatus: "pending" } })).outcome, "pending");

      for (const [label, bad] of [
        ["v5 probe: payment captured", { payment: { id: "pay_1", status: "captured" } }],
        ["payment paid", { payment: { id: "pay_1", status: "paid" } }],
        ["order paid", { order: { id: "ord_1", status: "open", financialStatus: "paid" } }],
        ["order partially_paid", { order: { id: "ord_1", status: "open", financialStatus: "partially_paid" } }],
        ["order authorized", { order: { id: "ord_1", status: "open", financialStatus: "authorized" } }],
        ["order refunded", { order: { id: "ord_1", status: "open", financialStatus: "refunded" } }],
        ["payment failed", { payment: { id: "pay_1", status: "failed" } }],
        ["order missing id", { order: { status: "cancelled", financialStatus: "voided" } }],
        ["top-level status voided without resource id", { status: "voided" }],
      ] as const) {
        const res = runAction(action, bad);
        assert.equal(res.isError, true, `${action} ${label}`);
        assert.notEqual(parse(res).outcome, "applied", `${action} ${label}`);
      }
    }

    // Refund accepts ONLY succeeded with refund resource identity.
    for (const [label, bad] of [
      ["v5 probe: refund paid", { refund: { id: "rf_1", status: "paid" } }],
      ["refund captured", { refund: { id: "rf_1", status: "captured" } }],
      ["refund authorized", { refund: { id: "rf_1", status: "authorized" } }],
      ["refund voided", { refund: { id: "rf_1", status: "voided" } }],
      ["refund settled", { refund: { id: "rf_1", status: "settled" } }],
      ["refund failed", { refund: { id: "rf_1", status: "failed" } }],
      ["refund cancelled", { refund: { id: "rf_1", status: "cancelled" } }],
      ["order refunded without refund entity", { order: { id: "ord_1", financialStatus: "refunded" } }],
      ["top-level status succeeded without refund id", { status: "succeeded" }],
    ] as const) {
      const res = runAction("cm.payment.refund", bad);
      assert.equal(res.isError, true, `refund ${label}`);
      assert.notEqual(parse(res).outcome, "applied", `refund ${label}`);
    }

    assert.equal(parse(runAction("cm.order.cancel", { order: { id: "ord_1", status: "cancelled", financialStatus: "voided" } })).outcome, "applied");
    assert.equal(parse(runAction("cm.order.cancel", { order: null })).outcome, "uncertain");
    assert.equal(parse(runAction("cm.order.cancel", { order: { id: "ord_1", status: "open" } })).outcome, "uncertain");

    // P1-9: cm.order.collect_balance requires positive outcome="paid" AND positive schedule proof (all 8 v6 cases).
    assert.equal(
      parse(runAction("cm.order.collect_balance", {
        outcome: "paid",
        schedule: { id: "sch_1", status: "paid" },
        order: { id: "ord_1", status: "open", financialStatus: "paid" },
      })).outcome,
      "applied",
    );
    assert.equal(
      parse(runAction("cm.order.collect_balance", {
        outcome: "paid",
        schedule: { id: "sch_2", status: "paid" },
        order: { id: "ord_1", status: "open", financialStatus: "partially_paid" },
      })).outcome,
      "applied",
    );
    assert.equal(
      parse(runAction("cm.order.collect_balance", {
        outcome: "processing",
        schedule: { id: "sch_1", status: "pending" },
        order: { id: "ord_1", status: "open", financialStatus: "partially_paid" },
      })).outcome,
      "pending",
    );
    assert.equal(
      parse(runAction("cm.order.collect_balance", {
        outcome: "requires_action",
        schedule: { id: "sch_1", status: "pending" },
        order: { id: "ord_1", status: "open", financialStatus: "partially_paid" },
        paymentUrl: "https://checkout.stripe.com/c/pay/cs_test_123",
      })).outcome,
      "pending",
    );
    const declinedBalance = runAction("cm.order.collect_balance", {
      outcome: "declined",
      schedule: { id: "sch_1", status: "overdue" },
      order: { id: "ord_1", status: "open", financialStatus: "partially_paid" },
    });
    assert.equal(declinedBalance.isError, true);
    assert.equal(parse(declinedBalance).outcome, "refused");

    for (const [label, badBalance] of [
      ["missing outcome + unpaid order", { order: { id: "ord_1", status: "open", financialStatus: "unpaid" } }],
      ["voided outcome + voided order", { outcome: "voided", order: { id: "ord_1", status: "cancelled", financialStatus: "voided" } }],
      ["paid outcome + unpaid order without paid schedule proof", { outcome: "paid", order: { id: "ord_1", status: "open", financialStatus: "unpaid" } }],
      ["paid outcome + paid order without schedule object", { outcome: "paid", order: { id: "ord_1", status: "open", financialStatus: "paid" } }],
      ["paid outcome + schedule missing id", { outcome: "paid", schedule: { status: "paid" }, order: { id: "ord_1", status: "open", financialStatus: "paid" } }],
      ["paid outcome + pending schedule status", { outcome: "paid", schedule: { id: "sch_1", status: "pending" }, order: { id: "ord_1", status: "open", financialStatus: "paid" } }],
      ["paid outcome + paid schedule + unpaid order contradiction", { outcome: "paid", schedule: { id: "sch_1", status: "paid" }, order: { id: "ord_1", status: "open", financialStatus: "unpaid" } }],
    ] as const) {
      const res = runAction("cm.order.collect_balance", badBalance);
      assert.equal(res.isError, true, label);
      assert.equal(parse(res).outcome, "uncertain", label);
    }

    // P1-15: direct MCP cm.order.collect_balance binds success to requested scheduleId and rejects wrong/contradictory schedules.
    const ORDER_ID = "00000000-0000-4000-8000-000000000201";
    const REQ_SCHED = "00000000-0000-4000-8000-000000000301";
    const OTHER_SCHED = "00000000-0000-4000-8000-000000000302";

    assert.equal(
      parse(classifyWriteAnswer(
        engine,
        "cm.order.collect_balance",
        {
          status: 200,
          body: { outcome: "paid", schedule: { id: REQ_SCHED, status: "paid" }, order: { id: ORDER_ID, status: "open", financialStatus: "paid" } },
          governanceRequest: null,
        },
        "bal-match-1",
        { scheduleId: REQ_SCHED },
      )).outcome,
      "applied",
    );

    const wrongDirect = classifyWriteAnswer(
      engine,
      "cm.order.collect_balance",
      {
        status: 200,
        body: { outcome: "paid", schedule: { id: OTHER_SCHED, status: "paid" }, order: { id: ORDER_ID, status: "open", financialStatus: "paid" } },
        governanceRequest: null,
      },
      "bal-wrong-1",
      { scheduleId: REQ_SCHED },
    );
    assert.equal(wrongDirect.isError, true);
    assert.equal(parse(wrongDirect).outcome, "uncertain");

    // Through real cm_order_collect_balance writeTool: matching -> applied, wrong scheduleId -> uncertain, contradictory -> uncertain.
    const collectToolMatch = toolWith(
      (async () => Response.json({
        outcome: "paid",
        schedule: { id: REQ_SCHED, status: "paid" },
        order: { id: ORDER_ID, status: "open", financialStatus: "paid" },
      }, { status: 200 })) as typeof fetch,
      "cm_order_collect_balance",
    );
    assert.equal(
      parse(await collectToolMatch.run({ idOrNumber: ORDER_ID, scheduleId: REQ_SCHED, idempotencyKey: "bal-tool-ok" })).outcome,
      "applied",
    );

    const collectToolWrong = toolWith(
      (async () => Response.json({
        outcome: "paid",
        schedule: { id: OTHER_SCHED, status: "paid" },
        order: { id: ORDER_ID, status: "open", financialStatus: "paid" },
      }, { status: 200 })) as typeof fetch,
      "cm_order_collect_balance",
    );
    const wrongToolRes = await collectToolWrong.run({ idOrNumber: ORDER_ID, scheduleId: REQ_SCHED, idempotencyKey: "bal-tool-wrong" });
    assert.equal(wrongToolRes.isError, true);
    assert.equal(parse(wrongToolRes).outcome, "uncertain");

    for (const [label, badScheduleBody, reqCtx] of [
      ["contradictory schedule vs paymentSchedule IDs", {
        outcome: "paid",
        schedule: { id: REQ_SCHED, status: "paid" },
        paymentSchedule: { id: OTHER_SCHED, status: "paid" },
        order: { id: ORDER_ID, status: "open", financialStatus: "paid" },
      }, { scheduleId: REQ_SCHED }],
      ["contradictory schedule vs paymentSchedule statuses", {
        outcome: "paid",
        schedule: { id: REQ_SCHED, status: "paid" },
        paymentSchedule: { id: REQ_SCHED, status: "pending" },
        order: { id: ORDER_ID, status: "open", financialStatus: "paid" },
      }, { scheduleId: REQ_SCHED }],
      ["contradictory schedule.id vs schedule.scheduleId", {
        outcome: "paid",
        schedule: { id: REQ_SCHED, scheduleId: OTHER_SCHED, status: "paid" },
        order: { id: ORDER_ID, status: "open", financialStatus: "paid" },
      }, { scheduleId: REQ_SCHED }],
      ["contradictory top-level scheduleId vs schedule.id", {
        outcome: "paid",
        scheduleId: OTHER_SCHED,
        schedule: { id: REQ_SCHED, status: "paid" },
        order: { id: ORDER_ID, status: "open", financialStatus: "paid" },
      }, { scheduleId: REQ_SCHED }],
      ["schedule vs schedules status conflict", {
        outcome: "paid",
        schedule: { id: REQ_SCHED, status: "paid" },
        schedules: [{ id: REQ_SCHED, status: "pending" }],
        order: { id: ORDER_ID, status: "open", financialStatus: "paid" },
      }, { scheduleId: REQ_SCHED }],
      ["multi-schedule where requested schedule is missing", {
        outcome: "paid",
        schedules: [{ id: OTHER_SCHED, status: "paid" }],
        order: { id: ORDER_ID, status: "open", financialStatus: "paid" },
      }, { scheduleId: REQ_SCHED }],
      ["multi-schedule where requested schedule is pending while another is paid", {
        outcome: "paid",
        schedules: [
          { id: REQ_SCHED, status: "pending" },
          { id: OTHER_SCHED, status: "paid" },
        ],
        order: { id: ORDER_ID, status: "open", financialStatus: "partially_paid" },
      }, { scheduleId: REQ_SCHED }],
      ["ambiguous multi-schedule without requested scheduleId", {
        outcome: "paid",
        schedules: [
          { id: REQ_SCHED, status: "paid" },
          { id: OTHER_SCHED, status: "pending" },
        ],
        order: { id: ORDER_ID, status: "open", financialStatus: "partially_paid" },
      }, undefined],
    ] as const) {
      const res = classifyWriteAnswer(
        engine,
        "cm.order.collect_balance",
        { status: 200, body: badScheduleBody, governanceRequest: null },
        "bal-contra",
        reqCtx,
      );
      assert.equal(res.isError, true, label);
      assert.equal(parse(res).outcome, "uncertain", label);
    }

    // Multi-schedule response where requested schedule IS unambiguously paid -> applied.
    assert.equal(
      parse(classifyWriteAnswer(
        engine,
        "cm.order.collect_balance",
        {
          status: 200,
          body: {
            outcome: "paid",
            schedules: [
              { id: REQ_SCHED, status: "paid" },
              { id: OTHER_SCHED, status: "pending" },
            ],
            order: { id: ORDER_ID, status: "open", financialStatus: "partially_paid" },
          },
          governanceRequest: null,
        },
        "bal-multi-ok",
        { scheduleId: REQ_SCHED },
      )).outcome,
      "applied",
    );

    // L1 / R2-M3: bare { ok: true } or { ok: true, order: {} } on financial writes never classifies as applied.
    for (const action of ["cm.payment.refund", "cm.orders.capture", "cm.orders.void", "cm.order.collect_balance", "cm.order.cancel"] as const) {
      for (const payload of [{ ok: true }, { ok: true, order: {} }]) {
        const res = runAction(action, payload);
        assert.equal(res.isError, true, `${action} ${JSON.stringify(payload)}`);
        assert.equal(parse(res).outcome, "uncertain", `${action} ${JSON.stringify(payload)}`);
      }
    }
  });

  test("commerce_approval_status reports pending (never applied) when an executed approval yields a pending financial result", async () => {
    const approvalId = "00000000-0000-4000-8000-000000000123";
    const baseApproval = {
      id: approvalId,
      action: "cm.payment.refund",
      status: "executed",
      level: 2,
      reason: "moves money",
      approverId: "owner-1",
      decisionNote: "approved",
      decidedAt: "2026-04-01T10:00:00.000Z",
      expiresAt: "2026-04-02T10:00:00.000Z",
    };

    const pendingCases: [string, Record<string, unknown>][] = [
      ["nested pending refund in outcome.detail.body", {
        approval: {
          ...baseApproval,
          outcome: { ok: true, detail: { status: 201, body: { refund: { id: "rf_1", status: "pending" }, order: { id: "ord_1" } } } },
        },
      }],
      ["HTTP 202 in outcome.detail", {
        approval: {
          ...baseApproval,
          outcome: { ok: true, detail: { status: 202, body: { status: "processing" } } },
        },
      }],
      ["pending_provider status in outcome", {
        approval: {
          ...baseApproval,
          outcome: { ok: true, status: "pending_provider" },
        },
      }],
      ["resolved: false reconciliation result in outcome", {
        approval: {
          ...baseApproval,
          action: "cm.payment.reconciliation_resolve",
          outcome: {
            ok: true,
            operationId: "op_1",
            provider: "paypal",
            resolution: "bind_candidate",
            state: "reconciling",
            resolutionStatus: "ownership_bound_pending",
            resolved: false,
            providerStatus: "PENDING",
            nextDueAt: "2026-04-01T10:15:00.000Z",
          },
        },
      }],
      ["top-level result with pending refund", {
        approval: { ...baseApproval, outcome: { ok: true } },
        result: { status: 201, body: { refund: { id: "rf_2", status: "pending" }, order: { id: "ord_1" } } },
      }],
    ];

    for (const [label, responseBody] of pendingCases) {
      const tool = toolWith((async () => Response.json(responseBody, { status: 200 })) as typeof fetch, "commerce_approval_status");
      const res = await tool.run({ id: approvalId });
      assert.equal(res.isError, undefined, label);
      const parsed = parse(res);
      assert.equal(parsed.outcome, "pending", label);
      assert.equal(parsed.status, "executed", label);
      assert.match(String(parsed.next), /pending/i, label);
    }

    // Refused and uncertain executed approval outcomes never claim applied.
    for (const [label, responseBody, expected] of [
      ["nested failed refund", {
        approval: { ...baseApproval, outcome: { ok: true, detail: { status: 201, body: { refund: { id: "rf_3", status: "failed" } } } } },
      }, "refused"],
      ["outcome ok: false", {
        approval: { ...baseApproval, outcome: { ok: false, error: "declined" } },
      }, "refused"],
      ["outcome unknown: true", {
        approval: { ...baseApproval, outcome: { unknown: true, reason: "timeout" } },
      }, "uncertain"],
      ["missing outcome", {
        approval: { ...baseApproval, outcome: null },
      }, "uncertain"],
      ["null refund in detail body", {
        approval: { ...baseApproval, outcome: { ok: true, detail: { status: 200, body: { refund: null, order: {} } } } },
      }, "uncertain"],
    ] as const) {
      const tool = toolWith((async () => Response.json(responseBody, { status: 200 })) as typeof fetch, "commerce_approval_status");
      const parsed = parse(await tool.run({ id: approvalId }));
      assert.notEqual(parsed.outcome, "applied", label);
      assert.equal(parsed.outcome, expected, label);
    }

    // H3: bare { ok: true } on money-moving approvals never returns applied; non-money actions still do.
    for (const action of [
      "cm.payment.refund",
      "cm.payment.reconciliation_resolve",
      "cm.orders.capture",
      "cm.orders.void",
      "cm.order.collect_balance",
    ] as const) {
      const tool = toolWith((async () =>
        Response.json({ approval: { ...baseApproval, action, outcome: { ok: true } } }, { status: 200 })) as typeof fetch, "commerce_approval_status");
      const parsed = parse(await tool.run({ id: approvalId }));
      assert.equal(parsed.outcome, "uncertain", `bare ok:true on ${action}`);
      assert.match(String(parsed.next), /inspect/i, `bare ok:true next on ${action}`);
    }

    const nonMoneyBareOk = toolWith((async () =>
      Response.json({ approval: { ...baseApproval, action: "cm.price.set", outcome: { ok: true } } }, { status: 200 })) as typeof fetch, "commerce_approval_status");
    assert.equal(parse(await nonMoneyBareOk.run({ id: approvalId })).outcome, "applied");

    // P1-5 & P1-6 end-to-end: pipe REAL executor payloads through REAL viewOf() from src/governance/http.ts into commerce_approval_status.
    const makeOrder = (overrides: Partial<OrderRow>): OrderRow => ({
      id: "00000000-0000-4000-8000-000000009999",
      number: 1042,
      status: "open",
      financialStatus: "paid",
      fulfillmentStatus: "unfulfilled",
      tags: ["vip"],
      note: "private note",
      cancelledAt: null,
      cancelReason: null,
      version: 2,
      ...overrides,
    } as OrderRow);

    const viewFromExecutor = (
      action: GovRequest["action"],
      detail: { status: number; body: unknown },
      params: GovRequest["params"] = {},
    ) =>
      viewOf({
        id: approvalId,
        orgId: ORG,
        action,
        params,
        paramsSha256: "0".repeat(64),
        movesMoney: true,
        level: 2,
        reason: "moves money",
        requester: { id: "agent-1", kind: "agent", role: "agent", display: "Ops Bot", orgId: ORG },
        idempotencyKey: `idem-${action}`,
        status: "executed",
        executor: "commerce",
        approval: "person",
        approverId: "owner-1",
        decisionNote: "approved",
        decidedAt: new Date("2026-04-01T10:00:00.000Z"),
        outcome: { ok: true, detail },
        createdAt: new Date("2026-04-01T09:59:00.000Z"),
        expiresAt: new Date("2026-04-02T09:59:00.000Z"),
        claimedAt: null,
        firstRunAt: new Date("2026-04-01T10:00:00.000Z"),
        baseRequestId: null,
      });

    const realExecutorCases: [string, GovRequest["action"], { status: number; body: unknown }, "applied" | "pending" | "refused" | "uncertain", boolean?][] = [
      // Real cm.orders.capture -> { order: orderBrief(order) }
      ["real capture orderBrief paid", "cm.orders.capture", { status: 200, body: { order: orderBrief(makeOrder({ financialStatus: "paid" })) } }, "applied"],
      ["real capture orderBrief partially_paid", "cm.orders.capture", { status: 200, body: { order: orderBrief(makeOrder({ financialStatus: "partially_paid" })) } }, "applied"],
      ["real capture orderBrief still authorized (rejected)", "cm.orders.capture", { status: 200, body: { order: orderBrief(makeOrder({ financialStatus: "authorized" })) } }, "uncertain"],
      ["real capture orderBrief voided (rejected)", "cm.orders.capture", { status: 200, body: { order: orderBrief(makeOrder({ financialStatus: "voided", status: "cancelled" })) } }, "uncertain"],
      ["real capture orderBrief pending", "cm.orders.capture", { status: 200, body: { order: orderBrief(makeOrder({ financialStatus: "pending" })) } }, "pending"],
      ["real capture order missing id (rejected)", "cm.orders.capture", { status: 200, body: { order: { financialStatus: "paid" } } }, "uncertain"],
      // Real cm.orders.void -> { order: orderBrief(order) }
      ["real void orderBrief voided", "cm.orders.void", { status: 200, body: { order: orderBrief(makeOrder({ financialStatus: "voided", status: "cancelled" })) } }, "applied"],
      ["real void orderBrief paid (rejected)", "cm.orders.void", { status: 200, body: { order: orderBrief(makeOrder({ financialStatus: "paid" })) } }, "uncertain"],
      ["real void orderBrief authorized (rejected)", "cm.orders.void", { status: 200, body: { order: orderBrief(makeOrder({ financialStatus: "authorized" })) } }, "uncertain"],
      ["real void orderBrief refunded (rejected)", "cm.orders.void", { status: 200, body: { order: orderBrief(makeOrder({ financialStatus: "refunded" })) } }, "uncertain"],
      // Real cm.payment.refund -> single-leg & multi-leg shapes
      ["real refund single-leg succeeded", "cm.payment.refund", {
        status: 201,
        body: {
          refund: { id: "re_1", status: "succeeded", legs: [{ refundId: "rf_1", provider: "stripe", status: "succeeded", amountMinor: "500" }] },
          legs: [{ refundId: "rf_1", provider: "stripe", status: "succeeded", amountMinor: "500" }],
          order: { id: "00000000-0000-4000-8000-000000009999", number: 1042 },
        },
      }, "applied"],
      ["real refund multi-leg with pending leg", "cm.payment.refund", {
        status: 201,
        body: {
          refund: { id: "re_2", status: "pending" },
          legs: [
            { refundId: "rf_1", provider: "gift_card", status: "succeeded", amountMinor: "200" },
            { refundId: "rf_2", provider: "paypal", status: "pending", amountMinor: "300" },
          ],
          order: { id: "00000000-0000-4000-8000-000000009999", number: 1042 },
        },
      }, "pending"],
      ["real refund multi-leg with failed leg", "cm.payment.refund", {
        status: 201,
        body: {
          refund: { id: "re_3", status: "failed" },
          legs: [
            { refundId: "rf_1", provider: "gift_card", status: "succeeded", amountMinor: "200" },
            { refundId: "rf_2", provider: "stripe", status: "failed", amountMinor: "300" },
          ],
        },
      }, "refused"],
      ["real refund with paid status (rejected)", "cm.payment.refund", {
        status: 201,
        body: { refund: { id: "re_4", status: "paid" } },
      }, "uncertain"],
      ["real refund null with order paid (rejected)", "cm.payment.refund", {
        status: 200,
        body: { refund: null, order: orderBrief(makeOrder({ financialStatus: "paid" })) },
      }, "uncertain"],
      // P1-8: missing declared refundId and duplicated refundId legs through real viewOf + redactPersonal.
      ["real refund P1-8 missing declared leg r2", "cm.payment.refund", {
        status: 201,
        body: {
          refund: {
            id: "r1",
            status: "succeeded",
            refundIds: ["r1", "r2"],
            legs: [{ refundId: "r1", provider: "gift_card", status: "succeeded", amountMinor: "500" }],
          },
        },
      }, "pending"],
      ["real refund P1-8 duplicated r1 leg with r2 missing", "cm.payment.refund", {
        status: 201,
        body: {
          refund: {
            id: "r1",
            status: "succeeded",
            refundIds: ["r1", "r2"],
            legs: [
              { refundId: "r1", provider: "gift_card", status: "succeeded", amountMinor: "500" },
              { refundId: "r1", provider: "gift_card", status: "succeeded", amountMinor: "500" },
            ],
          },
        },
      }, "uncertain"],
      ["real refund P1-8 complete matching r1 + r2 legs", "cm.payment.refund", {
        status: 201,
        body: {
          refund: {
            id: "r1",
            status: "succeeded",
            refundIds: ["r1", "r2"],
            legs: [
              { refundId: "r1", provider: "gift_card", status: "succeeded", amountMinor: "500" },
              { refundId: "r2", provider: "stripe", status: "succeeded", amountMinor: "1000" },
            ],
          },
        },
      }, "applied"],
      // Real cm.payment.reconciliation_resolve -> coherent & contradictory shapes
      ["real recon confirm resolved", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: {
          ok: true,
          operationId: "op_1",
          provider: "paypal",
          resolution: "confirm",
          state: "confirmed",
          resolutionStatus: "resolved",
          resolved: true,
          providerStatus: "COMPLETED",
          nextDueAt: null,
          providerReferenceId: "CAP-1",
          resolvedBy: "person:owner-1",
          resolvedAt: "2026-04-01T10:05:00.000Z",
        },
      }, "applied"],
      ["real recon refund_or_void resolved", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: {
          ok: true,
          operationId: "op_2",
          provider: "paypal",
          resolution: "refund_or_void",
          state: "refused",
          resolutionStatus: "resolved",
          resolved: true,
          providerStatus: "REFUNDED",
          nextDueAt: null,
          providerReferenceId: "REF-2",
          resolvedBy: "person:owner-1",
          resolvedAt: "2026-04-01T10:05:00.000Z",
          checkoutReleased: true,
        },
      }, "applied"],
      ["real recon ownership_bound_pending", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: {
          ok: true,
          operationId: "op_3",
          provider: "braintree",
          resolution: "bind_candidate",
          state: "reconciling",
          resolutionStatus: "ownership_bound_pending",
          resolved: false,
          providerStatus: "pending",
          nextDueAt: "2026-04-01T10:15:00.000Z",
          providerReferenceId: "bt_ref_1",
          resolvedBy: "person:owner-1",
          resolvedAt: "2026-04-01T10:05:00.000Z",
        },
      }, "pending"],
      ["real recon checkout_release_pending", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: {
          ok: true,
          operationId: "op_4",
          provider: "paypal",
          resolution: "refund_or_void",
          state: "reconciling",
          resolutionStatus: "checkout_release_pending",
          resolved: false,
          providerStatus: "succeeded",
          nextDueAt: "2026-04-01T10:20:00.000Z",
          providerReferenceId: "REF-4",
          resolvedBy: "person:owner-1",
          resolvedAt: "2026-04-01T10:05:00.000Z",
          checkoutReleased: false,
        },
      }, "pending"],
      ["real recon provider_failed", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: {
          ok: true,
          operationId: "op_5",
          provider: "paypal",
          resolution: "bind_candidate",
          state: "needs_manual_resolution",
          resolutionStatus: "provider_failed",
          resolved: false,
          providerStatus: "failed",
          nextDueAt: null,
          providerReferenceId: "REF-5",
          resolvedBy: "person:owner-1",
          resolvedAt: "2026-04-01T10:05:00.000Z",
        },
      }, "refused"],
      ["real recon v5 contradictory fixture (rejected with isError=true)", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: {
          ok: true,
          operationId: "op_v5",
          provider: "paypal",
          resolution: "refund_or_void",
          state: "reconciling",
          resolutionStatus: "resolved",
          resolved: true,
          providerStatus: "pending",
          nextDueAt: null,
          checkoutReleased: false,
        },
      }, "uncertain", true],
      ["real recon resolved with non-null nextDueAt (contradictory, rejected with isError=true)", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: {
          ok: true,
          operationId: "op_6",
          provider: "paypal",
          resolution: "confirm",
          state: "confirmed",
          resolutionStatus: "resolved",
          resolved: true,
          providerStatus: "COMPLETED",
          nextDueAt: "2026-04-01T10:15:00.000Z",
        },
      }, "uncertain", true],
      ["real recon resolved with submitting/settling providerStatus (contradictory, rejected with isError=true)", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: {
          ok: true,
          operationId: "op_7",
          provider: "braintree",
          resolution: "confirm",
          state: "confirmed",
          resolutionStatus: "resolved",
          resolved: true,
          providerStatus: "submitted_for_settlement",
          nextDueAt: null,
        },
      }, "uncertain", true],
      ["real recon confirmed void with providerStatus=voided (valid)", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: {
          ok: true,
          operationId: "op_void_1",
          provider: "stripe",
          resolution: "confirm",
          state: "confirmed",
          resolutionStatus: "resolved",
          resolved: true,
          providerStatus: "voided",
          nextDueAt: null,
        },
      }, "applied"],
      ["real recon R2 bypass providerStatus=created (rejected with isError=true)", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: {
          ok: true,
          operationId: "op_8",
          provider: "paypal",
          resolution: "confirm",
          state: "confirmed",
          resolutionStatus: "resolved",
          resolved: true,
          providerStatus: "created",
          nextDueAt: null,
        },
      }, "uncertain", true],
      ["real recon R2 bypass providerStatus=null (rejected with isError=true)", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: {
          ok: true,
          operationId: "op_9",
          provider: "paypal",
          resolution: "confirm",
          state: "confirmed",
          resolutionStatus: "resolved",
          resolved: true,
          providerStatus: null,
          nextDueAt: null,
        },
      }, "uncertain", true],
      ["real recon R2 bypass state=confirmed + providerStatus=failed (rejected with isError=true)", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: {
          ok: true,
          operationId: "op_10",
          provider: "paypal",
          resolution: "confirm",
          state: "confirmed",
          resolutionStatus: "resolved",
          resolved: true,
          providerStatus: "failed",
          nextDueAt: null,
        },
      }, "uncertain", true],
      ["real recon R2 bypass checkout_release_pending + checkoutReleased=true (rejected with isError=true)", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: {
          ok: true,
          operationId: "op_11",
          provider: "paypal",
          resolution: "refund_or_void",
          state: "reconciling",
          resolutionStatus: "checkout_release_pending",
          resolved: false,
          providerStatus: "REFUNDED",
          nextDueAt: "2026-04-01T10:20:00.000Z",
          checkoutReleased: true,
        },
      }, "uncertain", true],
      ["real recon R2 bypass provider_pending + state=confirmed + nextDueAt=null (rejected with isError=true)", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: {
          ok: true,
          operationId: "op_12",
          provider: "paypal",
          resolution: "confirm",
          state: "confirmed",
          resolutionStatus: "provider_pending",
          resolved: false,
          providerStatus: "PENDING",
          nextDueAt: null,
        },
      }, "uncertain", true],
      // R2 Medium #6: HTTP 2xx body.error / errors / userErrors always classify as refused (never applied).
      ["real refund HTTP 200 with body.error", "cm.payment.refund", {
        status: 200,
        body: { refund: { id: "re_err_1", status: "succeeded" }, error: "provider declined" },
      }, "refused"],
      ["real refund HTTP 200 with body.errors", "cm.payment.refund", {
        status: 200,
        body: { refund: { id: "re_err_2", status: "succeeded" }, errors: [{ message: "gateway failure" }] },
      }, "refused"],
      ["real capture HTTP 200 with body.userErrors", "cm.orders.capture", {
        status: 200,
        body: { order: orderBrief(makeOrder({ financialStatus: "paid" })), userErrors: [{ message: "capture failed" }] },
      }, "refused"],
      ["real recon HTTP 200 with body.error", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: {
          ok: true,
          operationId: "op_err",
          resolution: "confirm",
          state: "confirmed",
          resolutionStatus: "resolved",
          resolved: true,
          providerStatus: "COMPLETED",
          nextDueAt: null,
          error: "downstream write failed",
        },
      }, "refused"],
      // P1-9: cm.order.collect_balance all 8 v6 cases through real viewOf + redactPersonal.
      ["real collect_balance v6 #1 paid + paid schedule + paid order", "cm.order.collect_balance", {
        status: 200,
        body: {
          outcome: "paid",
          schedule: { id: "sch_1", status: "paid" },
          order: orderBrief(makeOrder({ financialStatus: "paid" })),
        },
      }, "applied"],
      ["real collect_balance v6 #2 paid + paid schedule + partially_paid order", "cm.order.collect_balance", {
        status: 200,
        body: {
          outcome: "paid",
          schedule: { id: "sch_2", status: "paid" },
          order: orderBrief(makeOrder({ financialStatus: "partially_paid" })),
        },
      }, "applied"],
      ["real collect_balance v6 #3 processing", "cm.order.collect_balance", {
        status: 200,
        body: {
          outcome: "processing",
          schedule: { id: "sch_1", status: "pending" },
          order: orderBrief(makeOrder({ financialStatus: "partially_paid" })),
        },
      }, "pending"],
      ["real collect_balance v6 #4 requires_action", "cm.order.collect_balance", {
        status: 200,
        body: {
          outcome: "requires_action",
          schedule: { id: "sch_1", status: "pending" },
          order: orderBrief(makeOrder({ financialStatus: "partially_paid" })),
          paymentUrl: "https://checkout.stripe.com/secret",
        },
      }, "pending"],
      ["real collect_balance v6 #5 declined", "cm.order.collect_balance", {
        status: 200,
        body: {
          outcome: "declined",
          schedule: { id: "sch_1", status: "overdue" },
          order: orderBrief(makeOrder({ financialStatus: "partially_paid" })),
        },
      }, "refused"],
      ["real collect_balance v6 #6 missing outcome + unpaid order", "cm.order.collect_balance", {
        status: 200,
        body: { order: { id: "00000000-0000-4000-8000-000000009999", status: "open", financialStatus: "unpaid" } },
      }, "uncertain"],
      ["real collect_balance v6 #7 voided + voided order", "cm.order.collect_balance", {
        status: 200,
        body: { outcome: "voided", order: orderBrief(makeOrder({ financialStatus: "voided", status: "cancelled" })) },
      }, "uncertain"],
      ["real collect_balance v6 #8 paid + unpaid order without paid schedule", "cm.order.collect_balance", {
        status: 200,
        body: { outcome: "paid", order: { id: "00000000-0000-4000-8000-000000009999", status: "open", financialStatus: "unpaid" } },
      }, "uncertain"],
      // P1-10: v6 reconciliation probes and operation-family narrowing through real viewOf + redactPersonal.
      ["real recon P1-10 confirm cancelled (rejected)", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: { ok: true, operationId: "op_p10_1", resolution: "confirm", state: "confirmed", resolutionStatus: "resolved", resolved: true, providerStatus: "cancelled", nextDueAt: null },
      }, "uncertain", true],
      ["real recon P1-10 confirm authorization_expired (rejected)", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: { ok: true, operationId: "op_p10_2", resolution: "confirm", state: "confirmed", resolutionStatus: "resolved", resolved: true, providerStatus: "authorization_expired", nextDueAt: null },
      }, "uncertain", true],
      ["real recon P1-10 confirm payment_failed (rejected)", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: { ok: true, operationId: "op_p10_3", resolution: "confirm", state: "confirmed", resolutionStatus: "resolved", resolved: true, providerStatus: "payment_failed", nextDueAt: null },
      }, "uncertain", true],
      ["real recon P1-10 confirm requires_review (rejected)", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: { ok: true, operationId: "op_p10_4", resolution: "confirm", state: "confirmed", resolutionStatus: "resolved", resolved: true, providerStatus: "requires_review", nextDueAt: null },
      }, "uncertain", true],
      ["real recon P1-10 mark_failed payment_failed (valid)", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: { ok: true, operationId: "op_p10_5", resolution: "mark_failed", state: "refused", resolutionStatus: "resolved", resolved: true, providerStatus: "payment_failed", nextDueAt: null },
      }, "applied"],
      ["real recon P1-10 mark_failed not_found (valid)", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: { ok: true, operationId: "op_p10_6", resolution: "mark_failed", state: "refused", resolutionStatus: "resolved", resolved: true, providerStatus: "not_found", nextDueAt: null },
      }, "applied"],
      ["real recon P1-10 chargeMit confirm authorized (rejected by operation narrowing)", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: { ok: true, operationId: "op_p10_7", operation: "chargeMit", resolution: "confirm", state: "confirmed", resolutionStatus: "resolved", resolved: true, providerStatus: "authorized", nextDueAt: null },
      }, "uncertain", true],
      ["real recon P1-10 void mark_failed cancelled (rejected by operation narrowing)", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: { ok: true, operationId: "op_p10_8", operation: "void", resolution: "mark_failed", state: "refused", resolutionStatus: "resolved", resolved: true, providerStatus: "cancelled", nextDueAt: null },
      }, "uncertain", true],
      // High #7 through viewOf + redactPersonal: duplicate refundIds, extra undeclared legs, contradicting body.status vs refund.status.
      ["real refund High #7 duplicate refundIds", "cm.payment.refund", {
        status: 201,
        body: {
          refund: { id: "r1", status: "succeeded", refundIds: ["r1", "r1"], legs: [{ refundId: "r1", provider: "stripe", status: "succeeded", amountMinor: "500" }] },
        },
      }, "uncertain"],
      ["real refund High #7 extra undeclared leg", "cm.payment.refund", {
        status: 201,
        body: {
          refund: {
            id: "r1",
            status: "succeeded",
            refundIds: ["r1"],
            legs: [
              { refundId: "r1", provider: "stripe", status: "succeeded", amountMinor: "500" },
              { refundId: "r2", provider: "stripe", status: "succeeded", amountMinor: "500" },
            ],
          },
        },
      }, "uncertain"],
      ["real refund High #7 contradicting body.status pending vs refund.status succeeded", "cm.payment.refund", {
        status: 201,
        body: { refund: { id: "r1", status: "succeeded" }, status: "pending" },
      }, "uncertain"],
      ["real refund High #7 contradicting body.status failed vs refund.status succeeded", "cm.payment.refund", {
        status: 201,
        body: { refund: { id: "r1", status: "succeeded" }, status: "failed" },
      }, "refused"],
      // High #8 & Medium #9/#10 through viewOf + redactPersonal: unknown operation/provider/financialStatus, missing bind_candidate provider, narrowed operations.
      ["real recon High #8 unknown operation recorded as unknown and rejected", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: { ok: true, operationId: "op_h8_1", operation: "createSession", provider: "paypal", resolution: "confirm", state: "confirmed", resolutionStatus: "resolved", resolved: true, providerStatus: "paid", nextDueAt: null },
      }, "uncertain", true],
      ["real recon High #8 unknown provider recorded as unknown and rejected", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: { ok: true, operationId: "op_h8_2", operation: "confirm", provider: "mystery_psp", resolution: "confirm", state: "confirmed", resolutionStatus: "resolved", resolved: true, providerStatus: "paid", nextDueAt: null },
      }, "uncertain", true],
      ["real recon High #8 bind_candidate with omitted provider rejected", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: { ok: true, operationId: "op_h8_3", operation: "refund", resolution: "bind_candidate", state: "confirmed", resolutionStatus: "resolved", resolved: true, providerStatus: "refunded", nextDueAt: null },
      }, "uncertain", true],
      ["real collect_balance High #8 unknown order.financialStatus rejected", "cm.order.collect_balance", {
        status: 200,
        body: { outcome: "paid", schedule: { id: "sch_h8", status: "paid" }, order: { id: "00000000-0000-4000-8000-000000009999", status: "open", financialStatus: "mystery_fin" } },
      }, "uncertain"],
      ["real recon Medium #9/#10 stripe refund confirm rejected", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: { ok: true, operationId: "op_m9_1", operation: "refund", provider: "stripe", resolution: "confirm", state: "confirmed", resolutionStatus: "resolved", resolved: true, providerStatus: "refunded", nextDueAt: null },
      }, "uncertain", true],
      ["real recon Medium #9/#10 payment refund_or_void rejected", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: { ok: true, operationId: "op_m9_2", operation: "payment", provider: "paypal", resolution: "refund_or_void", state: "refused", resolutionStatus: "resolved", resolved: true, providerStatus: "refunded", nextDueAt: null },
      }, "uncertain", true],
      ["real recon Medium #9/#10 refund_poll confirm rejected", "cm.payment.reconciliation_resolve", {
        status: 200,
        body: { ok: true, operationId: "op_m9_3", operation: "refund_poll", provider: "paypal", resolution: "confirm", state: "confirmed", resolutionStatus: "resolved", resolved: true, providerStatus: "refunded", nextDueAt: null },
      }, "uncertain", true],
    ];
    for (const [label, action, detail, expected, expectedIsError] of realExecutorCases) {
      // Pipe through real viewOf() AND real redactPersonal() (simulating a non-PII agent key behind personalDataGuard).
      const approval = redactPersonal(viewFromExecutor(action, detail));
      const tool = toolWith((async () => Response.json({ approval }, { status: 200 })) as typeof fetch, "commerce_approval_status");
      const res = await tool.run({ id: approvalId });
      const parsed = parse(res);
      assert.equal(parsed.outcome, expected, label);
      if (expectedIsError) {
        assert.equal(res.isError, true, label);
        assert.match(String(parsed.next), /contradictory reconciliation response/, label);
      } else {
        assert.equal(res.isError, undefined, label);
      }
    }

    // Settled detailed refund still reports applied.
    const settledDetail = toolWith((async () =>
      Response.json({
        approval: { ...baseApproval, outcome: { ok: true, detail: { status: 201, body: { refund: { id: "rf_ok", status: "succeeded" } } } } },
      }, { status: 200 })) as typeof fetch, "commerce_approval_status");
    assert.equal(parse(await settledDetail.run({ id: approvalId })).outcome, "applied");

    // P1-15 governed approvals: matching scheduleId -> applied; wrong scheduleId or contradictory schedules -> uncertain (never applied).
    const GOV_REQ_SCHED = "00000000-0000-4000-8000-000000000401";
    const GOV_OTHER_SCHED = "00000000-0000-4000-8000-000000000402";
    const governedBalanceCases: [string, GovRequest["params"], { status: number; body: unknown }, "applied" | "uncertain"][] = [
      ["governed collect_balance matching requested scheduleId", { scheduleId: GOV_REQ_SCHED }, {
        status: 200,
        body: {
          outcome: "paid",
          schedule: { id: GOV_REQ_SCHED, status: "paid" },
          order: orderBrief(makeOrder({ financialStatus: "paid" })),
        },
      }, "applied"],
      ["governed collect_balance wrong returned scheduleId", { scheduleId: GOV_REQ_SCHED }, {
        status: 200,
        body: {
          outcome: "paid",
          schedule: { id: GOV_OTHER_SCHED, status: "paid" },
          order: orderBrief(makeOrder({ financialStatus: "paid" })),
        },
      }, "uncertain"],
      ["governed collect_balance contradictory schedule vs paymentSchedule", { scheduleId: GOV_REQ_SCHED }, {
        status: 200,
        body: {
          outcome: "paid",
          schedule: { id: GOV_REQ_SCHED, status: "paid" },
          paymentSchedule: { id: GOV_OTHER_SCHED, status: "paid" },
          order: orderBrief(makeOrder({ financialStatus: "paid" })),
        },
      }, "uncertain"],
      ["governed collect_balance contradictory schedule vs schedules status", { scheduleId: GOV_REQ_SCHED }, {
        status: 200,
        body: {
          outcome: "paid",
          schedule: { id: GOV_REQ_SCHED, status: "paid" },
          schedules: [{ id: GOV_REQ_SCHED, status: "pending" }],
          order: orderBrief(makeOrder({ financialStatus: "paid" })),
        },
      }, "uncertain"],
      ["governed collect_balance multi-schedule requested pending other paid", { scheduleId: GOV_REQ_SCHED }, {
        status: 200,
        body: {
          outcome: "paid",
          schedules: [
            { id: GOV_REQ_SCHED, status: "pending" },
            { id: GOV_OTHER_SCHED, status: "paid" },
          ],
          order: orderBrief(makeOrder({ financialStatus: "partially_paid" })),
        },
      }, "uncertain"],
    ];
    for (const [label, params, detail, expected] of governedBalanceCases) {
      const approval = redactPersonal(viewFromExecutor("cm.order.collect_balance", detail, params));
      const tool = toolWith((async () => Response.json({ approval }, { status: 200 })) as typeof fetch, "commerce_approval_status");
      const parsed = parse(await tool.run({ id: approvalId }));
      assert.equal(parsed.outcome, expected, label);
    }

    // Legacy/unverified summary without requestedScheduleMatched=true or with direct scheduleId mismatch fails closed to uncertain.
    for (const [label, summaryPayload] of [
      ["missing requestedScheduleMatched", {
        httpStatus: 200,
        resourceKind: "payment_schedule",
        hasResourceId: true,
        hasScheduleId: true,
        scheduleStatus: "paid",
        status: "paid",
      }],
      ["direct scheduleId in summary differs from params.scheduleId", {
        httpStatus: 200,
        resourceKind: "payment_schedule",
        hasResourceId: true,
        hasScheduleId: true,
        scheduleId: GOV_OTHER_SCHED,
        scheduleStatus: "paid",
        requestedScheduleMatched: true,
        status: "paid",
      }],
    ] as const) {
      const tool = toolWith((async () => Response.json({
        approval: {
          ...baseApproval,
          action: "cm.order.collect_balance",
          params: { scheduleId: GOV_REQ_SCHED },
          outcome: { ok: true, summary: summaryPayload },
        },
      }, { status: 200 })) as typeof fetch, "commerce_approval_status");
      assert.equal(parse(await tool.run({ id: approvalId })).outcome, "uncertain", label);
    }

    // Detailed approval outcome with wrong scheduleId fails closed to uncertain.
    const detailedWrongSched = toolWith((async () => Response.json({
      approval: {
        ...baseApproval,
        action: "cm.order.collect_balance",
        params: { scheduleId: GOV_REQ_SCHED },
        outcome: {
          ok: true,
          detail: {
            status: 200,
            body: {
              outcome: "paid",
              schedule: { id: GOV_OTHER_SCHED, status: "paid" },
              order: { id: "00000000-0000-4000-8000-000000009999", status: "open", financialStatus: "paid" },
            },
          },
        },
      },
    }, { status: 200 })) as typeof fetch, "commerce_approval_status");
    assert.equal(parse(await detailedWrongSched.run({ id: approvalId })).outcome, "uncertain");

    // Array-only contradiction: schedules=[A paid] and paymentSchedules=[B pending] omits A in second list -> uncertain (direct & governed).
    const directArrayContradiction = toolWith((async () => Response.json({
      outcome: "paid",
      schedules: [{ id: GOV_REQ_SCHED, status: "paid" }],
      paymentSchedules: [{ id: GOV_OTHER_SCHED, status: "pending" }],
      order: { id: "00000000-0000-4000-8000-000000009999", status: "open", financialStatus: "partially_paid" },
    }, { status: 200 })) as typeof fetch, "cm_order_collect_balance");
    assert.equal(
      parse(await directArrayContradiction.run({ idOrNumber: "00000000-0000-4000-8000-000000009999", scheduleId: GOV_REQ_SCHED, idempotencyKey: "bal-array-contradict" })).outcome,
      "uncertain",
    );

    const governedArrayContradiction = redactPersonal(viewFromExecutor("cm.order.collect_balance", {
      status: 200,
      body: {
        outcome: "paid",
        schedules: [{ id: GOV_REQ_SCHED, status: "paid" }],
        paymentSchedules: [{ id: GOV_OTHER_SCHED, status: "pending" }],
        order: { id: "00000000-0000-4000-8000-000000009999", status: "open", financialStatus: "partially_paid" },
      },
    }, { scheduleId: GOV_REQ_SCHED }));
    const governedArrayTool = toolWith((async () => Response.json({ approval: governedArrayContradiction }, { status: 200 })) as typeof fetch, "commerce_approval_status");
    assert.equal(parse(await governedArrayTool.run({ id: approvalId })).outcome, "uncertain");

    const reconEngine = engineClient(config, (async () => Response.json({})) as typeof fetch);
    const coherentReconPayload = {
      ok: true,
      operationId: "op_nested_err",
      provider: "paypal",
      operation: "confirm",
      resolution: "confirm",
      state: "confirmed",
      resolutionStatus: "resolved",
      resolved: true,
      providerStatus: "COMPLETED",
      nextDueAt: null,
    };
    assert.equal(
      parse(classifyWriteAnswer(
        reconEngine,
        "cm.payment.reconciliation_resolve",
        { status: 200, body: { data: { errors: [{ message: "intermediate wrapper error" }], result: coherentReconPayload } }, governanceRequest: null },
        "recon-nested-err",
        { operationId: "op_nested_err", resolution: "confirm" },
      )).outcome,
      "refused",
    );
    assert.equal(
      parse(classifyWriteAnswer(
        reconEngine,
        "cm.payment.reconciliation_resolve",
        { status: 200, body: { data: { ok: false, result: coherentReconPayload } }, governanceRequest: null },
        "recon-nested-ok-false",
        { operationId: "op_nested_err", resolution: "confirm" },
      )).outcome,
      "refused",
    );
  });

  test("P1-16: 100% of shared reconciliation-contract.fixtures.json passes through Governance viewOf -> redactPersonal -> MCP commerce_approval_status with 0 mismatches", async (t) => {
    const repoRootPkg = fileURLToPath(new URL("../../../package.json", import.meta.url));
    const fixturePath = fileURLToPath(new URL("../../../src/payments/reconciliation-contract.fixtures.json", import.meta.url));
    if (!existsSync(fixturePath)) {
      if (!existsSync(repoRootPkg)) {
        t.skip("shared monorepo fixtures not present in standalone package environment");
        return;
      }
      assert.fail(`shared reconciliation contract fixtures missing at ${fixturePath}`);
    }

    const fixtures = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      resolveResponseCases: {
        id: string;
        description: string;
        expectValid: boolean;
        envelopeError?: boolean;
        request?: { operationId?: string; resolution?: string };
        payload: Record<string, unknown> & { operationId?: string; resolution?: string; resolved: boolean; resolutionStatus: string };
      }[];
    };

    const approvalId = "00000000-0000-4000-8000-000000000999";
    assert.ok(fixtures.resolveResponseCases.length >= 75, "expected full shared resolveResponseCases corpus");
    const seenIds = new Set<string>();
    for (const tc of fixtures.resolveResponseCases) {
      assert.equal(seenIds.has(tc.id), false, `duplicate resolveResponseCases id: ${tc.id}`);
      seenIds.add(tc.id);
      const params: GovRequest["params"] = tc.request
        ? { operationId: tc.request.operationId, resolution: tc.request.resolution, reason: "fixture audit" }
        : tc.expectValid
          ? { operationId: tc.payload.operationId, resolution: tc.payload.resolution, reason: "fixture audit" }
          : {};
      const approval = redactPersonal(viewOf({
        id: approvalId,
        orgId: ORG,
        action: "cm.payment.reconciliation_resolve",
        params,
        paramsSha256: "0".repeat(64),
        movesMoney: true,
        level: 1,
        reason: "fixture audit",
        requester: { id: "agent-1", kind: "agent", role: "agent", display: "Ops Bot", orgId: ORG },
        idempotencyKey: `idem-${tc.id}`,
        status: "executed",
        executor: "commerce",
        approval: "person",
        approverId: "owner-1",
        decisionNote: "approved",
        decidedAt: new Date("2026-04-01T10:00:00.000Z"),
        outcome: { ok: true, detail: { status: 200, body: tc.payload } },
        createdAt: new Date("2026-04-01T09:59:00.000Z"),
        expiresAt: new Date("2026-04-02T09:59:00.000Z"),
        claimedAt: null,
        firstRunAt: new Date("2026-04-01T10:00:00.000Z"),
        baseRequestId: null,
      }));
      const tool = toolWith((async () => Response.json({ approval }, { status: 200 })) as typeof fetch, "commerce_approval_status");
      const res = await tool.run({ id: approvalId });
      const parsed = parse(res);

      if (tc.expectValid && tc.payload.resolved === true) {
        assert.equal(res.isError, undefined, `${tc.id}: ${tc.description}`);
        assert.equal(parsed.outcome, "applied", `${tc.id}: ${tc.description}`);
      } else if (tc.expectValid && tc.payload.resolved === false) {
        assert.equal(res.isError, undefined, `${tc.id}: ${tc.description}`);
        if (tc.payload.resolutionStatus === "provider_failed") {
          assert.equal(parsed.outcome, "refused", `${tc.id}: ${tc.description}`);
        } else {
          assert.equal(parsed.outcome, "pending", `${tc.id}: ${tc.description}`);
        }
      } else if (tc.envelopeError) {
        assert.equal(parsed.outcome, "refused", `${tc.id}: envelope error must classify as refused`);
        assert.notEqual(parsed.outcome, "applied", `${tc.id}: must never classify as applied`);
      } else {
        assert.equal(res.isError, true, `${tc.id} (${tc.description}) must fail closed with isError=true`);
        assert.equal(parsed.outcome, "uncertain", `${tc.id} (${tc.description}) must classify as uncertain`);
        assert.notEqual(parsed.outcome, "applied", `${tc.id} (${tc.description}) must never classify as applied`);
      }
    }
  });

  test("P1-15: 100% parity on shared balance-collection-contract.fixtures.json across Direct MCP, writeTool, Governed redacted MCP, and Governed detailed MCP", async (t) => {
    const repoRootPkg = fileURLToPath(new URL("../../../package.json", import.meta.url));
    const fixturePath = fileURLToPath(new URL("../../../src/governance/balance-collection-contract.fixtures.json", import.meta.url));
    if (!existsSync(fixturePath)) {
      if (!existsSync(repoRootPkg)) {
        t.skip("shared monorepo fixtures not present in standalone package environment");
        return;
      }
      assert.fail(`shared balance-collection fixtures missing at ${fixturePath}`);
    }

    const fixtures = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      cases: {
        id: string;
        description: string;
        request?: { idOrNumber?: string; scheduleId?: string };
        expectedOutcome: "applied" | "pending" | "refused" | "uncertain" | "needs_approval";
        payload: Record<string, unknown>;
      }[];
    };

    assert.ok(fixtures.cases.length >= 55, "expected expanded shared balance-collection corpus");
    const approvalId = "00000000-0000-4000-8000-000000000998";
    const defaultOrderId = "00000000-0000-4000-8000-000000000901";
    const engine = engineClient(config, (async () => Response.json({})) as typeof fetch);
    const seenIds = new Set<string>();

    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const balanceOrderRefManifest = {
      ...manifest,
      writes: manifest.writes.map((w) =>
        w.tool === "cm_order_collect_balance"
          ? {
              ...w,
              inputSchema: {
                ...w.inputSchema,
                properties: {
                  ...w.inputSchema.properties,
                  idOrNumber: { type: "string" },
                },
              },
            }
          : w,
      ),
    };

    for (const tc of fixtures.cases) {
      assert.equal(seenIds.has(tc.id), false, `duplicate balance-collection fixture id: ${tc.id}`);
      seenIds.add(tc.id);
      const orderId = tc.request?.idOrNumber ?? defaultOrderId;
      const reqCtx = {
        idOrNumber: orderId,
        ...(tc.request?.scheduleId ? { scheduleId: tc.request.scheduleId } : {}),
      };
      const params: GovRequest["params"] = tc.request?.scheduleId
        ? { idOrNumber: orderId, scheduleId: tc.request.scheduleId }
        : { idOrNumber: orderId };

      // 1. Direct MCP classifier
      const directRes = classifyWriteAnswer(
        engine,
        "cm.order.collect_balance",
        { status: 200, body: tc.payload, governanceRequest: null },
        `bal-direct-${tc.id}`,
        reqCtx,
      );
      const directOutcome = parse(directRes).outcome;
      assert.equal(directOutcome, tc.expectedOutcome, `${tc.id} (direct): ${tc.description}`);
      if (tc.expectedOutcome === "applied" || tc.expectedOutcome === "pending" || tc.expectedOutcome === "needs_approval") {
        assert.equal(directRes.isError, undefined, `${tc.id} (direct isError)`);
      } else {
        assert.equal(directRes.isError, true, `${tc.id} (direct isError)`);
      }

      // 2. Direct MCP through real cm_order_collect_balance writeTool (real operatorManifest for UUID refs; order-ref schema for #number/GID refs)
      const toolManifest = uuidPattern.test(orderId) ? manifest : balanceOrderRefManifest;
      const collectTool = buildTools(
        toolManifest,
        engineClient(config, (async () => Response.json(tc.payload, { status: 200 })) as typeof fetch),
      ).byName.get("cm_order_collect_balance")!;
      const toolRes = await collectTool.run({
        idOrNumber: orderId,
        ...(tc.request?.scheduleId ? { scheduleId: tc.request.scheduleId } : {}),
        idempotencyKey: `bal-tool-${tc.id}`,
      });
      const toolOutcome = parse(toolRes).outcome;
      assert.equal(toolOutcome, tc.expectedOutcome, `${tc.id} (writeTool): ${tc.description}`);

      // 3. Governed MCP through real viewOf -> redactPersonal -> commerce_approval_status
      const redactedApproval = redactPersonal(viewOf({
        id: approvalId,
        orgId: ORG,
        action: "cm.order.collect_balance",
        params,
        paramsSha256: "0".repeat(64),
        movesMoney: true,
        level: 2,
        reason: "balance collection fixture",
        requester: { id: "agent-1", kind: "agent", role: "agent", display: "Ops Bot", orgId: ORG },
        idempotencyKey: `idem-bal-${tc.id}`,
        status: "executed",
        executor: "commerce",
        approval: "person",
        approverId: "owner-1",
        decisionNote: "approved",
        decidedAt: new Date("2026-04-01T10:00:00.000Z"),
        outcome: { ok: true, detail: { status: 200, body: tc.payload } },
        createdAt: new Date("2026-04-01T09:59:00.000Z"),
        expiresAt: new Date("2026-04-02T09:59:00.000Z"),
        claimedAt: null,
        firstRunAt: new Date("2026-04-01T10:00:00.000Z"),
        baseRequestId: null,
      }));
      const governedTool = toolWith((async () => Response.json({ approval: redactedApproval }, { status: 200 })) as typeof fetch, "commerce_approval_status");
      const governedRes = await governedTool.run({ id: approvalId });
      const governedOutcome = parse(governedRes).outcome;
      assert.equal(governedOutcome, tc.expectedOutcome, `${tc.id} (governed redacted): ${tc.description}`);

      // 4. Governed MCP with unredacted detailed outcome -> commerce_approval_status
      const detailedTool = toolWith((async () => Response.json({
        approval: {
          id: approvalId,
          action: "cm.order.collect_balance",
          status: "executed",
          level: 2,
          reason: "balance collection fixture",
          approverId: "owner-1",
          decisionNote: "approved",
          decidedAt: "2026-04-01T10:00:00.000Z",
          expiresAt: "2026-04-02T10:00:00.000Z",
          params,
          outcome: { ok: true, detail: { status: 200, body: tc.payload } },
        },
      }, { status: 200 })) as typeof fetch, "commerce_approval_status");
      const detailedRes = await detailedTool.run({ id: approvalId });
      const detailedOutcome = parse(detailedRes).outcome;
      assert.equal(detailedOutcome, tc.expectedOutcome, `${tc.id} (governed detailed): ${tc.description}`);

      // Assert zero discrepancy across all 4 MCP execution paths.
      assert.equal(governedOutcome, directOutcome, `${tc.id}: governed vs direct discrepancy`);
      assert.equal(detailedOutcome, directOutcome, `${tc.id}: detailed vs direct discrepancy`);
      assert.equal(toolOutcome, directOutcome, `${tc.id}: writeTool vs direct discrepancy`);
    }
  });

  test("P1-15: adversarial balance-collection mutations achieve 0 discrepancies across Direct MCP, writeTool, Governed redacted MCP, and Governed detailed MCP", async () => {
    const approvalId = "00000000-0000-4000-8000-000000000996";
    const orderUuid = "00000000-0000-4000-8000-000000000901";
    const otherOrderUuid = "00000000-0000-4000-8000-000000000999";
    const schedUuid = "00000000-0000-4000-8000-000000000501";
    const otherSchedUuid = "00000000-0000-4000-8000-000000000502";
    const engine = engineClient(config, (async () => Response.json({})) as typeof fetch);

    const validBase = () => ({
      outcome: "paid",
      schedule: { id: schedUuid, orderId: orderUuid, status: "paid" },
      order: { id: orderUuid, number: 1042, name: "#1042", gid: "gid://shopify/Order/1042", status: "open", financialStatus: "paid" },
    });

    const requestVariants: [string, { idOrNumber: string; scheduleId?: string }][] = [
      ["uuid+sched", { idOrNumber: orderUuid, scheduleId: schedUuid }],
      ["uuid-only", { idOrNumber: orderUuid }],
      ["upper-uuid+sched", { idOrNumber: orderUuid.toUpperCase(), scheduleId: schedUuid }],
      ["hash-num+sched", { idOrNumber: "#1042", scheduleId: schedUuid }],
      ["plain-num-only", { idOrNumber: "1042" }],
      ["gid+sched", { idOrNumber: "gid://shopify/Order/1042", scheduleId: schedUuid }],
    ];

    const payloadMutators: [string, (base: Record<string, unknown>) => Record<string, unknown>, string | null][] = [
      ["control", (b) => b, "applied"],
      ["wrong-order-uuid-and-number", (b) => ({ ...b, schedule: { id: schedUuid, status: "paid" }, order: { id: otherOrderUuid, number: 2099, name: "#2099", gid: "gid://shopify/Order/2099", status: "open", financialStatus: "paid" } }), "uncertain"],
      ["nested-wrong-order-uuid", (b) => ({ ...b, data: { order: { id: otherOrderUuid, number: 2099, status: "open", financialStatus: "paid" } } }), "uncertain"],
      ["schedule-wrong-orderId", (b) => ({ ...b, schedule: { id: schedUuid, orderId: otherOrderUuid, status: "paid" } }), "uncertain"],
      ["top-wrong-orderId", (b) => ({ ...b, orderId: otherOrderUuid }), "uncertain"],
      ["top-wrong-orderNumber", (b) => ({ ...b, orderNumber: 2099 }), "uncertain"],
      ["approvalId-root", (b) => ({ ...b, approvalId: "appr_mut_1" }), "needs_approval"],
      ["approvalRequired-root", (b) => ({ ...b, approvalRequired: true }), "needs_approval"],
      ["requiresApproval-root", (b) => ({ ...b, requiresApproval: true }), "needs_approval"],
      ["approvalId-nested-data", (b) => ({ ...b, data: { approvalId: "appr_mut_2" } }), "needs_approval"],
      ["approval-obj-id-pending", (b) => ({ ...b, approval: { id: "appr_mut_3", status: "pending" } }), "needs_approval"],
      ["approval-obj-pending", (b) => ({ ...b, approval: { status: "pending" } }), "needs_approval"],
      ["status-needs-approval", (b) => ({ ...b, status: "needs_approval" }), "needs_approval"],
      ["nested-schedule-due", (b) => ({ ...b, data: { paymentSchedules: [{ id: schedUuid, status: "due" }] } }), "uncertain"],
      ["wrong-schedule-paid", (b) => ({ ...b, schedule: { id: otherSchedUuid, orderId: orderUuid, status: "paid" } }), null],
      ["outcome-declined", (b) => ({ ...b, outcome: "declined" }), "refused"],
      ["outcome-processing", (b) => ({ ...b, outcome: "processing" }), "pending"],
      ["unknown-flag", (b) => ({ ...b, unknown: true }), "uncertain"],
      ["nested-error", (b) => ({ ...b, data: { userErrors: [{ message: "declined" }] } }), "refused"],
    ];

    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const balanceOrderRefManifest = {
      ...manifest,
      writes: manifest.writes.map((w) =>
        w.tool === "cm_order_collect_balance"
          ? {
              ...w,
              inputSchema: {
                ...w.inputSchema,
                properties: {
                  ...w.inputSchema.properties,
                  idOrNumber: { type: "string" },
                },
              },
            }
          : w,
      ),
    };

    const discrepancies: string[] = [];
    let count = 0;
    for (const [reqLabel, req] of requestVariants) {
      for (const [mutLabel, mutate, expectedFixed] of payloadMutators) {
        count++;
        const payload = mutate(validBase());
        const label = `${reqLabel}::${mutLabel}`;
        const directRes = classifyWriteAnswer(
          engine,
          "cm.order.collect_balance",
          { status: 200, body: payload, governanceRequest: null },
          `bal-mut-${count}`,
          req,
        );
        const directOutcome = String(parse(directRes).outcome);

        const toolManifest = uuidPattern.test(req.idOrNumber) ? manifest : balanceOrderRefManifest;
        const collectTool = buildTools(
          toolManifest,
          engineClient(config, (async () => Response.json(payload, { status: 200 })) as typeof fetch),
        ).byName.get("cm_order_collect_balance")!;
        const toolOutcome = String(parse(await collectTool.run({ ...req, idempotencyKey: `bal-tool-mut-${count}` })).outcome);

        const redactedApproval = redactPersonal(viewOf({
          id: approvalId,
          orgId: ORG,
          action: "cm.order.collect_balance",
          params: req,
          paramsSha256: "0".repeat(64),
          movesMoney: true,
          level: 2,
          reason: "balance mutation audit",
          requester: { id: "agent-1", kind: "agent", role: "agent", display: "Ops Bot", orgId: ORG },
          idempotencyKey: `idem-bal-mut-${count}`,
          status: "executed",
          executor: "commerce",
          approval: "person",
          approverId: "owner-1",
          decisionNote: "approved",
          decidedAt: new Date("2026-04-01T10:00:00.000Z"),
          outcome: { ok: true, detail: { status: 200, body: payload } },
          createdAt: new Date("2026-04-01T09:59:00.000Z"),
          expiresAt: new Date("2026-04-02T09:59:00.000Z"),
          claimedAt: null,
          firstRunAt: new Date("2026-04-01T10:00:00.000Z"),
          baseRequestId: null,
        }));
        const govTool = toolWith((async () => Response.json({ approval: redactedApproval }, { status: 200 })) as typeof fetch, "commerce_approval_status");
        const govOutcome = String(parse(await govTool.run({ id: approvalId })).outcome);

        const detailedTool = toolWith((async () => Response.json({
          approval: {
            id: approvalId,
            action: "cm.order.collect_balance",
            status: "executed",
            level: 2,
            reason: "balance mutation audit",
            approverId: "owner-1",
            decisionNote: "approved",
            decidedAt: "2026-04-01T10:00:00.000Z",
            expiresAt: "2026-04-02T09:59:00.000Z",
            params: req,
            outcome: { ok: true, detail: { status: 200, body: payload } },
          },
        }, { status: 200 })) as typeof fetch, "commerce_approval_status");
        const detailedOutcome = String(parse(await detailedTool.run({ id: approvalId })).outcome);

        const expected = expectedFixed ?? (req.scheduleId ? "uncertain" : "applied");
        if (
          directOutcome !== expected
          || toolOutcome !== expected
          || govOutcome !== expected
          || detailedOutcome !== expected
        ) {
          discrepancies.push(
            `${label}: expected=${expected} direct=${directOutcome} tool=${toolOutcome} gov=${govOutcome} detailed=${detailedOutcome}`,
          );
        }
      }
    }
    assert.ok(count >= 100);
    assert.deepEqual(discrepancies, [], `balance mutation discrepancies:\n${discrepancies.join("\n")}`);
  });

  test("P1-16: 2,500+ adversarial reconciliation mutations achieve 0 discrepancies across ALL 5 paths (Server, Governance, Admin, CLI, Direct & Governed MCP)", async (t) => {
    const repoRootPkg = fileURLToPath(new URL("../../../package.json", import.meta.url));
    const fixturePath = fileURLToPath(new URL("../../../src/payments/reconciliation-contract.fixtures.json", import.meta.url));
    const adminModulePath = fileURLToPath(
      new URL("../../../apps/admin/src/app/(admin)/settings/payments/reconciliation/reconciliation.ts", import.meta.url),
    );
    if (!existsSync(fixturePath) || !existsSync(adminModulePath)) {
      if (!existsSync(repoRootPkg)) {
        t.skip("shared monorepo fixtures/admin module not present in standalone package environment");
        return;
      }
      assert.fail("shared reconciliation fixtures or admin module missing");
    }

    const adminMod = (await import(
      new URL("../../../apps/admin/src/app/(admin)/settings/payments/reconciliation/reconciliation.ts", import.meta.url).href
    )) as {
      parseResolveReconciliationResponse: (
        raw: unknown,
        expectedOperationId?: string,
        expectedOperation?: string | null,
        expectedResolution?: string | null,
      ) => unknown;
    };

    const fixtures = JSON.parse(readFileSync(fixturePath, "utf8")) as {
      resolveResponseCases: {
        id: string;
        expectValid: boolean;
        payload: Record<string, unknown>;
      }[];
    };
    const validBases = fixtures.resolveResponseCases.filter((tc) => tc.expectValid);
    assert.ok(validBases.length >= 28, `expected >= 28 valid base fixtures, got ${validBases.length}`);

    const flipCase = (s: string): string =>
      s === s.toUpperCase() ? s.toLowerCase() : s.toUpperCase();
    const titleCase = (s: string): string =>
      s.length > 0 ? s[0]!.toUpperCase() + s.slice(1).toLowerCase() : s;

    const approvalId = "00000000-0000-4000-8000-000000000997";
    const engine = engineClient(config, (async () => Response.json({})) as typeof fetch);
    const knownResolutions = new Set(["confirm", "refund_or_void", "bind_candidate", "mark_failed"]);

    let totalMutations = 0;
    const discrepancies: string[] = [];

    const checkAllFivePaths = async (
      label: string,
      payload: Record<string, unknown>,
      reqOpId: string,
      reqResolution: string,
    ) => {
      totalMutations++;
      const expectedIdentity = { operationId: reqOpId, resolution: reqResolution };

      // Path 1: Server contract validator
      const serverRes = validateReconciliationResolveResponse(payload, expectedIdentity);
      const serverValid = serverRes.ok;

      // Path 2: Admin wire-contract parser
      const adminParsed = adminMod.parseResolveReconciliationResponse(payload, reqOpId, undefined, reqResolution);
      const adminValid = adminParsed !== null;

      // Path 3: CLI wire-contract parser
      let cliValid = true;
      try {
        parseCliReconciliationResolveResponse(payload, 200, undefined, expectedIdentity);
      } catch {
        cliValid = false;
      }

      // Path 4: Direct MCP classifier
      const directRes = classifyWriteAnswer(
        engine,
        "cm.payment.reconciliation_resolve",
        { status: 200, body: payload, governanceRequest: null },
        `mut-${totalMutations}`,
        expectedIdentity,
      );
      const directOutcome = String(parse(directRes).outcome);

      // Path 5a: Governance viewOf -> redactPersonal -> Governed redacted MCP
      const params: GovRequest["params"] = { operationId: reqOpId, resolution: reqResolution, reason: "mutation audit" };
      const view = viewOf({
        id: approvalId,
        orgId: ORG,
        action: "cm.payment.reconciliation_resolve",
        params,
        paramsSha256: "0".repeat(64),
        movesMoney: true,
        level: 1,
        reason: "mutation audit",
        requester: { id: "agent-1", kind: "agent", role: "agent", display: "Ops Bot", orgId: ORG },
        idempotencyKey: `idem-mut-${totalMutations}`,
        status: "executed",
        executor: "commerce",
        approval: "person",
        approverId: "owner-1",
        decisionNote: "approved",
        decidedAt: new Date("2026-04-01T10:00:00.000Z"),
        outcome: { ok: true, detail: { status: 200, body: payload } },
        createdAt: new Date("2026-04-01T09:59:00.000Z"),
        expiresAt: new Date("2026-04-02T09:59:00.000Z"),
        claimedAt: null,
        firstRunAt: new Date("2026-04-01T10:00:00.000Z"),
        baseRequestId: null,
      });
      const redactedApproval = redactPersonal(view) as { outcome: { summary?: { contractValid?: boolean } } };
      const govValid = redactedApproval.outcome?.summary?.contractValid === true;
      const govTool = toolWith((async () => Response.json({ approval: redactedApproval }, { status: 200 })) as typeof fetch, "commerce_approval_status");
      const govRedactedRes = await govTool.run({ id: approvalId });
      const govRedactedOutcome = String(parse(govRedactedRes).outcome);

      // Path 5b: Governed detailed MCP
      const detailedTool = toolWith((async () => Response.json({
        approval: {
          id: approvalId,
          action: "cm.payment.reconciliation_resolve",
          status: "executed",
          level: 1,
          reason: "mutation audit",
          approverId: "owner-1",
          decisionNote: "approved",
          decidedAt: "2026-04-01T10:00:00.000Z",
          expiresAt: "2026-04-02T09:59:00.000Z",
          params,
          outcome: { ok: true, detail: { status: 200, body: payload } },
        },
      }, { status: 200 })) as typeof fetch, "commerce_approval_status");
      const govDetailedRes = await detailedTool.run({ id: approvalId });
      const govDetailedOutcome = String(parse(govDetailedRes).outcome);

      const expectedMcpOutcome = serverValid
        ? payload.resolved === true
          ? "applied"
          : payload.resolutionStatus === "provider_failed"
            ? "refused"
            : "pending"
        : !serverRes.ok && serverRes.hasEnvelopeError
          ? "refused"
          : "uncertain";

      const allValidAgree =
        serverValid === adminValid
        && serverValid === cliValid
        && serverValid === govValid;
      const allMcpAgree =
        directOutcome === expectedMcpOutcome
        && govRedactedOutcome === expectedMcpOutcome
        && govDetailedOutcome === expectedMcpOutcome;

      if (!allValidAgree || !allMcpAgree) {
        discrepancies.push(
          `${label}: server=${serverValid} gov=${govValid} admin=${adminValid} cli=${cliValid} `
          + `direct=${directOutcome} govRedacted=${govRedactedOutcome} govDetailed=${govDetailedOutcome} expectedMcp=${expectedMcpOutcome}`,
        );
      }
    };

    const stringEnumFields = ["operation", "provider", "resolution", "state", "resolutionStatus", "providerStatus", "nextDueAt", "operationId"] as const;
    const requiredFields = ["ok", "operationId", "resolution", "state", "resolutionStatus", "resolved", "providerStatus", "nextDueAt"] as const;
    const invalidDates: unknown[] = [
      "not-a-date",
      "2027-99-99",
      "2027-02-30T00:00:00Z",
      " 2027-01-02T00:00:00Z ",
      "2027-01-02",
      12345,
      "",
    ];
    const flagMutations: [string, Record<string, unknown>][] = [
      ["unknown=true", { unknown: true }],
      ["uncertain=true", { uncertain: true }],
      ["failed=true", { failed: true }],
      ["refused=true", { refused: true }],
      ["declined=true", { declined: true }],
      ["rejected=true", { rejected: true }],
      ["error=true", { error: true }],
      ["pending=true", { pending: true }],
      ["approvalId", { approvalId: "appr_1" }],
      ["approvalRequired=true", { approvalRequired: true }],
      ["requiresApproval=true", { requiresApproval: true }],
      ["ok=false", { ok: false }],
      ["success=false", { success: false }],
      ["applied=false", { applied: false }],
      ["error=str", { error: "downstream failure" }],
      ["errors=arr", { errors: [{ message: "err" }] }],
      ["userErrors=arr", { userErrors: [{ message: "uerr" }] }],
      ["errorMessage=str", { errorMessage: "emsg" }],
      ["failureReason=str", { failureReason: "declined" }],
    ];
    const statusOutcomeValues = ["failed", "declined", "pending", "unknown", "error", "processing", "requires_action", "needs_approval"] as const;

    for (const tc of validBases) {
      const base = tc.payload;
      const reqOpId = String(base.operationId);
      const reqResolution = typeof base.resolution === "string" && knownResolutions.has(base.resolution) ? base.resolution : "confirm";

      // 0. Unmutated valid control
      await checkAllFivePaths(`${tc.id}::base`, { ...base }, reqOpId, reqResolution);

      // 1. Whitespace padding & case flips on every string/enum token
      for (const field of stringEnumFields) {
        const val = base[field];
        if (typeof val !== "string") continue;
        await checkAllFivePaths(`${tc.id}::pad-both:${field}`, { ...base, [field]: ` ${val} ` }, reqOpId, reqResolution);
        await checkAllFivePaths(`${tc.id}::pad-lead:${field}`, { ...base, [field]: ` ${val}` }, reqOpId, reqResolution);
        await checkAllFivePaths(`${tc.id}::pad-trail:${field}`, { ...base, [field]: `${val} ` }, reqOpId, reqResolution);
        await checkAllFivePaths(`${tc.id}::flip-case:${field}`, { ...base, [field]: flipCase(val) }, reqOpId, reqResolution);
        await checkAllFivePaths(`${tc.id}::title-case:${field}`, { ...base, [field]: titleCase(val) }, reqOpId, reqResolution);
      }

      // 2. Wrapped payload variations (data / result / payload with failed, ok=false, pending, clean outer envelopes)
      for (const wrapKey of ["data", "result", "payload"] as const) {
        await checkAllFivePaths(`${tc.id}::wrap-clean:${wrapKey}`, { [wrapKey]: { ...base } }, reqOpId, reqResolution);
        await checkAllFivePaths(`${tc.id}::wrap-status-failed:${wrapKey}`, { status: "failed", [wrapKey]: { ...base } }, reqOpId, reqResolution);
        await checkAllFivePaths(`${tc.id}::wrap-ok-false:${wrapKey}`, { ok: false, [wrapKey]: { ...base } }, reqOpId, reqResolution);
        await checkAllFivePaths(`${tc.id}::wrap-status-pending:${wrapKey}`, { status: "pending", [wrapKey]: { ...base } }, reqOpId, reqResolution);
      }

      // 3. Invalid nextDueAt variations
      for (const badDate of invalidDates) {
        await checkAllFivePaths(`${tc.id}::bad-nextDueAt:${String(badDate)}`, { ...base, nextDueAt: badDate }, reqOpId, reqResolution);
      }

      // 4. Contradictory execution flags at root, inside data, and inside result
      for (const [fLabel, patch] of flagMutations) {
        await checkAllFivePaths(`${tc.id}::root-flag:${fLabel}`, { ...base, ...patch }, reqOpId, reqResolution);
        await checkAllFivePaths(`${tc.id}::data-flag:${fLabel}`, { ...base, data: { ...patch } }, reqOpId, reqResolution);
        await checkAllFivePaths(`${tc.id}::result-flag:${fLabel}`, { ...base, result: { ...patch } }, reqOpId, reqResolution);
      }

      // 5. Contradictory status & outcome strings at root and nested inside data/result
      for (const st of statusOutcomeValues) {
        await checkAllFivePaths(`${tc.id}::root-status:${st}`, { ...base, status: st }, reqOpId, reqResolution);
        await checkAllFivePaths(`${tc.id}::root-outcome:${st}`, { ...base, outcome: st }, reqOpId, reqResolution);
        await checkAllFivePaths(`${tc.id}::data-status:${st}`, { ...base, data: { status: st } }, reqOpId, reqResolution);
        await checkAllFivePaths(`${tc.id}::result-outcome:${st}`, { ...base, result: { outcome: st } }, reqOpId, reqResolution);
      }

      // 6. Missing each required field & wrong field types
      for (const field of requiredFields) {
        const clone = { ...base };
        delete clone[field];
        await checkAllFivePaths(`${tc.id}::missing:${field}`, clone, reqOpId, reqResolution);
      }
      await checkAllFivePaths(`${tc.id}::wrong-type:ok-str`, { ...base, ok: "true" }, reqOpId, reqResolution);
      await checkAllFivePaths(`${tc.id}::wrong-type:resolved-str`, { ...base, resolved: "true" }, reqOpId, reqResolution);
      await checkAllFivePaths(`${tc.id}::wrong-type:checkoutReleased-str`, { ...base, checkoutReleased: "true" }, reqOpId, reqResolution);
      await checkAllFivePaths(`${tc.id}::wrong-type:operation-null`, { ...base, operation: null }, reqOpId, reqResolution);
      await checkAllFivePaths(`${tc.id}::wrong-type:provider-null`, { ...base, provider: null }, reqOpId, reqResolution);
      await checkAllFivePaths(`${tc.id}::wrong-type:operationId-num`, { ...base, operationId: 12345 }, reqOpId, reqResolution);
    }

    assert.ok(totalMutations >= 2500, `expected >= 2500 adversarial mutations, ran ${totalMutations}`);
    assert.deepEqual(discrepancies, [], `found ${discrepancies.length} discrepancies across ${totalMutations} mutations:\n${discrepancies.slice(0, 20).join("\n")}`);
  });
});
