import { describe, expect, test } from "vitest";
import { atTime, classify, inspectRefundPayload, keyAfter, notSentOrStartOverText, notSentText, refusalText, resumedText, sentence, staleText, unknownText, type Answer } from "../../src/lib/action-outcome.ts";

const answer = (status: number, body: Record<string, unknown> | null, over: Partial<Answer> = {}): Answer => ({
  ok: status < 400, status, data: body, pending: null, error: typeof body?.error === "string" ? body.error : status < 400 ? null : `Request failed (${status})`, ...over,
});

test("a sentence ends in exactly one full stop", () => {
  expect(sentence("It failed")).toBe("It failed.");
  expect(sentence("It failed.")).toBe("It failed.");
  expect(sentence("It failed. ")).toBe("It failed.");
  expect(sentence("Why?")).toBe("Why?");
});

describe("an answer is done, refused or unknown, and nothing else", () => {
  const table: [string, Answer | null, string][] = [
    ["201 created", answer(201, { id: "x" }), "done"],
    ["200 replay", answer(200, {}), "done"],
    ["a call that threw (network drop, abort)", null, "unknown:lost"],
    ["500", answer(500, { error: "boom" }), "unknown:server"],
    ["502 with the engine's own sentence", answer(502, { error: "Stripe did not confirm the payment link. Send it again with the same Idempotency-Key." }), "unknown:server"],
    ["503 from the proxy when the engine is down", answer(503, { error: "Commerce engine is unreachable." }), "unknown:server"],
    ["409 in_progress", answer(409, { error: "in_progress" }), "unknown:running"],
    ["409 executed_by_base: the request is with Base", answer(409, { error: "executed_by_base" }), "unknown:base"],
    ["409 idempotency_conflict: an earlier try of this key is open", answer(409, { error: "that idempotency key was already used for a different action or different parameters", code: "idempotency_conflict" }), "unknown:mismatch"],
    ["409 version conflict", answer(409, { error: "Version conflict. The current version is 2." }), "stale"],
    ["409 request_failed", answer(409, { error: "request_failed" }), "refused"],
    ["409 an engine sentence", answer(409, { error: "The order cannot accept a manual payment in its current state." }), "refused"],
    ["400", answer(400, { error: "trackingUrl must be an http or https URL" }), "refused"],
    // Nothing is open yet, so a refusal of the first try is definite whoever said it: the request did not run.
    ["401 on a first try", answer(401, { error: "Not signed in." }), "refused"],
    ["403 on a first try", answer(403, { error: "Cross-site write refused." }), "refused"],
    ["404", answer(404, { error: "order not found" }), "refused"],
    ["422", answer(422, { error: "Amount is too large." }), "refused"],
    ["429 on a first try", answer(429, { error: "Too many requests." }), "refused"],
  ];
  test.each(table)("%s", (_name, a, want) => {
    const o = classify(a);
    expect(o.kind === "unknown" ? `unknown:${o.why}` : o.kind).toBe(want);
  });

  test("a 202 held for approval is neither done nor unknown", () => {
    const o = classify(answer(202, { status: "pending_approval" }, { pending: { requestId: "r1", reason: "Needs an owner" } }));
    expect(o).toEqual({ kind: "pending", pending: { requestId: "r1", reason: "Needs an owner" } });
  });

  test("HTTP 201 refund payloads require explicit settled status and fail closed on missing, null, or unrecognized status", () => {
    expect(classify(answer(201, { refund: { id: "rf_ok", status: "succeeded" } }))).toEqual({ kind: "done" });
    expect(classify(answer(201, { refund: { id: "rf_settled", status: "settled" } }))).toEqual({ kind: "done" });
    expect(classify(answer(201, { refund: { id: "rf_completed", status: "completed" } }))).toEqual({ kind: "done" });

    // Omitted refund.status must fail closed as provider_pending, never done.
    const omitted = classify(answer(201, { refund: { id: "rf_missing_status" } }));
    expect(omitted).toEqual({ kind: "unknown", why: "provider_pending", detail: "unknown" });
    expect(keyAfter(omitted)).toBe("keep");

    for (const status of ["pending", "processing", "submitted_for_settlement", "in_review", "unknown", "", null]) {
      const outcome = classify(answer(201, { refund: { id: "rf_wait", status } }));
      expect(outcome, String(status)).toEqual({
        kind: "unknown",
        why: "provider_pending",
        detail: status && status.trim() ? status : "unknown",
      });
      expect(keyAfter(outcome), String(status)).toBe("keep");
    }

    for (const status of ["failed", "cancelled", "canceled", "refused", "declined"]) {
      const outcome = classify(answer(201, { refund: { id: "rf_bad", status } }));
      expect(outcome.kind, status).toBe("refused");
      expect(keyAfter(outcome), status).toBe("replace");
    }

    expect(classify(answer(202, { status: "pending_approval", approvalId: "apr-9", reason: "Over limit" }))).toEqual({
      kind: "pending",
      pending: { requestId: "apr-9", reason: "Over limit" },
    });

    // Non-refund responses with a top-level status field stay done.
    expect(classify(answer(201, { id: "ord_1", status: "pending" }))).toEqual({ kind: "done" });
  });

  test("provider_pending unknownText explains the refund is pending at the provider and not settled", () => {
    const text = unknownText("the refund", "provider_pending", "submitted_for_settlement");
    expect(text).toContain("submitted for settlement");
    expect(text).toContain("has not settled yet");
    expect(text).toContain("Payment reconciliation");
    expect(text).not.toMatch(/failed|did not go through|\.\./i);
  });

  test("P1-8: inspectRefundPayload and classify reject incomplete, duplicated, blank, or contradictory multi-leg payloads as non-settled", () => {
    const leg1Ok = { refundId: "r1", provider: "stripe", status: "succeeded", amountMinor: "1500" };
    const leg2Ok = { refundId: "r2", provider: "stripe", status: "succeeded", amountMinor: "1000" };
    const leg2Pending = { refundId: "r2", provider: "stripe", status: "pending", amountMinor: "1000" };
    const leg2Failed = { refundId: "r2", provider: "stripe", status: "failed", amountMinor: "1000" };

    // 1. 2 declared refundIds ["r1", "r2"] with ONLY r1 succeeded leg -> NOT settled!
    const missingLegPayload = {
      refund: { id: "r1", status: "succeeded", refundIds: ["r1", "r2"], legs: [leg1Ok] },
    };
    expect(inspectRefundPayload(missingLegPayload)).toMatchObject({ kind: "uncertain", providerStatus: "incomplete_legs" });
    const missingOutcome = classify(answer(201, missingLegPayload));
    expect(missingOutcome.kind).toBe("unknown");
    expect(keyAfter(missingOutcome)).toBe("keep");

    // 2. 2 declared refundIds ["r1", "r2"] with DUPLICATE r1 succeeded legs (r2 absent) -> NOT settled!
    const dupLegPayload = {
      refund: { id: "r1", status: "succeeded", refundIds: ["r1", "r2"], legs: [leg1Ok, { ...leg1Ok }] },
    };
    expect(inspectRefundPayload(dupLegPayload)).toMatchObject({ kind: "uncertain", providerStatus: "inconsistent" });
    const dupOutcome = classify(answer(201, dupLegPayload));
    expect(dupOutcome.kind).toBe("unknown");
    expect(keyAfter(dupOutcome)).toBe("keep");

    // 3. Duplicate leg IDs even without refundIds, conflicting duplicate statuses, blank leg refundId, empty legs, extra undeclared leg, and duplicate refundIds -> NEVER settled!
    for (const badPayload of [
      { refund: { id: "r1", status: "succeeded", legs: [leg1Ok, { ...leg1Ok }] } },
      { refund: { id: "r1", status: "succeeded", legs: [leg1Ok, { ...leg1Ok, status: "failed" }] } },
      { refund: { id: "r1", status: "succeeded", refundIds: ["r1", "r2"], legs: [leg1Ok, { refundId: "   ", provider: "stripe", status: "succeeded", amountMinor: "1000" }] } },
      { refund: { id: "r1", status: "succeeded", refundIds: ["r1", "r2"], legs: [] } },
      { refund: { id: "r1", status: "succeeded", refundIds: ["r1"], legs: [leg1Ok, leg2Ok] } },
      { refund: { id: "r1", status: "succeeded", refundIds: ["r1", "r1"], legs: [leg1Ok] } },
      { refund: { id: "r1", status: "succeeded", refundIds: ["r1", ""], legs: [leg1Ok] } },
      { refund: { id: "r1", status: "succeeded" }, status: "pending" },
      { refund: { id: "r1", status: "succeeded", refundIds: ["r1", "r2"], legs: [leg1Ok, leg2Ok] }, refundIds: ["r1"] },
    ]) {
      const inspected = inspectRefundPayload(badPayload);
      expect(inspected.kind, JSON.stringify(badPayload)).toBe("uncertain");
      const classified = classify(answer(201, badPayload));
      expect(classified.kind, JSON.stringify(badPayload)).toBe("unknown");
      expect(keyAfter(classified), JSON.stringify(badPayload)).toBe("keep");
    }

    // 4. 2 declared refundIds ["r1", "r2"] with r1 succeeded + r2 pending -> pending_provider!
    const pendingPayload = {
      refund: { id: "r1", status: "succeeded", refundIds: ["r1", "r2"], legs: [leg1Ok, leg2Pending] },
    };
    expect(inspectRefundPayload(pendingPayload)).toMatchObject({
      kind: "pending_provider",
      providerStatus: "pending",
      refundIds: ["r1", "r2"],
    });
    expect(classify(answer(201, pendingPayload))).toEqual({
      kind: "unknown",
      why: "provider_pending",
      detail: "pending",
    });

    // 5. 2 declared refundIds ["r1", "r2"] with r1 succeeded + r2 failed -> failed!
    const failedPayload = {
      refund: { id: "r1", status: "succeeded", refundIds: ["r1", "r2"], legs: [leg1Ok, leg2Failed] },
    };
    expect(inspectRefundPayload(failedPayload)).toMatchObject({
      kind: "failed",
      providerStatus: "failed",
      refundIds: ["r1", "r2"],
    });
    expect(classify(answer(201, failedPayload)).kind).toBe("refused");

    // 6. 2 declared refundIds ["r1", "r2"] with r1 succeeded + r2 succeeded -> settled!
    const settledPayload = {
      refund: { id: "r1", status: "succeeded", refundIds: ["r1", "r2"], legs: [leg1Ok, leg2Ok] },
    };
    expect(inspectRefundPayload(settledPayload)).toEqual({
      kind: "settled",
      refundId: "r1",
      providerStatus: "succeeded",
      refundIds: ["r1", "r2"],
      legs: [leg1Ok, leg2Ok],
    });
    expect(classify(answer(201, settledPayload))).toEqual({ kind: "done" });

    // High #6: multi-ID or mismatched refundIds WITHOUT legs MUST fail closed as incomplete_legs / uncertain (NEVER settled!).
    for (const missingLegsPayload of [
      { refund: { id: "rf_1", status: "succeeded" }, refundIds: ["rf_1", "rf_2"] },
      { refund: { id: "rf_1", status: "succeeded", refundIds: ["rf_1", "rf_2"] } },
      { refund: { id: "rf_1", status: "succeeded" }, refundIds: ["rf_2"] },
      { refund: { id: "rf_1", status: "succeeded", refundIds: ["rf_2"] } },
    ]) {
      expect(inspectRefundPayload(missingLegsPayload), JSON.stringify(missingLegsPayload)).toMatchObject({
        kind: "uncertain",
        providerStatus: "incomplete_legs",
      });
      const outcome = classify(answer(201, missingLegsPayload));
      expect(outcome.kind, JSON.stringify(missingLegsPayload)).toBe("unknown");
      expect(keyAfter(outcome), JSON.stringify(missingLegsPayload)).toBe("keep");
    }

    // Matching single-ID refundIds without legs stays settled; pending multi-ID without legs stays pending_provider.
    expect(inspectRefundPayload({ refund: { id: "rf_1", status: "succeeded" }, refundIds: ["rf_1"] })).toEqual({
      kind: "settled",
      refundId: "rf_1",
      providerStatus: "succeeded",
      refundIds: ["rf_1"],
    });
    expect(inspectRefundPayload({ refund: { id: "rf_1", status: "pending" }, refundIds: ["rf_1", "rf_2"] })).toMatchObject({
      kind: "pending_provider",
      refundId: "rf_1",
      providerStatus: "pending",
      refundIds: ["rf_1", "rf_2"],
    });
  });
});

