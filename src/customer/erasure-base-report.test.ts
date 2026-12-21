// In Base mode the outcome of a governed request is queued for Base, sent, and settled on the request in transactions of their own. An erasure that commits (or is still running) when the
// report is queued must not leave the address in the queue row or send it to Base: the report takes the customers' rows first, checks the outcome as the settle does, and queues and sends the checked body.
// A fake Base records what it is sent. The report is held at a gate or on a row the test holds, never by a sleep.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { baseGovernance } from "../governance/base.ts";
import { FakeBase } from "../governance/fake-base.ts";
import type { Actor } from "../governance/port.ts";
import { governed } from "../governance/run.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { draft, erase, gateReports, holdRow, holdRows, mk, releaseHolds, sweep, until, untilWaiting } from "./erasure-test-support.ts";

const baseWorld = async (w: OrderWorld) => {
  const fake = await new FakeBase().start();
  fake.setRule(w.shop.orgId, "cm.draft_order.update", { level: 2 });
  const gov = baseGovernance(w.t.db, { url: fake.url, key: fake.agentKey, timeoutMs: 5000 }, { now: () => new Date() });
  const rt = runtimeFor(w.t.db, gov, { email: w.email, stripe: w.stripe, checkout: w.checkout });
  const agent: Actor = { kind: "agent", id: randomUUID(), display: "bot", role: "agent", orgId: w.shop.orgId, onBehalfOf: randomUUID() };
  const update = (d: { id: string; version: number }) => governed(rt, { action: "cm.draft_order.update", params: { id: d.id, expectedVersion: d.version, body: { note: "dnote-base" } }, actor: agent, idempotencyKey: `k-${randomUUID()}` })
    .then((g) => g.kind, (e: Error) => `threw: ${e.message.slice(0, 200)}`);
  return { fake, gov, update };
};
const told = (fake: FakeBase, address: string) => fake.reports.some((r) => JSON.stringify(r.outcome).toLowerCase().includes(address));
const queue = async (w: OrderWorld) => (await w.t.pool.query("select state, outcome from base.cm__gov_outcome_outbox where org_id = $1", [w.shop.orgId])).rows as { state: string; outcome: unknown }[];

describe("Base mode, an erasure and the report of an outcome", () => {
  test("the erasure commits between the executor and the report: nothing queued, sent or settled holds the address", async () => {
    const w = await orderWorld("b19b1");
    const x = await baseWorld(w);
    let gate: ReturnType<typeof gateReports> | undefined;
    try {
      const A = "b1-a@zqr-f19.test";
      const a = await mk(w, A, "Zqrb1");
      const b = await mk(w, "b1-other@zqr-f19.test", "Yqrb1other");
      const d = await draft(w, "Zqrb1d", { customerId: b, email: A });
      gate = gateReports(w, x.gov);
      const writing = x.update(d);
      await gate.reached;
      await erase(w, a);
      gate.open();
      assert.equal(await writing, "executed");
      assert.equal(told(x.fake, A), false, "Base was not sent the address");
      assert.deepEqual(await sweep(w, A), [], "the request, its receipt and the queue hold no address");
      assert.ok((await queue(w)).length > 0, "the report was queued");
    } finally { gate?.restore(); await x.fake.stop(); await releaseHolds(); await w.done(); }
  });

  test("the erasure is in flight when the report arrives: the report waits for it, and the queue and Base hold no address", async () => {
    const w = await orderWorld("b19b1f");
    const x = await baseWorld(w);
    try {
      const A = "b1f-a@zqr-f19.test";
      const a = await mk(w, A, "Zqrb1f");
      const b = await mk(w, "b1f-other@zqr-f19.test", "Yqrb1fother");
      const d = await draft(w, "Zqrb1fd", { customerId: b, email: A });
      const first = await holdRow(w, "select 1 from base.cm__draft_orders where id = $1 for update", [d.id]);
      const writing = x.update(d);
      await untilWaiting(w, 1);
      const history = await holdRows(w, "select 1 from base.cm__customer_emails where org_id = $1 and customer_id = $2 for update", [w.shop.orgId, a]);
      const erasing = erase(w, a).then(() => "erased" as const, (e: Error) => e.message);
      await untilWaiting(w, 2);
      await first.release();
      await until("the executor committed", async () => (await w.t.pool.query("select version from base.cm__draft_orders where id = $1", [d.id])).rows[0].version !== d.version);
      const how = await Promise.race([writing.then(() => "report ended"), untilWaiting(w, 2).then(() => "report waits")]);
      assert.equal(how, "report waits", "the report waits for the erasure that is in flight");
      assert.equal(x.fake.reports.length, 0, "Base has heard nothing yet");
      await history.release();
      const [kind, erasure] = await Promise.all([writing, erasing]);
      assert.equal(erasure, "erased");
      assert.equal(kind, "executed");
      assert.equal(told(x.fake, A), false, "Base was not sent the address");
      assert.deepEqual(await sweep(w, A), [], "the request, its receipt and the queue hold no address");
    } finally { await x.fake.stop(); await releaseHolds(); await w.done(); }
  });
});
