import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseReconciliationResolveResponse } from "./reconciliation.ts";

function resolvedPayload(overrides: Record<string, unknown>) {
  return {
    ok: true,
    operationId: "op_recon_1",
    provider: "stripe",
    resolution: "confirm",
    state: "confirmed",
    resolutionStatus: "resolved",
    resolved: true,
    providerStatus: "paid",
    nextDueAt: null,
    ...overrides,
  };
}

describe("CLI reconciliation canonical positive allowlist (P1-10)", () => {
  const v6Probes = [
    "cancelled",
    "canceled",
    "authorization_expired",
    "payment_failed",
    "requires_review",
    "pending",
    "submitted_for_settlement",
    "failed",
    "some_unknown_provider_status",
  ] as const;

  test("rejects every v6 probe on confirm, bind_candidate, and refund_or_void", () => {
    for (const providerStatus of v6Probes) {
      for (const [resolution, state] of [
        ["confirm", "confirmed"],
        ["bind_candidate", "confirmed"],
        ["refund_or_void", "refused"],
      ] as const) {
        assert.throws(
          () => parseReconciliationResolveResponse(resolvedPayload({ resolution, state, providerStatus }), 200),
          /contradictory reconciliation response/,
          `${resolution} must reject ${providerStatus}`,
        );
      }
    }
  });

  test("enforces exact base positive allowlists per resolution", () => {
    const allowedByResolution: readonly [string, "confirmed" | "refused", readonly string[]][] = [
      ["confirm", "confirmed", ["paid", "authorized", "voided", "succeeded", "completed", "settled", "captured", "refunded"]],
      ["bind_candidate", "confirmed", ["succeeded", "completed", "refunded", "settled"]],
      ["refund_or_void", "refused", ["refunded", "voided", "succeeded", "completed", "settled"]],
      ["mark_failed", "refused", [
        "failed", "declined", "denied", "voided", "expired", "canceled", "cancelled", "refused", "rejected",
        "settlement_declined", "processor_declined", "gateway_rejected", "authorization_expired", "payment_failed",
        "not_found", "absent", "authorized", "paid",
      ]],
    ];

    for (const [resolution, state, statuses] of allowedByResolution) {
      for (const providerStatus of statuses) {
        const parsed = parseReconciliationResolveResponse(
          resolvedPayload({ resolution, state, providerStatus: providerStatus.toUpperCase() }),
          200,
        );
        assert.equal("resolved" in parsed && parsed.resolved, true, `${resolution} accepts ${providerStatus}`);
      }
    }

    // Disallowed statuses per resolution without operation field.
    const rejectedByResolution: readonly [string, "confirmed" | "refused", readonly string[]][] = [
      ["bind_candidate", "confirmed", ["paid", "authorized", "voided", "captured"]],
      ["refund_or_void", "refused", ["paid", "authorized", "captured", "declined", "expired"]],
      ["mark_failed", "refused", ["requires_review", "pending", "submitted_for_settlement", "succeeded", "completed", "settled", "captured", "refunded", "mystery_status"]],
    ];

    for (const [resolution, state, statuses] of rejectedByResolution) {
      for (const providerStatus of statuses) {
        assert.throws(
          () => parseReconciliationResolveResponse(resolvedPayload({ resolution, state, providerStatus }), 200),
          /contradictory reconciliation response/,
          `${resolution} rejects ${providerStatus}`,
        );
      }
    }
  });

  test("enforces operation-family narrowing when operation is present on resolve response", () => {
    // capture / order_capture
    for (const operation of ["capture", "order_capture"] as const) {
      for (const okStatus of ["paid", "settled", "captured", "completed", "succeeded"] as const) {
        assert.equal(
          "resolved" in parseReconciliationResolveResponse(resolvedPayload({ operation, resolution: "confirm", state: "confirmed", providerStatus: okStatus }), 200),
          true,
          `${operation} confirm accepts ${okStatus}`,
        );
        assert.throws(
          () => parseReconciliationResolveResponse(resolvedPayload({ operation, resolution: "mark_failed", state: "refused", providerStatus: okStatus }), 200),
          /contradictory reconciliation response/,
          `${operation} mark_failed rejects ${okStatus}`,
        );
      }
      for (const badConfirm of ["authorized", "voided", "refunded"] as const) {
        assert.throws(
          () => parseReconciliationResolveResponse(resolvedPayload({ operation, resolution: "confirm", state: "confirmed", providerStatus: badConfirm }), 200),
          /contradictory reconciliation response/,
          `${operation} confirm rejects ${badConfirm}`,
        );
      }
      assert.equal(
        "resolved" in parseReconciliationResolveResponse(resolvedPayload({ operation, resolution: "mark_failed", state: "refused", providerStatus: "authorized" }), 200),
        true,
        `${operation} mark_failed accepts authorized`,
      );
    }

    // void / order_void
    for (const operation of ["void", "order_void"] as const) {
      assert.equal(
        "resolved" in parseReconciliationResolveResponse(resolvedPayload({ operation, resolution: "confirm", state: "confirmed", providerStatus: "voided" }), 200),
        true,
        `${operation} confirm accepts voided`,
      );
      for (const badConfirm of ["paid", "authorized", "succeeded", "completed", "settled", "captured", "refunded"] as const) {
        assert.throws(
          () => parseReconciliationResolveResponse(resolvedPayload({ operation, resolution: "confirm", state: "confirmed", providerStatus: badConfirm }), 200),
          /contradictory reconciliation response/,
          `${operation} confirm rejects ${badConfirm}`,
        );
      }
      for (const badMarkFailed of ["voided", "canceled", "cancelled"] as const) {
        assert.throws(
          () => parseReconciliationResolveResponse(resolvedPayload({ operation, resolution: "mark_failed", state: "refused", providerStatus: badMarkFailed }), 200),
          /contradictory reconciliation response/,
          `${operation} mark_failed rejects ${badMarkFailed}`,
        );
      }
      for (const okMarkFailed of ["authorized", "paid", "failed", "declined"] as const) {
        assert.equal(
          "resolved" in parseReconciliationResolveResponse(resolvedPayload({ operation, resolution: "mark_failed", state: "refused", providerStatus: okMarkFailed }), 200),
          true,
          `${operation} mark_failed accepts ${okMarkFailed}`,
        );
      }
    }

    // refund / refund_poll / credit / external_refund
    for (const operation of ["refund", "refund_poll", "credit", "external_refund"] as const) {
      for (const resolution of ["confirm", "bind_candidate"] as const) {
        for (const okStatus of ["succeeded", "completed", "refunded", "settled"] as const) {
          assert.equal(
            "resolved" in parseReconciliationResolveResponse(resolvedPayload({ operation, resolution, state: "confirmed", providerStatus: okStatus }), 200),
            true,
            `${operation} ${resolution} accepts ${okStatus}`,
          );
        }
        for (const badStatus of ["paid", "authorized", "voided", "captured"] as const) {
          assert.throws(
            () => parseReconciliationResolveResponse(resolvedPayload({ operation, resolution, state: "confirmed", providerStatus: badStatus }), 200),
            /contradictory reconciliation response/,
            `${operation} ${resolution} rejects ${badStatus}`,
          );
        }
      }
      for (const badMarkFailed of ["paid", "authorized", "succeeded", "completed", "refunded", "settled"] as const) {
        assert.throws(
          () => parseReconciliationResolveResponse(resolvedPayload({ operation, resolution: "mark_failed", state: "refused", providerStatus: badMarkFailed }), 200),
          /contradictory reconciliation response/,
          `${operation} mark_failed rejects ${badMarkFailed}`,
        );
      }
      assert.equal(
        "resolved" in parseReconciliationResolveResponse(resolvedPayload({ operation, resolution: "mark_failed", state: "refused", providerStatus: "failed" }), 200),
        true,
        `${operation} mark_failed accepts failed`,
      );
    }

    // confirm / payment / authorize / chargeMit
    for (const operation of ["confirm", "payment", "authorize", "chargeMit"] as const) {
      for (const okStatus of ["paid", "settled", "captured", "completed", "succeeded"] as const) {
        assert.equal(
          "resolved" in parseReconciliationResolveResponse(resolvedPayload({ operation, resolution: "confirm", state: "confirmed", providerStatus: okStatus }), 200),
          true,
          `${operation} confirm accepts ${okStatus}`,
        );
      }
      if (operation === "chargeMit") {
        assert.throws(
          () => parseReconciliationResolveResponse(resolvedPayload({ operation, resolution: "confirm", state: "confirmed", providerStatus: "authorized" }), 200),
          /contradictory reconciliation response/,
          "chargeMit confirm rejects authorized",
        );
      } else {
        assert.equal(
          "resolved" in parseReconciliationResolveResponse(resolvedPayload({ operation, resolution: "confirm", state: "confirmed", providerStatus: "authorized" }), 200),
          true,
          `${operation} confirm accepts authorized`,
        );
      }
      for (const badConfirm of ["voided", "refunded"] as const) {
        assert.throws(
          () => parseReconciliationResolveResponse(resolvedPayload({ operation, resolution: "confirm", state: "confirmed", providerStatus: badConfirm }), 200),
          /contradictory reconciliation response/,
          `${operation} confirm rejects ${badConfirm}`,
        );
      }
      for (const okReversal of ["refunded", "voided", "succeeded", "completed", "settled"] as const) {
        assert.equal(
          "resolved" in parseReconciliationResolveResponse(resolvedPayload({ operation, resolution: "refund_or_void", state: "refused", providerStatus: okReversal }), 200),
          true,
          `${operation} refund_or_void accepts ${okReversal}`,
        );
      }
      for (const badMarkFailed of ["paid", "authorized", "succeeded", "completed", "settled", "captured", "refunded"] as const) {
        assert.throws(
          () => parseReconciliationResolveResponse(resolvedPayload({ operation, resolution: "mark_failed", state: "refused", providerStatus: badMarkFailed }), 200),
          /contradictory reconciliation response/,
          `${operation} mark_failed rejects ${badMarkFailed}`,
        );
      }
      assert.equal(
        "resolved" in parseReconciliationResolveResponse(resolvedPayload({ operation, resolution: "mark_failed", state: "refused", providerStatus: "authorization_expired" }), 200),
        true,
        `${operation} mark_failed accepts authorization_expired`,
      );
    }
  });
});
