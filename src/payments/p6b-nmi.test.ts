import assert from "node:assert/strict";
import { test } from "node:test";
import { subscriptionCycleCharges } from "../db/schema.ts";
import { mitAttemptKey, runDueMitCycles } from "../subscriptions/mit-scheduler.ts";
import { cardGateway } from "./card-gateway.ts";
import { exercise, options, setup, value } from "./p6b-support.ts";

test("NMI port, lost response adoption, partial refund and recurring vault charge", t => exercise(t, "nmi"));

test("NMI holds empty and ambiguous Query API results without repeating a write", async t => {
  const { open, gateway, nmi, op, transport } = await setup(t, "nmi");
  const p = await open();
  nmi.timeoutNext = true;
  assert.equal((await gateway.confirm(p, options)).ok, false);
  for (const count of [0, 2]) {
    transport.fetch = async (url, init) => {
      const xml = await (await nmi.fetch(url, init)).text();
      return new Response(xml.replace(/<transaction>.*?<\/transaction>/s, tx => count ? tx + tx.replace("100000", "100001") : ""));
    };
    const result = await gateway.findOperation(p.key, options);
    assert.ok(!result.ok && result.error.code === (count ? "conflict" : "unavailable"));
    assert.equal((await op(p.key)).state, "unknown");
    assert.equal((await gateway.confirm(p, options)).ok, false);
    assert.equal(nmi.writes, 1);
  }
});

test("unsent confirms allow checkout release and unsent MIT retries use the same key with a fresh fence", async t => {
  const { db, admin, route, open, op, now, prepareRenewal } = await setup(t, "nmi");
  const unsent = { ok: false, error: { kind: "retryable", code: "unavailable", outcome: "unsent" } } as const;
  let time = new Date();
  const attempts: string[] = [];
  const gateway = cardGateway(db, route, { environment: "sandbox", currency: "CAD" }, {
    provider: "nmi",
    reference: (_, key) => key,
    confirm: async () => unsent,
    async mit(_, _vault, _original, key) {
      attempts.push(key);
      return attempts.length === 1 ? unsent : { ok: true, value: { id: "100001", state: "paid" } };
    },
    async inspect() { throw new Error("Unexpected lookup"); },
    async adjust() { throw new Error("Unexpected adjustment"); },
  }, { now: () => time });
  const p = await open();
  assert.deepEqual(await gateway.confirm(p, options), unsent);
  const refused = await op(p.key);
  assert.equal(refused.state, "refused");
  assert.equal(refused.nextDueAt, null);
  assert.equal(refused.lastErrorCode, "unavailable");
  assert.equal((await value(gateway.expireSession(p, options))).state, "expired");

  await prepareRenewal();
  time = now;
  const gateways = new Map([[route.merchantAccountId, gateway]]);
  await runDueMitCycles(db, route.orgId, gateways, now);
  const [retry] = await admin.select().from(subscriptionCycleCharges);
  const key = mitAttemptKey(retry);
  assert.equal(retry.claimState, "retry_due");
  assert.equal((await op(key)).state, "refused");
  time = retry.nextAttemptAt!;
  await runDueMitCycles(db, route.orgId, gateways, time);
  assert.deepEqual(attempts, [key, key]);
  const [paid] = await admin.select().from(subscriptionCycleCharges);
  assert.equal(paid.claimState, "paid");
  const confirmed = await op(key);
  assert.equal(confirmed.state, "confirmed");
  assert.equal(confirmed.attemptFence, retry.claimFence + 1);
});

test("a lost MIT response stays unknown and the scheduler never resends the charge", async t => {
  const { db, admin, route, gateway, op, now, prepareRenewal, nmi } = await setup(t, "nmi");
  await prepareRenewal();
  const before = nmi.writes;
  nmi.timeoutNext = true;
  const gateways = new Map([[route.merchantAccountId, gateway]]);
  await runDueMitCycles(db, route.orgId, gateways, now);
  const [claim] = await admin.select().from(subscriptionCycleCharges);
  assert.equal(claim.claimState, "unknown");
  const operation = await op(mitAttemptKey(claim));
  assert.equal(operation.state, "unknown");
  assert.ok(operation.nextDueAt);
  await runDueMitCycles(db, route.orgId, gateways, new Date(now.getTime() + 600_000));
  assert.equal(nmi.writes, before + 1);
});
