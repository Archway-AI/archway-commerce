// Gate finding B-P2-2 on PR #139: the shown billing attempts were built with a scan of every claim per event attempt and of every event attempt per
// claim, so a shop's list grew with the square of its attempts. A size guard: 40 000 event attempts and 20 000 claimed cycles (two retries each) are
// built within a bound that a linear build meets many times over and a quadratic one (8e8 comparisons per scan) misses.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { shownAttemptList } from "./subscriptions.ts";

describe("Admin GraphQL: the shown billing attempts grow linearly with the shop's attempts", () => {
  test("40 000 event attempts and 20 000 claims with two retries each are shown within 1.5 s, every outcome on the right attempt", () => {
    const org = "00000000-0000-7000-8000-000000000000";
    const at = (s: number) => new Date(Date.UTC(2027, 0, 1) + s * 1000);
    const CONTRACTS = 2_000, CLAIMS = 20_000;
    const claims = [], retries = [], attempts = [];
    for (let i = 0; i < CLAIMS; i++) {
      const contractId = `c-${i % CONTRACTS}`, inv = `in_${i}`, id = `claim-${i}`, t = i * 100;
      claims.push({ orgId: org, id, contractId, cycleIndex: Math.floor(i / CONTRACTS), idempotencyKey: `k-${i}`, originTime: null, stripeInvoiceId: inv,
        payErrorCode: "card_declined", payDeclineCode: null, payErrorMessage: "declined", paySentAt: at(t), payUnansweredAt: null, createdAt: at(t) });
      for (const n of [1, 2]) retries.push({ orgId: org, id: `retry-${i}-${n}`, claimId: id, contractId, attemptNumber: n, idempotencyKey: `k-${i}-${n}`, originTime: null,
        paySentAt: at(t + n * 10), payUnansweredAt: null, payErrorCode: n === 1 ? "card_declined" : null, payDeclineCode: null, payErrorMessage: null, createdAt: at(t + n * 10) });
      // The renewal's failure before the claim (its own attempt), and the success after the second retry.
      attempts.push({ id: `fail-${i}`, contractId, stripeInvoiceId: inv, status: "failure", createdAt: at(t - 1) });
      attempts.push({ id: `ok-${i}`, contractId, stripeInvoiceId: inv, status: "success", createdAt: at(t + 25) });
    }
    const started = performance.now();
    const { list, ownerOf } = shownAttemptList(attempts as never, claims as never, retries as never);
    const ms = performance.now() - started;
    assert.equal(list.length, CLAIMS * 4, "per cycle: the renewal's failure, the claim and two retries");
    assert.equal(ownerOf.get("ok-7"), "retry-7-2");
    assert.equal(ownerOf.has("fail-7"), false);
    assert.equal(list.find((a) => a.id === "retry-7-2")?.outcome?.id, "ok-7");
    assert.ok(ms < 1500, `built in ${Math.round(ms)} ms`);
  });
});
