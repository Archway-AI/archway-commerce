// BASE0 unit 4: a deployment that stops taking Base's decisions must not decide, run or settle what Base is still holding.
//
// Today the mode is one environment variable read at start-up (ARCHWAY_GOVERNANCE); there is no per-shop switch. So the guard sits on the data, in two
// places, and says which:
//   * standalone refuses to decide, run or settle a request that has a Base request id and is still open in Base (pending, approved and not ended,
//     outcome unknown, or ended here with Base not yet told). A request Commerce made itself is untouched.
//   * a governed write for a shop that such a request belongs to is refused (`assertShopNotHeldByBase`), for that shop only. The server itself always starts:
//     BASE0B (VBASE0 HIGH 1) took away the start-up refusal, which kept every shop down and could not be got out of. The way out is cm.approval.close
//     (held-by-base.test.ts).
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { govRequests, orgs } from "../db/schema.ts";
import { createShopApp } from "../server.ts";
import { baseGovernance } from "./base.ts";
import { FakeBase } from "./fake-base.ts";
import { GovernanceError } from "./port.ts";
import type { Actor } from "./port.ts";
import { governed, runApproved } from "./run.ts";
import { buildExecutors } from "./executors.ts";
import type { GovRuntime } from "./run.ts";
import { assertShopNotHeldByBase, standaloneGovernance } from "./standalone.ts";

