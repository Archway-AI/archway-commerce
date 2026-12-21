import assert from "node:assert/strict";
import { test } from "node:test";
import { orders, paymentTransactions } from "../db/schema.ts";
import { setLogSink, type Fields } from "../ops/log.ts";
import { exercise, options, setup, value } from "./p6b-support.ts";
import { FakeAuthorizeNet } from "./fake-authorizenet.ts";

test("Authorize.Net port, lost response adoption, partial refund and CIM charge", t => exercise(t, "authorizenet"));

test("Authorize.Net holds empty or multiple invoice matches and never retries a write", async t => {
  const { gateway, open, auth, op, transport, writes } = await setup(t, "authorizenet");
  const p = await open();
  auth.timeoutNext = true;
  assert.equal((await gateway.confirm(p, options)).ok, false);
  transport.fetch = new FakeAuthorizeNet().fetch;
  const empty = await gateway.findOperation(p.key, options);
  assert.ok(!empty.ok && empty.error.kind === "retryable");
  assert.equal((await gateway.confirm(p, options)).ok, false);
  transport.fetch = async (url, init) => {
    const response = await auth.fetch(url, init);
    const input = JSON.parse(String(init?.body));
    if (input.getUnsettledTransactionListRequest) {
      const body = await response.json();
      body.transactions.push({ ...body.transactions[0], transId: "101" });
      return Response.json({ ...body, totalNumInResultSet: 2 });
    }
    if (input.getTransactionDetailsRequest?.transId === "101") {
      input.getTransactionDetailsRequest.transId = "100";
      const body = await (await auth.fetch(url, { ...init, body: JSON.stringify(input) })).json();
      body.transaction.transId = "101";
      return Response.json(body);
    }
    return response;
  };
  const many = await gateway.findOperation(p.key, options);
  assert.ok(!many.ok && many.error.code === "conflict");
  assert.equal((await op(p.key)).state, "unknown");
  assert.equal(writes(), 1);
});

test("FDS confirms only the reference until approval or decline, voids expired or 72-hour holds", async t => {
  const { gateway, auth, open, op, admin, advance } = await setup(t, "authorizenet");
  const warnings: Fields[] = [];
  t.after(setLogSink((line, level) => {
    if (level === "warn") {
      const { time, ...fields } = JSON.parse(line);
      warnings.push(fields);
    }
  }));
  for (const resolution of ["approved", "declined", "timeout", "expired"]) {
    const p = await open();
    auth.holdNext = true;
    const pending = await value(gateway.confirm(p, options));
    assert.equal(pending.state, "processing");
    const row = await op(p.key);
    assert.equal(row.state, "confirmed");
    assert.equal(row.remoteId, pending.paymentId);
    assert.equal(row.lastErrorCode, "held_for_review");
    assert.equal((await admin.select().from(paymentTransactions)).length, 0);
    assert.equal((await admin.select().from(orders)).length, 0);
    if (resolution !== "timeout") auth.review(pending.paymentId!, resolution !== "declined");
    if (resolution === "expired") advance(11 * 60000);
    if (resolution === "timeout") advance(72 * 3600000);
    const result = await value(gateway.findOperation(p.key, options));
    assert.ok(result && "state" in result);
    assert.equal(result.state, resolution === "approved" ? "paid" : resolution === "declined" ? "declined" : "voided");
    if (resolution === "expired" || resolution === "timeout") {
      const code = resolution === "timeout" ? "review_timeout" : "review_expired";
      assert.equal((await op(p.key)).lastErrorCode, code);
      assert.deepEqual(warnings.splice(0), [{
        level: "warn", event: "payments." + code, orgId: row.orgId, provider: "authorizenet",
        operationKey: p.key, paymentId: pending.paymentId, checkoutId: pending.checkoutId,
      }]);
    } else assert.deepEqual(warnings, []);
  }
});
