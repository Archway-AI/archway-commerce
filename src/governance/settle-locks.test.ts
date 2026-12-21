// After three failed customer lock attempts, withCustomerLocks retries settlement with a redacted response body.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { HoldersBusy } from "../customer/holders.ts";
import { withCustomerLocks } from "./ledger.ts";
import type { Outcome } from "./port.ts";

const outcome: Outcome = { ok: true, detail: { status: 200, body: { draftOrder: { email: "a@zqr.test" } } } };

describe("withCustomerLocks", () => {
  test("a lock failure is tried again, with the customers' rows, and the third try's result stands", async () => {
    const seen: [Outcome, boolean][] = [];
    const result = await withCustomerLocks(outcome, async (o, lock) => { seen.push([o, lock]); if (seen.length < 3) throw new HoldersBusy(); return "settled"; });
    assert.equal(result, "settled");
    assert.deepEqual(seen, [[outcome, true], [outcome, true], [outcome, true]]);
  });

  test("when every try fails it ends the same request with the status and no body, and without the customers' rows", async () => {
    const seen: [Outcome, boolean][] = [];
    const result = await withCustomerLocks(outcome, async (o, lock) => { seen.push([o, lock]); if (lock) throw new HoldersBusy(); return "settled"; });
    assert.equal(result, "settled");
    assert.equal(seen.length, 4);
    assert.deepEqual(seen[3], [{ ok: true, detail: { status: 200, body: { redacted: true } } }, false]);
  });

  test("an error that is not a lock failure is thrown at once", async () => {
    let tries = 0;
    await assert.rejects(withCustomerLocks(outcome, async () => { tries++; throw new Error("boom"); }), /boom/);
    assert.equal(tries, 1);
  });

  test("an outcome with no body to keep (a failure, an unknown end) is tried again as it is, and the last failure is thrown", async () => {
    let tries = 0;
    await assert.rejects(withCustomerLocks({ ok: false, error: "x" }, async () => { tries++; throw new HoldersBusy(); }), HoldersBusy);
    assert.equal(tries, 4);
  });
});