describe("while an earlier try is unknown, only the engine's answer about that request settles it (LOOPFIX4)", () => {
  const open = { requestId: null };
  const named = (status: number, body: Record<string, unknown>, requestId: string) => answer(status, body, { requestId });
  const table: [string, Answer, string][] = [
    ["401: the session ended; the engine was not asked", answer(401, { error: "Not signed in." }), "unknown:elsewhere"],
    ["403 from the front door", answer(403, { error: "Cross-site write refused." }), "unknown:elsewhere"],
    ["429 from a proxy", answer(429, { error: "Too many requests." }), "unknown:elsewhere"],
    ["404 from a proxy", answer(404, { error: "Not found" }), "unknown:elsewhere"],
    ["400 the engine raised before it made a request (no request named)", answer(400, { error: "Amount is too large." }), "unknown:elsewhere"],
    ["409 stale with no request named", answer(409, { error: "Version conflict. The current version is 3." }), "unknown:elsewhere"],
    ["409 request_failed naming the request: the engine's definite no", named(409, { error: "request_failed" }, "req-1"), "refused"],
    ["409 stale naming the request", named(409, { error: "Version conflict. The current version is 3." }, "req-1"), "stale"],
    ["400 naming the request", named(400, { error: "Amount is too large." }, "req-1"), "refused"],
    ["done", answer(201, {}), "done"],
    ["a lost answer again", null as unknown as Answer, "unknown:lost"],
    ["500 stays unknown for its own reason", answer(502, { error: "boom" }), "unknown:server"],
  ];
  test.each(table)("%s", (_name, a, want) => {
    const o = classify(a === null ? null : a, open);
    expect(o.kind === "unknown" ? `unknown:${o.why}` : o.kind).toBe(want);
  });

  test("a refusal that names another request than the one held does not settle it", () => {
    expect(classify(answer(409, { error: "request_failed" }, { requestId: "req-2" }), { requestId: "req-1" }).kind).toBe("unknown");
    expect(classify(answer(409, { error: "request_failed" }, { requestId: "req-1" }), { requestId: "req-1" }).kind).toBe("refused");
  });

  test("the sentence says what the answer said, that it was not about the request, and that pressing again is safe", () => {
    const o = classify(answer(401, { error: "Not signed in." }), open);
    expect(o).toEqual({ kind: "unknown", why: "elsewhere", detail: "Not signed in." });
    const text = unknownText("the refund", "elsewhere", "Not signed in.");
    expect(text).toMatch(/^Not signed in\. That was not the engine's answer about the refund/);
    expect(text).toMatch(/sign in again/);
    expect(text).toMatch(/the same request is sent, so it cannot happen twice/);
    expect(text).not.toMatch(/failed|did not go through|\.\./i);
    // An answer with no sentence (a bare code) is not quoted.
    expect(unknownText("the refund", "elsewhere")).toMatch(/^That did not go through\. That was not the engine's answer about the refund/);
  });

  test("the key stays through that answer, locked", () => {
    expect(keyAfter(classify(answer(429, { error: "Too many requests." }), open))).toBe("keep");
    expect(keyAfter(classify(answer(429, { error: "Too many requests." }), null))).toBe("replace");
  });
});

describe("the Idempotency-Key survives every open outcome and is replaced after a definite one (lesson 37)", () => {
  test.each([
    ["a lost answer", null, "keep"],
    ["a 5xx", answer(503, { error: "Commerce engine is unreachable." }), "keep"],
    ["still running", answer(409, { error: "in_progress" }), "keep"],
    ["held for approval", answer(202, { status: "pending_approval" }, { pending: { requestId: "r1", reason: "x" } }), "keep"],
    ["Base has it", answer(409, { error: "executed_by_base" }), "keep"],
    ["the key met other parameters", answer(409, { error: "…", code: "idempotency_conflict" }), "keep"],
    // Done replaces too: a deliberate second refund or comment is a new request, not a replay of the first.
    ["done", answer(201, {}), "replace"],
    ["a refusal", answer(400, { error: "Amount is too large." }), "replace"],
    ["a stale page", answer(409, { error: "Version conflict. The current version is 3." }), "replace"],
    ["a failed request", answer(409, { error: "request_failed" }), "replace"],
  ])("%s: %s", (_name, a, want) => {
    expect(keyAfter(classify(a as Answer | null))).toBe(want);
  });
});

describe("what the merchant reads", () => {
  test("no refusal shows a bare engine code", () => {
    for (const error of ["request_failed", "request_rejected", "request_expired", "request_closed", "in_progress", "request_failed.", "some_code"]) {
      const text = refusalText({ error, status: 409, data: { error } });
      expect(text, error).not.toMatch(/^[a-z_]+\.?$/);
      expect(text, error).not.toMatch(/request_|in_progress|some_code/);
      expect(text, error).not.toMatch(/\.\./);
    }
    expect(refusalText({ error: "request_failed", status: 409, data: null })).toBe("The engine could not complete that request. Reload the order to see where it stands before you try again.");
  });

  test("an engine sentence passes through with one full stop; a governance code gives way to its sentence", () => {
    expect(refusalText({ error: "The order cannot accept a manual payment in its current state", status: 409, data: null })).toBe("The order cannot accept a manual payment in its current state.");
    expect(refusalText({ error: "the draft needs the customer's email before it can be completed", status: 409, data: { code: "something" } })).toBe("the draft needs the customer's email before it can be completed.");
    expect(refusalText({ error: "", status: 400, data: null })).toBe("That did not go through. Reload the page and try again.");
  });

  test("a stale page names what changed and never quotes the version", () => {
    expect(staleText("order")).toBe("This order changed since you opened it.");
    expect(staleText("draft")).toBe("This draft changed since you opened it.");
    expect(staleText("draft")).not.toMatch(/version/i);
  });

  test("an unknown outcome says it could not be confirmed, says the page was re-read, and never calls it a failure", () => {
    const lost = unknownText("the refund", "lost");
    expect(lost).toBe("We could not confirm whether the refund went through. The page was reloaded to show the latest. If it is not there, press the button again: the same request is sent, so it cannot happen twice.");
    expect(unknownText("the refund", "server")).toBe(lost);
    expect(unknownText("the comment", "running")).toMatch(/^The comment is still being recorded\./);
    expect(unknownText("the payment", "base")).toMatch(/^The payment is run by Base/);
    expect(unknownText("the refund", "mismatch")).toMatch(/^We could not confirm an earlier try of the refund\./);
    for (const why of ["lost", "server", "running", "base", "mismatch"] as const) {
      const text = unknownText("the refund", why);
      expect(text, why).not.toMatch(/failed|did not go through|check your connection|\.\./i);
    }
  });

  test("a changed form is not sent while an outcome is unknown, and the text says how to settle the earlier one", () => {
    const at = Date.UTC(2026, 11, 8, 14, 3);
    const text = notSentText(at);
    expect(text).toMatch(/^Your earlier request could not be confirmed, so this one was not sent\./);
    expect(text).toContain(atTime(at));
    expect(text).toMatch(/Set the form back to what you sent/);
    expect(text).toMatch(/the same request is sent, so it cannot happen twice/);
  });

  test("a screen that opens on an unknown outcome says when it was sent and that pressing again is safe", () => {
    const at = Date.UTC(2026, 11, 8, 14, 3);
    const text = resumedText("the refund", at);
    expect(text).toMatch(/^An earlier try of the refund, sent at .+, could not be confirmed\./);
    expect(text).toContain(atTime(at));
    expect(text).toMatch(/press the button again with the same details: the same request is sent, so it cannot happen twice\.$/);
    expect(text).not.toMatch(/failed|did not go through|\.\./i);
  });
});

describe("an engine refusal that names no request is a dead end for the held request (LOOPFIX5 FU1)", () => {
  const open = { requestId: null };
  // What the engine's own 4xx bodies look like through the proxy: `userErrors` beside `error`. The front door's refusals never have them.
  const engine = (status: number, error: string) => answer(status, { error, userErrors: [{ field: null, message: error, code: "INVALID" }] });

  test("the engine refused the same request again and has no request under the key: unknown for the page, but the merchant can start over", () => {
    const o = classify(engine(409, "order #1011 has USD 2500 (minor units) left to refund, not 3000"), open);
    expect(o).toEqual({ kind: "unknown", why: "unnamed", detail: "order #1011 has USD 2500 (minor units) left to refund, not 3000." });
    expect(keyAfter(o)).toBe("keep");
  });

  test.each([
    ["401", answer(401, { error: "Not signed in." })],
    ["403 from the front door", answer(403, { error: "Cross-site write refused." })],
    ["429 from a proxy", answer(429, { error: "Too many requests." })],
    ["a 404 from the front door (no userErrors)", answer(404, { error: "Not found" })],
    ["a 403 even with the engine's body", engine(403, "Denied by policy")],
  ])("%s is still not the engine's answer about the request", (_name, a) => {
    expect(classify(a, open)).toMatchObject({ kind: "unknown", why: "elsewhere" });
  });

  test("with no earlier try open it is a plain refusal", () => {
    expect(classify(engine(409, "Not enough left."), null)).toMatchObject({ kind: "refused" });
  });

  test("the sentence says what the engine said, that it has no record of the earlier try, and what to press", () => {
    const text = unknownText("the refund", "unnamed", "Only $25.00 is left to refund.");
    expect(text).toBe("Only $25.00 is left to refund. The engine has no record of the refund from your earlier try. Press Start over to make a new request.");
    expect(text).not.toMatch(/\.\./);
  });

  test("a different request is not sent while a dead-end hold is open, and Start over is named beside that", () => {
    const text = notSentOrStartOverText(1_800_000_000_000);
    expect(text).toMatch(/^Your earlier request could not be confirmed, so this one was not sent\./);
    expect(text).toMatch(/Or press Start over to make a new request instead\.$/);
  });
});