describe("leaving Base for standalone while Base holds requests", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let fake: FakeBase;
  let orgId: string;
  let clock: Date;
  let agent: Actor;
  let owner: Actor;
  let ran: string[];
  const key = () => `k-${randomUUID()}`;
  const refused = (p: Promise<unknown>) => assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof GovernanceError, String(e));
    assert.deepEqual([e.status, e.code], [409, "pending_in_base"]);
    assert.match(e.message, /Base/);
    assert.match(e.message, /decide|settle|end/i, "says what to do");
    return true;
  });

  before(async () => { t = await testDatabase("b0sw"); fake = await new FakeBase().start(); });
  after(async () => { await fake.stop(); await t.drop(); });

  const base = (timeoutMs = 500) => baseGovernance(t.db, { url: fake.url, key: fake.agentKey, timeoutMs }, { now: () => clock });
  const standalone = () => standaloneGovernance(t.db, { now: () => clock });
  const runtime = (gov: ReturnType<typeof base>): GovRuntime => ({
    db: t.db, gov, executors: { "cm.product.create": async () => { ran.push("create"); return { status: 201, body: {} }; }, "cm.price.set": async () => { ran.push("price"); return { status: 200, body: {} }; } },
  });
  const fresh = async () => {
    orgId = randomUUID();
    await t.db.insert(orgs).values({ id: orgId, name: `org ${orgId}` });
    clock = new Date("2026-12-07T12:00:00Z");
    ran = [];
    fake.force = null;
    fake.setRule(orgId, "cm.product.create", { level: 2 });
    fake.setRule(orgId, "cm.price.set", { level: 1 });
    owner = { kind: "person", id: randomUUID(), display: "Owen", role: "owner", orgId };
    agent = { kind: "agent", id: randomUUID(), display: "bot", role: "agent", orgId, onBehalfOf: randomUUID() };
  };
  /** A request Base holds pending, made through the Base adapter. */
  const pendingInBase = async (gov = base()) => {
    const out = await governed(runtime(gov), { action: "cm.price.set", params: { id: "v", expectedVersion: 1, body: {} }, actor: agent, idempotencyKey: key() });
    assert.equal(out.kind, "pending");
    assert.ok(out.request.baseRequestId);
    return out.request;
  };

  test("standalone will not decide a request Base is holding, and says to decide it in Base", async () => {
    await fresh();
    const r = await pendingInBase();
    await refused(standalone().decide(orgId, r.id, owner, "approve"));
    assert.equal((await t.db.select().from(govRequests).where(eq(govRequests.id, r.id)))[0].status, "pending");
  });

  test("standalone will not run an approved request Base made, nor settle it", async () => {
    await fresh();
    const k = key();
    const p = { title: "T", handle: `t-${randomUUID().slice(0, 6)}` };
    // Base approved it and Commerce has not run it yet (the run died, or it was approved in Base's own screen).
    const made = await base().submit({ action: "cm.product.create", params: p, actor: agent, idempotencyKey: k });
    assert.deepEqual([made.status, made.executor], ["approved", "commerce"]);
    await refused(governed(runtime(standalone() as ReturnType<typeof base>), { action: "cm.product.create", params: p, actor: agent, idempotencyKey: k }));
    await refused(standalone().report(orgId, made.id, { ok: true }));
    assert.deepEqual(ran, []);
    assert.equal((await t.db.select().from(govRequests).where(eq(govRequests.id, made.id)))[0].status, "approved");
  });

  test("a request standalone made itself is not touched by the guard", async () => {
    await fresh();
    const gov = standalone();
    const out = await governed(runtime(gov as ReturnType<typeof base>), { action: "cm.price.set", params: { id: "v", expectedVersion: 1, body: {} }, actor: owner, idempotencyKey: key() });
    assert.ok(out.kind === "executed" || out.kind === "pending");
    if (out.kind === "pending") assert.equal((await gov.decide(orgId, out.request.id, { ...owner, id: randomUUID() }, "approve")).status, "approved");
  });

  test("Base mode preserves the shop hold for an older local approval", async () => {
    await fresh();
    const local = await standalone().submit({ action: "cm.product.create", actor: owner, idempotencyKey: key(), params: { title: "Local" } });
    assert.equal(local.status, "approved");
    const adapter = base(5000);
    await pendingInBase(adapter);
    await assert.rejects(runApproved(runtime(adapter), orgId, local.id), (e: unknown) => e instanceof GovernanceError && e.code === "pending_in_base");
    assert.deepEqual(ran, []);
    assert.equal((await adapter.get(orgId, local.id)).claimedAt, null);
  });

  test("a close approved locally stays unclaimed in Base mode and can run on return to standalone", async () => {
    await fresh();
    const adapter = base(5000);
    const target = await pendingInBase(adapter);
    const gov = standalone();
    const close = await gov.submit({
      action: "cm.approval.close", actor: owner, idempotencyKey: key(),
      params: { requestId: target.id, reason: "Shop moved", by: { id: owner.id, display: owner.display } },
    });
    const rt = { db: t.db, gov: adapter, executors: buildExecutors({}) };
    await assert.rejects(runApproved(rt, orgId, close.id), (e: unknown) => e instanceof GovernanceError && e.code === "close_in_base");
    assert.equal((await gov.get(orgId, target.id)).status, "pending");
    assert.equal((await gov.get(orgId, close.id)).claimedAt, null);
    assert.equal((await runApproved({ ...rt, gov }, orgId, close.id)).kind, "executed");
    assert.equal((await gov.get(orgId, target.id)).status, "closed");
  });

  describe("the per-shop check", () => {
    const heldError = (e: unknown) => e instanceof GovernanceError && e.status === 409 && e.code === "pending_in_base";
    test("passes with nothing open in Base", async () => {
      await fresh();
      await assertShopNotHeldByBase(t.db, orgId);
    });

    test("refuses while a request is pending in Base: how many, which request, what to do", async () => {
      await fresh();
      const r = await pendingInBase();
      await assert.rejects(assertShopNotHeldByBase(t.db, orgId), (e: unknown) => {
        assert.ok(heldError(e));
        assert.match((e as Error).message, /1 request/);
        assert.ok((e as Error).message.includes(r.id), "names the request");
        assert.match((e as Error).message, /cm\.approval\.close/);
        assert.match((e as Error).message, /ARCHWAY_GOVERNANCE=base/);
        return true;
      });
    });

    test("passes once Base has ended it: rejected there, read here", async () => {
      await fresh();
      const r = await pendingInBase();
      const fakeId = r.baseRequestId!;
      fake.requests.get(fakeId)!.status = "rejected";
      assert.equal((await base().get(orgId, r.id)).status, "rejected");
      await assertShopNotHeldByBase(t.db, orgId);
    });

    test("refuses while an outcome is queued for Base, and while one is not known; passes once Base has the end", async () => {
      await fresh();
      const gov = base();
      fake.force = { match: /\/report$/, status: 500, body: {} };
      const out = await governed(runtime(gov), { action: "cm.product.create", params: { title: "T", handle: `t-${randomUUID().slice(0, 6)}` }, actor: agent, idempotencyKey: key() });
      assert.equal(out.kind, "executed");
      await assert.rejects(assertShopNotHeldByBase(t.db, orgId), heldError);
      fake.force = null;
      clock = new Date(clock.getTime() + 60_000);
      assert.equal((await gov.deliverOutcomes!({ orgId })).delivered, 1);
      await assertShopNotHeldByBase(t.db, orgId);
    });

    test("createShopApp starts over such a request, and refuses that shop's writes, not the server", async () => {
      const t2 = await testDatabase("b0sw2");
      try {
        const shop = await seedShop(t2.db);
        fake.setRule(shop.orgId, "cm.price.set", { level: 1 });
        const gov = baseGovernance(t2.db, { url: fake.url, key: fake.agentKey, timeoutMs: 500 }, { now: () => clock });
        const out = await governed({ db: t2.db, gov, executors: { "cm.price.set": async () => ({ status: 200, body: {} }) } }, { action: "cm.price.set", params: { id: "v", expectedVersion: 1, body: {} }, actor: { ...agent, orgId: shop.orgId }, idempotencyKey: key() });
        const open = out.request;
        const env = { CRON_SECRET: randomBytes(32).toString("base64url") };
        await createShopApp(t2.db, { env }); // starts: it asks the database nothing
        await assert.rejects(assertShopNotHeldByBase(t2.db, shop.orgId), heldError);
        fake.requests.get(open.baseRequestId!)!.status = "rejected";
        await gov.get(shop.orgId, open.id);
        await assertShopNotHeldByBase(t2.db, shop.orgId);
      } finally { await t2.drop(); }
    });

    test("what an owner closed here is never sent to Base, even when this server returns to Base mode", async () => {
      await fresh();
      const gov = base();
      fake.force = { match: /\/report$/, status: 500, body: {} };
      const out = await governed(runtime(gov), { action: "cm.product.create", params: { title: "T", handle: `t-${randomUUID().slice(0, 6)}` }, actor: agent, idempotencyKey: key() });
      assert.equal(out.kind, "executed");
      fake.force = null;
      // Standalone: an owner closes it (the owner's request goes through the ledger like any other).
      const { closeLocally } = await import("./close-request.ts");
      const { withTx } = await import("../db/client.ts");
      await withTx(t.db, (tx) => closeLocally(tx, orgId, out.request.id, { id: "o", display: "Owen" }, "Base is gone", clock));
      await assertShopNotHeldByBase(t.db, orgId);
      fake.reports.length = 0;
      clock = new Date(clock.getTime() + 24 * 3_600_000);
      assert.equal((await gov.deliverOutcomes!({ orgId })).claimed, 0);
      assert.deepEqual(fake.reports, []);
      assert.deepEqual((await t.db.select().from(govRequests).where(eq(govRequests.id, out.request.id)))[0].status, "executed", "an ended request keeps its end");
    });
  });
});
