import { expect, it } from "vitest";
import { customerResult } from "../../src/components/customer-bulk-result.ts";

it("distinguishes a queued invitation, missing email setup, approval, erasure and a lost reply", () => {
  const reply = { status: 200, ok: true, pending: null, requestId: null, data: null, error: null };
  expect(customerResult(true, { ...reply, data: { invite: { emailStatus: "queued", emailQueued: true } } })).toMatchObject({ message: "Invitation queued for email." });
  expect(customerResult(true, { ...reply, data: { invite: { emailStatus: "not_configured" } } }).kind).toBe("error");
  expect(customerResult(true, { ...reply, status: 202, pending: { requestId: "a", reason: "Review" } })).toMatchObject({ kind: "pending", requestId: "a" });
  expect(customerResult(false, { ...reply, data: { redacted: true } }).kind).toBe("ok");
  expect(customerResult(true, reply).kind).toBe("unknown");
});
