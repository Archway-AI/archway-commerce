import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  formatReconciliationAmount,
  formatReconciliationList,
  parseReconciliationResolveResponse,
  resolveReconciliation,
  RESOLUTIONS,
} from "./reconciliation.ts";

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
        const provider = resolution === "bind_candidate" ? "paypal" : "stripe";
        assert.throws(
          () => parseReconciliationResolveResponse(resolvedPayload({ provider, resolution, state, providerStatus }), 200),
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
        const provider = resolution === "bind_candidate" ? "paypal" : "stripe";
        const parsed = parseReconciliationResolveResponse(
          resolvedPayload({ provider, resolution, state, providerStatus: providerStatus.toUpperCase() }),
          200,
        );
        assert.equal("resolved" in parsed && parsed.resolved, true, `${resolution} accepts ${providerStatus}`);
      }
    }

    // bind_candidate rejects non-PayPal/Braintree providers.
    assert.throws(
      () => parseReconciliationResolveResponse(
        resolvedPayload({ provider: "stripe", operation: "refund", resolution: "bind_candidate", state: "confirmed", providerStatus: "refunded" }),
        200,
      ),
      /contradictory reconciliation response/,
      "bind_candidate rejects stripe",
    );

    // Disallowed statuses per resolution without operation field.
    const rejectedByResolution: readonly [string, "confirmed" | "refused", readonly string[]][] = [
      ["bind_candidate", "confirmed", ["paid", "authorized", "voided", "captured"]],
      ["refund_or_void", "refused", ["paid", "authorized", "captured", "declined", "expired"]],
      ["mark_failed", "refused", ["requires_review", "pending", "submitted_for_settlement", "succeeded", "completed", "settled", "captured", "refunded", "mystery_status"]],
    ];

    for (const [resolution, state, statuses] of rejectedByResolution) {
      const provider = resolution === "bind_candidate" ? "paypal" : "stripe";
      for (const providerStatus of statuses) {
        assert.throws(
          () => parseReconciliationResolveResponse(resolvedPayload({ provider, resolution, state, providerStatus }), 200),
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

    // refund / external_refund (paypal/braintree allow confirm/mark_failed, refund also allows bind_candidate)
    for (const operation of ["refund", "external_refund"] as const) {
      const resolutions = operation === "external_refund" ? (["confirm"] as const) : (["confirm", "bind_candidate"] as const);
      for (const resolution of resolutions) {
        const provider = "braintree";
        for (const okStatus of ["succeeded", "completed", "refunded", "settled"] as const) {
          assert.equal(
            "resolved" in parseReconciliationResolveResponse(resolvedPayload({ provider, operation, resolution, state: "confirmed", providerStatus: okStatus }), 200),
            true,
            `${operation} ${resolution} accepts ${okStatus}`,
          );
        }
        for (const badStatus of ["paid", "authorized", "voided", "captured"] as const) {
          assert.throws(
            () => parseReconciliationResolveResponse(resolvedPayload({ provider, operation, resolution, state: "confirmed", providerStatus: badStatus }), 200),
            /contradictory reconciliation response/,
            `${operation} ${resolution} rejects ${badStatus}`,
          );
        }
      }
      if (operation === "external_refund") {
        assert.throws(
          () => parseReconciliationResolveResponse(resolvedPayload({ provider: "paypal", operation, resolution: "bind_candidate", state: "confirmed", providerStatus: "refunded" }), 200),
          /contradictory reconciliation response/,
          "external_refund forbids bind_candidate",
        );
      }
      for (const badMarkFailed of ["paid", "authorized", "succeeded", "completed", "refunded", "settled"] as const) {
        assert.throws(
          () => parseReconciliationResolveResponse(resolvedPayload({ provider: "paypal", operation, resolution: "mark_failed", state: "refused", providerStatus: badMarkFailed }), 200),
          /contradictory reconciliation response/,
          `${operation} mark_failed rejects ${badMarkFailed}`,
        );
      }
      assert.equal(
        "resolved" in parseReconciliationResolveResponse(resolvedPayload({ provider: "paypal", operation, resolution: "mark_failed", state: "refused", providerStatus: "failed" }), 200),
        true,
        `${operation} mark_failed accepts failed`,
      );
    }

    // Medium #9 & #10: refund_poll and credit allow mark_failed ONLY (forbid confirm and bind_candidate).
    for (const operation of ["refund_poll", "credit"] as const) {
      for (const forbiddenRes of ["confirm", "bind_candidate"] as const) {
        assert.throws(
          () => parseReconciliationResolveResponse(resolvedPayload({ provider: "paypal", operation, resolution: forbiddenRes, state: "confirmed", providerStatus: "refunded" }), 200),
          /contradictory reconciliation response/,
          `${operation} forbids ${forbiddenRes}`,
        );
      }
      for (const badMarkFailed of ["paid", "authorized", "succeeded", "completed", "refunded", "settled"] as const) {
        assert.throws(
          () => parseReconciliationResolveResponse(resolvedPayload({ provider: "stripe", operation, resolution: "mark_failed", state: "refused", providerStatus: badMarkFailed }), 200),
          /contradictory reconciliation response/,
          `${operation} mark_failed rejects ${badMarkFailed}`,
        );
      }
      assert.equal(
        "resolved" in parseReconciliationResolveResponse(resolvedPayload({ provider: "stripe", operation, resolution: "mark_failed", state: "refused", providerStatus: "failed" }), 200),
        true,
        `${operation} mark_failed accepts failed`,
      );
    }

    // confirm / payment / authorize / chargeMit (ONLY confirm allows refund_or_void)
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
        if (operation === "confirm") {
          assert.equal(
            "resolved" in parseReconciliationResolveResponse(resolvedPayload({ operation, resolution: "refund_or_void", state: "refused", providerStatus: okReversal }), 200),
            true,
            `${operation} refund_or_void accepts ${okReversal}`,
          );
        } else {
          assert.throws(
            () => parseReconciliationResolveResponse(resolvedPayload({ operation, resolution: "refund_or_void", state: "refused", providerStatus: okReversal }), 200),
            /contradictory reconciliation response/,
            `${operation} forbids refund_or_void`,
          );
        }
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

  test("Medium #9, #10 & Low #11: enforces provider allowlist, bind_candidate provider requirement, (provider, operation) matrix on resolved=true/false, and exact case", () => {
    const withoutProvider = (overrides: Record<string, unknown>) => {
      const payload = resolvedPayload(overrides) as Record<string, unknown>;
      delete payload.provider;
      return payload;
    };

    const invalidCases: [string, Record<string, unknown>][] = [
      ["unknown provider on resolved=true", resolvedPayload({ provider: "mystery" })],
      ["unknown provider literal 'unknown'", resolvedPayload({ provider: "unknown" })],
      ["unknown provider on resolved=false", {
        ok: true,
        operationId: "op_1",
        provider: "mystery",
        resolution: "confirm",
        state: "reconciling",
        resolutionStatus: "provider_pending",
        resolved: false,
        providerStatus: "pending",
        nextDueAt: "2026-04-01T10:15:00.000Z",
      }],
      ["bind_candidate without provider (resolved=true)", withoutProvider({ resolution: "bind_candidate", state: "confirmed", providerStatus: "refunded" })],
      ["bind_candidate without provider (resolved=false)", {
        ok: true,
        operationId: "op_1",
        resolution: "bind_candidate",
        state: "reconciling",
        resolutionStatus: "ownership_bound_pending",
        resolved: false,
        providerStatus: "pending",
        nextDueAt: "2026-04-01T10:15:00.000Z",
      }],
      ["stripe refund confirm (resolved=true)", resolvedPayload({ provider: "stripe", operation: "refund", resolution: "confirm", state: "confirmed", providerStatus: "refunded" })],
      ["adyen refund confirm (resolved=true)", resolvedPayload({ provider: "adyen", operation: "refund", resolution: "confirm", state: "confirmed", providerStatus: "refunded" })],
      ["stripe refund confirm (resolved=false)", {
        ok: true,
        operationId: "op_1",
        provider: "stripe",
        operation: "refund",
        resolution: "confirm",
        state: "reconciling",
        resolutionStatus: "provider_pending",
        resolved: false,
        providerStatus: "pending",
        nextDueAt: "2026-04-01T10:15:00.000Z",
      }],
      ["stripe external_refund confirm (resolved=true)", resolvedPayload({ provider: "stripe", operation: "external_refund", resolution: "confirm", state: "confirmed", providerStatus: "refunded" })],
      ["stripe external_refund mark_failed (resolved=true)", resolvedPayload({ provider: "stripe", operation: "external_refund", resolution: "mark_failed", state: "refused", providerStatus: "failed" })],
      ["stripe external_refund mark_failed (resolved=false)", {
        ok: true,
        operationId: "op_1",
        provider: "stripe",
        operation: "external_refund",
        resolution: "mark_failed",
        state: "needs_manual_resolution",
        resolutionStatus: "provider_failed",
        resolved: false,
        providerStatus: "failed",
        nextDueAt: null,
      }],
      ["uppercase resolution CONFIRM", resolvedPayload({ resolution: "CONFIRM" })],
      ["uppercase state CONFIRMED", resolvedPayload({ state: "CONFIRMED" })],
      ["uppercase resolutionStatus RESOLVED", resolvedPayload({ resolutionStatus: "RESOLVED" })],
    ];

    for (const [label, payload] of invalidCases) {
      assert.throws(
        () => parseReconciliationResolveResponse(payload, 200),
        Error,
        label,
      );
    }
  });

  test("P1-16: rejects HTTP 200 envelope errors (top-level and nested userErrors, error, errors, success=false, applied=false) and request-identity mismatches in parser and HTTP client", async () => {
    const base = resolvedPayload({ operationId: "op_cli_1", resolution: "confirm" });
    for (const [label, extra] of [
      ["non-empty userErrors", { userErrors: [{ field: null, message: "conflict", code: "CONFLICT" }] }],
      ["non-empty error", { error: "downstream failure" }],
      ["non-empty errors", { errors: [{ message: "ledger failed" }] }],
      ["success=false", { success: false }],
      ["applied=false", { applied: false }],
      ["nested data.userErrors", { data: { userErrors: [{ message: "nested conflict" }] } }],
      ["nested result.error", { result: { error: "nested error" } }],
      ["nested payload.error", { payload: { error: "payload error" } }],
      ["nested response.userErrors", { response: { userErrors: [{ message: "response error" }] } }],
      ["nested data.ok=false", { data: { ok: false } }],
      ["nested result.success=false", { result: { success: false } }],
    ] as const) {
      const badPayload = { ...base, ...extra };
      assert.throws(() => parseReconciliationResolveResponse(badPayload, 200), /contains error/, label);
      await assert.rejects(
        () => resolveReconciliation({
          apiUrl: "http://127.0.0.1:4318",
          orgId: "00000000-0000-4000-8000-000000000001",
          token: "secret-tok",
          operationId: "op_cli_1",
          resolution: "confirm",
          reason: "verify envelope error",
          idempotencyKey: "recon-env-err",
          fetch: (async () => Response.json(badPayload, { status: 200 })) as typeof fetch,
        }),
        /contains error/,
        `${label} (HTTP client)`,
      );
    }

    // Mismatched operationId and resolution rejected by parser and HTTP client.
    assert.throws(
      () => parseReconciliationResolveResponse(base, 200, undefined, { operationId: "op_different", resolution: "confirm" }),
      /does not match requested operationId/,
    );
    assert.throws(
      () => parseReconciliationResolveResponse(base, 200, undefined, { operationId: "op_cli_1", resolution: "mark_failed" }),
      /does not match requested resolution/,
    );
    await assert.rejects(
      () => resolveReconciliation({
        apiUrl: "http://127.0.0.1:4318",
        orgId: "00000000-0000-4000-8000-000000000001",
        token: "secret-tok",
        operationId: "op_different",
        resolution: "confirm",
        reason: "verify opId mismatch",
        idempotencyKey: "recon-opid-mm",
        fetch: (async () => Response.json(base, { status: 200 })) as typeof fetch,
      }),
      /does not match requested operationId/,
    );
    await assert.rejects(
      () => resolveReconciliation({
        apiUrl: "http://127.0.0.1:4318",
        orgId: "00000000-0000-4000-8000-000000000001",
        token: "secret-tok",
        operationId: "op_cli_1",
        resolution: "mark_failed",
        reason: "verify resolution mismatch",
        idempotencyKey: "recon-res-mm",
        fetch: (async () => Response.json(base, { status: 200 })) as typeof fetch,
      }),
      /does not match requested resolution/,
    );
  });

  test("matches 100% of shared src/payments/reconciliation-contract.fixtures.json across parser and HTTP client (P1-16)", async (t) => {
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
        payload: Record<string, unknown> & { operationId?: string; resolution?: string; resolved: boolean };
      }[];
    };

    assert.ok(fixtures.resolveResponseCases.length >= 75, "expected full shared resolveResponseCases corpus");
    const seenIds = new Set<string>();
    for (const tc of fixtures.resolveResponseCases) {
      assert.equal(seenIds.has(tc.id), false, `duplicate resolveResponseCases id: ${tc.id}`);
      seenIds.add(tc.id);
      const expected = tc.request ? { operationId: tc.request.operationId, resolution: tc.request.resolution } : undefined;
      const reqOperationId = tc.request?.operationId ?? (typeof tc.payload.operationId === "string" ? tc.payload.operationId : "op_1");
      const reqResolution = tc.request?.resolution
        ?? (typeof tc.payload.resolution === "string" && (RESOLUTIONS as readonly string[]).includes(tc.payload.resolution)
          ? tc.payload.resolution
          : "confirm");

      if (tc.expectValid) {
        const parsed = parseReconciliationResolveResponse(tc.payload, 200, undefined, expected);
        assert.equal("resolved" in parsed && parsed.resolved, tc.payload.resolved, `${tc.id}: ${tc.description}`);
        const viaHttp = await resolveReconciliation({
          apiUrl: "http://127.0.0.1:4318",
          orgId: "00000000-0000-4000-8000-000000000001",
          token: "tok",
          operationId: reqOperationId,
          resolution: reqResolution,
          providerReferenceId: reqResolution === "bind_candidate" ? "ref_1" : undefined,
          reason: "shared fixture verification",
          idempotencyKey: `fixture-${tc.id}`,
          fetch: (async () => Response.json(tc.payload, { status: 200 })) as typeof fetch,
        });
        assert.equal("resolved" in viaHttp.response && viaHttp.response.resolved, tc.payload.resolved, `${tc.id} (HTTP): ${tc.description}`);
      } else {
        assert.throws(
          () => parseReconciliationResolveResponse(tc.payload, 200, undefined, expected),
          Error,
          `${tc.id} (${tc.description}) must be rejected by parser`,
        );
        await assert.rejects(
          () => resolveReconciliation({
            apiUrl: "http://127.0.0.1:4318",
            orgId: "00000000-0000-4000-8000-000000000001",
            token: "tok",
            operationId: reqOperationId,
            resolution: reqResolution,
            providerReferenceId: reqResolution === "bind_candidate" ? "ref_1" : undefined,
            reason: "shared fixture verification",
            idempotencyKey: `fixture-${tc.id}`,
            fetch: (async () => Response.json(tc.payload, { status: 200 })) as typeof fetch,
          }),
          Error,
          `${tc.id} (${tc.description}) must be rejected by HTTP client`,
        );
      }
    }
  });
});

