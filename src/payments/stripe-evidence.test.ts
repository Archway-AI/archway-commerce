import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeStripe } from "../checkout/test-support.ts";
import { parseEvidence } from "../finance/dispute-evidence.ts";
import type { Attachment } from "./evidence.ts";
import { StripeGatewayAdapter } from "./stripe-adapter.ts";

const pdf = (size: number, field: Attachment["field"] = "receipt"): Attachment => ({
  field, filename: "proof.pdf", mimeType: "application/pdf", bytes: Buffer.alloc(size, "%PDF-"),
});

test("V-W4-DSP2 rejects unconfirmed dates and invalid base64 and accepts the exact aggregate limit", () => {
  const shippingDate = "2026-01-01";
  assert.throws(() => parseEvidence({ shippingDate }));
  assert.throws(() => parseEvidence({ shippingDate: "2026-02-29", shippingDateConfirmed: true }));
  assert.throws(() => parseEvidence({ attachments: [{ ...pdf(8), bytes: "bad!" }] }));
  const attachments = [pdf(4194304), pdf(524288, "service_documentation")].map(f => ({ ...f, bytes: Buffer.from(f.bytes).toString("base64") }));
  assert.equal(parseEvidence({ shippingDate, shippingDateConfirmed: true, attachments }).fileCount, 2);
});

test("V-W4-DSP2 validates every file before the first Stripe call", async () => {
  let calls = 0;
  const unexpected = async (): Promise<never> => { calls++; throw new Error(); };
  const gateway = new StripeGatewayAdapter({ orgId: "org", paymentProvider: "stripe", accountId: "a", merchantAccountId: "m", live: false },
    Object.assign(new FakeStripe(), { uploadEvidence: unexpected, retrieveDispute: unexpected, updateDispute: unexpected }));
  const six: Attachment["field"][] = ["receipt", "shipping_documentation", "service_documentation", "refund_policy", "customer_signature", "uncategorized_file"];
  const bad: Attachment[][] = [
    [pdf(4194305)], [pdf(4194304), pdf(524289, "customer_signature")], six.map(f => pdf(8, f)),
    [pdf(10), { ...pdf(10, "shipping_documentation"), mimeType: "image/jpeg" }],
    [{ ...pdf(10), mimeType: "image/png" }], [{ ...pdf(10), bytes: Buffer.from("%PDF!") }],
  ];
  for (const attachments of bad) {
    assert.deepEqual(await gateway.submitEvidence({ key: "key", disputeId: "dp", attachments }, { timeoutMs: 5000, retries: 0 }),
      { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
  }
  assert.equal(calls, 0);
});

test("V-W4-DSP2 caps each Stripe text field after combining inputs", () => {
  const text = "x".repeat(20_000);
  assert.doesNotThrow(() => parseEvidence({ productDescription: text, shippingCarrier: "UPS" }));
  assert.throws(() => parseEvidence({ productDescription: text + "x" }));
  assert.throws(() => parseEvidence({ customerCommunication: text.slice(3), uncategorizedText: "xx" }));
});

test("V-W4-DSP2 distinguishes a saved Dashboard draft from an inconclusive retrieval and a refused update", async () => {
  const calls: string[] = [];
  let state: "draft" | "unavailable" | "empty" | "closed" | "late" | "conflict" = "draft";
  const invalid = Object.assign(new Error(), { type: "StripeInvalidRequestError" });
  const gateway = new StripeGatewayAdapter({ orgId: "org", paymentProvider: "stripe", accountId: "a", merchantAccountId: "m", live: false },
    Object.assign(new FakeStripe(), {
      async retrieveDispute() {
        calls.push("retrieve");
        if (state === "unavailable") throw invalid;
        return {
          id: "dp", livemode: false, status: state === "closed" ? "lost" as const : "needs_response" as const,
          evidence_details: { has_evidence: state === "draft", submission_count: 0, submission_method: "not_submitted" as const,
            enhanced_eligibility: {}, due_by: null, past_due: state === "late" },
        };
      },
      async updateDispute() {
        calls.push("update");
        if (state === "conflict") throw { statusCode: 409 };
        throw invalid;
      },
    }));
  const retry = (reconcileOnly = false) => gateway.submitEvidence({ reconcileOnly, key: "evidence:dp:a1", disputeId: "dp", productDescription: "Book", reconcile: true },
    { timeoutMs: 5000, retries: 0 });
  assert.deepEqual(await retry(), { ok: false, error: { kind: "provider", code: "saved_draft", unknown: false } });
  state = "unavailable";
  assert.deepEqual(await retry(), { ok: false, error: { kind: "provider", code: "invalid", unknown: true } });
  state = "empty";
  assert.deepEqual(await retry(), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
  assert.deepEqual(calls, ["retrieve", "retrieve", "retrieve", "update"]);
  const refusal = { ok: false, error: { kind: "provider", code: "invalid", unknown: false } };
  assert.deepEqual(await retry(true), refusal);
  state = "late";
  assert.deepEqual(await retry(), refusal);
  state = "closed";
  assert.deepEqual(await retry(), refusal);
  assert.deepEqual(calls.slice(4), ["retrieve", "retrieve", "retrieve"]);
  state = "conflict";
  assert.deepEqual(await retry(), { ok: false, error: { kind: "provider", code: "conflict", unknown: true } });
});
