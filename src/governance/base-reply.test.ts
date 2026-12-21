// H6: the Base adapter reads Base's reply against a closed schema. An executor it does not recognise, or one that contradicts the action
// (Commerce running money, Commerce running what Base already ran), is refused before anything is stored, and a terminal state Base
// reports is kept as Base reported it, so Commerce never runs the action a second time.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { testDatabase } from "../checkout/test-support.ts";
import { govRequests, orgs } from "../db/schema.ts";
import { ACTIONS } from "./actions.ts";
import type { ActionName } from "./actions.ts";
import { baseGovernance } from "./base.ts";
import { FakeBase } from "./fake-base.ts";
import { GovernanceError } from "./port.ts";
import type { Actor, Params } from "./port.ts";
import { governed } from "./run.ts";
import type { Executors } from "./run.ts";

describe("the Base adapter reads Base's reply against a closed schema", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let fake: FakeBase;
  let orgId: string;
  let calls: string[];
  let rt: Parameters<typeof governed>[0];
  const refund = { idOrNumber: "1001", amountMinor: 1200, reason: "damaged" };
  const key = () => `k-${randomUUID()}`;
  const rows = () => t.db.select().from(govRequests).where(eq(govRequests.orgId, orgId));
  const unavailable = (p: Promise<unknown>) => assert.rejects(p, (e: unknown) => e instanceof GovernanceError && e.code === "decider_unavailable" && e.status === 503);

  before(async () => { t = await testDatabase("h6"); fake = await new FakeBase().start(); });
  after(async () => { await fake.stop(); await t.drop(); });
  let agent: Actor;
  const run = (action: ActionName, params: Params) => governed(rt, { action, params, actor: agent, idempotencyKey: key() });

  const fresh = async () => {
    orgId = randomUUID();
    await t.db.insert(orgs).values({ id: orgId, name: `org ${orgId}` });
    calls = [];
    const executors: Executors = Object.fromEntries((Object.keys(ACTIONS) as ActionName[]).map((a) => [a, async () => { calls.push(a); return { status: 200 as const, body: {} }; }]));
    rt = { db: t.db, executors, gov: baseGovernance(t.db, { url: fake.url, key: fake.agentKey, timeoutMs: 500 }) };
    const staff: Actor = { kind: "person", id: randomUUID(), display: "Sam Staff", role: "staff", orgId };
    agent = { kind: "agent", id: randomUUID(), display: "bot", role: "agent", orgId, onBehalfOf: staff.id };
    fake.wireOverride = null;
    fake.setRule(orgId, "cm.payment.refund", { level: 2 });
    fake.setRule(orgId, "cm.product.create", { level: 2 });
  };

  test("a money action Base says Commerce should run is refused and stored nowhere", async () => {
    await fresh();
    fake.wireOverride = { status: "approved", executedBy: "commerce" };
    await unavailable(run("cm.payment.refund", refund));
    assert.deepEqual(await rows(), []);
    assert.deepEqual(calls, []);
  });

  test("a reply with no executor, or one this adapter does not know, is refused for money and for other actions", async () => {
    await fresh();
    for (const executedBy of [undefined, null, "", "BASE", "base ", "bridge", 1, true]) {
      fake.wireOverride = { executedBy };
      await unavailable(run("cm.payment.refund", refund));
      await unavailable(run("cm.product.create", { title: "T", handle: `t-${randomUUID().slice(0, 6)}` }));
    }
    assert.deepEqual(await rows(), []);
    assert.deepEqual(calls, []);
  });

  test("an action Base already executed is kept as executed, never run again by Commerce", async () => {
    await fresh();
    const out = await run("cm.payment.refund", refund);
    assert.equal(out.kind, "handed_to_base");
    const [row] = await rows();
    assert.deepEqual([row.status, row.executor], ["executed", "base"]);
    assert.deepEqual(calls, []);
    // asking again with the same key replays the stored request: still nothing local runs
    const again = await governed(rt, { action: "cm.payment.refund", params: refund, actor: agent, idempotencyKey: row.idempotencyKey });
    assert.equal(again.kind, "handed_to_base");
    assert.deepEqual(calls, []);
  });

  test("Base saying a non-money action is executed by Commerce is a contradiction: refused", async () => {
    await fresh();
    fake.wireOverride = { status: "executed", executedBy: "commerce" };
    await unavailable(run("cm.product.create", { title: "T", handle: "t-contradiction" }));
    assert.deepEqual(await rows(), []);
    assert.deepEqual(calls, []);
  });

  test("a non-money action Base executed and says it executed is stored as executed and not run again", async () => {
    await fresh();
    fake.wireOverride = { status: "executed", executedBy: "base" };
    const out = await run("cm.product.create", { title: "T", handle: "t-by-base" });
    assert.equal(out.kind, "handed_to_base");
    const [row] = await rows();
    assert.deepEqual([row.status, row.executor], ["executed", "base"]);
    assert.deepEqual(calls, []);
  });
});
