// Application-response validation for MCP write and read tools.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { operatorManifest } from "../../../src/events/manifest.ts";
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

    const allSettled = toolWith((async () =>
      Response.json({
        refund: { id: "rf_1", status: "succeeded" },
        legs: [
          { id: "rf_1", status: "succeeded" },
          { id: "rf_2", status: "settled" },
        ],
      }, { status: 201 })) as typeof fetch, "cm_payment_refund");
    const settledRes = await allSettled.run({ ...REFUND, idempotencyKey: "refund-multi-ok" });
    assert.equal(settledRes.isError, undefined);
    assert.equal(parse(settledRes).outcome, "applied");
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
        resolution: "bind_candidate",
        state: "reconciling",
        resolutionStatus,
        resolved: false,
        providerStatus: "PENDING",
        nextDueAt: "2026-04-01T10:10:00.000Z",
      });
      assert.equal(res.isError, undefined, resolutionStatus);
      assert.equal(parse(res).outcome, "pending", resolutionStatus);
    }

    const providerFailed = classify({
      ok: true,
      operationId: "op_1",
      resolution: "bind_candidate",
      state: "needs_manual_resolution",
      resolutionStatus: "provider_failed",
      resolved: false,
      providerStatus: "FAILED",
      nextDueAt: null,
    });
    assert.equal(providerFailed.isError, true);
    assert.equal(parse(providerFailed).outcome, "refused");

    const unresolvedRefused = classify({
      ok: true,
      operationId: "op_4",
      resolution: "refund_or_void",
      state: "refused",
      resolutionStatus: "provider_failed",
      resolved: false,
      providerStatus: "FAILED",
      nextDueAt: null,
    });
    assert.equal(unresolvedRefused.isError, true);
    assert.equal(parse(unresolvedRefused).outcome, "refused");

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

    const scheduledNextDue = classify({
      ok: true,
      operationId: "op_1",
      resolution: "confirm",
      state: "confirmed",
      resolutionStatus: "resolved",
      resolved: true,
      providerStatus: "COMPLETED",
      nextDueAt: "2026-04-01T10:15:00.000Z",
    });
    assert.equal(parse(scheduledNextDue).outcome, "pending");
  });

  test("capture, void, and order cancel enforce action-specific positive proof without bare ok:true fallback", () => {
    const engine = engineClient(config, (async () => Response.json({})) as typeof fetch);
    const runAction = (action: string, body: unknown) =>
      classifyWriteAnswer(engine, action, { status: 200, body, governanceRequest: null }, `k-${action}`);

    assert.equal(parse(runAction("cm.orders.capture", { order: { id: "ord_1", status: "open", financialStatus: "paid" } })).outcome, "applied");
    assert.equal(parse(runAction("cm.orders.capture", { order: { id: "ord_1", status: "open", financialStatus: "pending" } })).outcome, "pending");
    assert.equal(parse(runAction("cm.orders.capture", { order: { id: "ord_1", status: "open", financialStatus: "authorized" } })).outcome, "uncertain");
    assert.equal(parse(runAction("cm.orders.capture", { capture: null, order: {} })).outcome, "uncertain");

    assert.equal(parse(runAction("cm.orders.void", { order: { id: "ord_1", status: "cancelled", financialStatus: "voided" } })).outcome, "applied");
    assert.equal(parse(runAction("cm.orders.void", { order: { id: "ord_1", status: "open", financialStatus: "authorized" } })).outcome, "uncertain");

    assert.equal(parse(runAction("cm.order.cancel", { order: { id: "ord_1", status: "cancelled", financialStatus: "voided" } })).outcome, "applied");
    assert.equal(parse(runAction("cm.order.cancel", { order: null })).outcome, "uncertain");
    assert.equal(parse(runAction("cm.order.cancel", { order: { id: "ord_1", status: "open" } })).outcome, "uncertain");

    // L1 / R2-M3: bare { ok: true } or { ok: true, order: {} } on financial writes never classifies as applied.
    for (const action of ["cm.payment.refund", "cm.orders.capture", "cm.orders.void", "cm.order.cancel"] as const) {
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

    // H3: GET /approvals/:id outcome.summary projection classifies pending, refused, uncertain, and applied accurately.
    const summaryCases: [string, string, Record<string, unknown>, "applied" | "pending" | "refused" | "uncertain"][] = [
      ["refund summary pending", "cm.payment.refund", { httpStatus: 201, status: "pending", resolutionStatus: null, resolved: null, nextDueAt: null }, "pending"],
      ["refund summary httpStatus 202", "cm.payment.refund", { httpStatus: 202, status: null, resolutionStatus: null, resolved: null, nextDueAt: null }, "pending"],
      ["refund summary processing", "cm.payment.refund", { httpStatus: 200, status: "processing", resolutionStatus: null, resolved: null, nextDueAt: null }, "pending"],
      ["refund summary succeeded", "cm.payment.refund", { httpStatus: 201, status: "succeeded", resolutionStatus: null, resolved: null, nextDueAt: null }, "applied"],
      ["refund summary failed", "cm.payment.refund", { httpStatus: 201, status: "failed", resolutionStatus: null, resolved: null, nextDueAt: null }, "refused"],
      ["refund summary cancelled", "cm.payment.refund", { httpStatus: 200, status: "cancelled", resolutionStatus: null, resolved: null, nextDueAt: null }, "refused"],
      ["refund summary empty status", "cm.payment.refund", { httpStatus: 200, status: null, resolutionStatus: null, resolved: null, nextDueAt: null }, "uncertain"],
      ["recon summary confirmed resolved", "cm.payment.reconciliation_resolve", { httpStatus: 200, status: "confirmed", resolutionStatus: "resolved", resolved: true, nextDueAt: null }, "applied"],
      ["recon summary refused resolved (refund_or_void/mark_failed)", "cm.payment.reconciliation_resolve", { httpStatus: 200, status: "refused", resolutionStatus: "resolved", resolved: true, nextDueAt: null }, "applied"],
      ["recon summary ownership_bound_pending", "cm.payment.reconciliation_resolve", { httpStatus: 200, status: "reconciling", resolutionStatus: "ownership_bound_pending", resolved: false, nextDueAt: "2026-04-01T10:15:00.000Z" }, "pending"],
      ["recon summary resolved with nextDueAt", "cm.payment.reconciliation_resolve", { httpStatus: 200, status: "confirmed", resolutionStatus: "resolved", resolved: true, nextDueAt: "2026-04-01T10:15:00.000Z" }, "pending"],
      ["recon summary provider_failed", "cm.payment.reconciliation_resolve", { httpStatus: 200, status: "needs_manual_resolution", resolutionStatus: "provider_failed", resolved: false, nextDueAt: null }, "refused"],
      ["recon summary refused without resolved=true", "cm.payment.reconciliation_resolve", { httpStatus: 200, status: "refused", resolutionStatus: null, resolved: false, nextDueAt: null }, "refused"],
      ["capture summary paid", "cm.orders.capture", { httpStatus: 200, status: "paid", resolutionStatus: null, resolved: null, nextDueAt: null }, "applied"],
      ["capture summary pending", "cm.orders.capture", { httpStatus: 200, status: "pending", resolutionStatus: null, resolved: null, nextDueAt: null }, "pending"],
      ["capture summary declined", "cm.orders.capture", { httpStatus: 200, status: "declined", resolutionStatus: null, resolved: null, nextDueAt: null }, "refused"],
      ["void summary voided", "cm.orders.void", { httpStatus: 200, status: "voided", resolutionStatus: null, resolved: null, nextDueAt: null }, "applied"],
      ["void summary failed", "cm.orders.void", { httpStatus: 200, status: "failed", resolutionStatus: null, resolved: null, nextDueAt: null }, "refused"],
    ];
    for (const [label, action, summary, expected] of summaryCases) {
      const tool = toolWith((async () =>
        Response.json({ approval: { ...baseApproval, action, outcome: { ok: true, summary } } }, { status: 200 })) as typeof fetch, "commerce_approval_status");
      const parsed = parse(await tool.run({ id: approvalId }));
      assert.equal(parsed.outcome, expected, label);
    }

    // Settled detailed refund still reports applied.
    const settledDetail = toolWith((async () =>
      Response.json({
        approval: { ...baseApproval, outcome: { ok: true, detail: { status: 201, body: { refund: { id: "rf_ok", status: "succeeded" } } } } },
      }, { status: 200 })) as typeof fetch, "commerce_approval_status");
    assert.equal(parse(await settledDetail.run({ id: approvalId })).outcome, "applied");
  });
});