describe("reconciliation human-readable currency formatting", () => {
  test("formats 2-decimal, 0-decimal, and 3-decimal currencies in major and minor units without float precision loss", () => {
    assert.equal(formatReconciliationAmount(2750, "CAD"), "27.50 CAD (2750 minor)");
    assert.equal(formatReconciliationAmount("2750", "cad"), "27.50 CAD (2750 minor)");
    assert.equal(formatReconciliationAmount(5, "USD"), "0.05 USD (5 minor)");
    assert.equal(formatReconciliationAmount(0, "EUR"), "0.00 EUR (0 minor)");
    assert.equal(formatReconciliationAmount(-2750, "CAD"), "-27.50 CAD (-2750 minor)");
    assert.equal(formatReconciliationAmount(500, "JPY"), "500 JPY (500 minor)");
    assert.equal(formatReconciliationAmount("12000", "KRW"), "12000 KRW (12000 minor)");
    assert.equal(formatReconciliationAmount(1250, "KWD"), "1.250 KWD (1250 minor)");
    assert.equal(formatReconciliationAmount("50", "BHD"), "0.050 BHD (50 minor)");
    assert.equal(formatReconciliationAmount("900719925474099301", "USD"), "9007199254740993.01 USD (900719925474099301 minor)");
    assert.equal(formatReconciliationAmount("2750", null), "2750 minor");
    assert.equal(formatReconciliationAmount(null, "USD"), null);
  });

  test("formatReconciliationList renders major + minor amounts on operations and candidates", () => {
    const text = formatReconciliationList({
      items: [
        {
          operationId: "op_cad",
          provider: "stripe",
          kind: "refund",
          state: "needs_manual_resolution",
          amountMinor: "2750",
          currency: "CAD",
          candidates: [
            { id: "cand_jpy", status: "settled", amountMinor: 500, currency: "JPY" },
            { id: "cand_kwd", status: "settled", amountMinor: 1250, currency: "KWD" },
          ],
        },
      ],
    });
    assert.match(text, /- op_cad \[stripe\/refund\] state=needs_manual_resolution amount=27\.50 CAD \(2750 minor\)/);
    assert.match(text, /\* cand_jpy status=settled amount=500 JPY \(500 minor\)/);
    assert.match(text, /\* cand_kwd status=settled amount=1\.250 KWD \(1250 minor\)/);
  });
});
