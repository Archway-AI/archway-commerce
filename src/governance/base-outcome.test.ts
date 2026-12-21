// BASE0 units 2 and 3: the outcome-unknown state, and the durable report of an outcome to the decider.
//
//   * An executor that cannot tell whether its effect happened (a provider timed out) leaves the request `outcome_unknown`, not `approved` with a claim
//     given back: the ledger says out loud that the end is not known, and the same key may run it again. Base is told `unknown`, never `failed`.
//   * An outcome that Base could not be told is not lost: it is settled here and an outbox row is retried with backoff. A refusal from Base ends the retries.
//
// What this proves: Commerce's side (states, rows, retry timing, what is sent). The report body and Base's replies are the fake's, read from Base's code
// (commerce-shape-diff.md); the real wire format is not proven here.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { createShopApp } from "../server.ts";
import { govOutcomeOutbox, govReceipts, govRequests, orgs, shops } from "../db/schema.ts";
import { PLATFORM_ORG } from "../shop/executors.ts";
import { baseGovernance } from "./base.ts";
import { FakeBase } from "./fake-base.ts";
import { standaloneGovernance } from "./standalone.ts";
import type { Actor, Governance } from "./port.ts";
import { outcomeCronRoutes } from "./routes.ts";
import { governed } from "./run.ts";
import type { Executors, GovRuntime } from "./run.ts";

const unknownError = () => Object.assign(new Error("the provider timed out"), { outcomeUnknown: true });

describe("outcome unknown and the durable outcome report", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let fake: FakeBase;
  let orgId: string;
  let clock: Date;
  let gov: Governance;
  let rt: GovRuntime;
  let agent: Actor;
  let runs: number;
  let behaviour: Array<"ok" | "unknown" | "fail">;
  const key = () => `k-${randomUUID()}`;
  const params = () => ({ title: "T", handle: `t-${randomUUID().slice(0, 8)}` });
  const rows = () => t.db.select().from(govRequests).where(eq(govRequests.orgId, orgId));
  const outbox = () => t.db.select().from(govOutcomeOutbox).where(eq(govOutcomeOutbox.orgId, orgId));
  const events = async () => (await t.db.select().from(govReceipts).where(eq(govReceipts.orgId, orgId))).map((r) => r.event);
  const advance = (ms: number) => { clock = new Date(clock.getTime() + ms); };

  before(async () => { t = await testDatabase("b0out"); fake = await new FakeBase().start(); });
  after(async () => { await fake.stop(); await t.drop(); });

  const executors = (): Executors => ({
    "cm.product.create": async () => {
      runs++;
      const next = behaviour.shift() ?? "ok";
      if (next === "unknown") throw unknownError();
      if (next === "fail") throw new Error("definitely refused");
      return { status: 201, body: { ok: true } };
    },
  });
  const fresh = async (mode: "base" | "standalone" = "base") => {
    orgId = randomUUID();
    await t.db.insert(orgs).values({ id: orgId, name: `org ${orgId}` });
    clock = new Date("2026-12-07T12:00:00Z");
    runs = 0;
    behaviour = [];
    fake.force = null;
    fake.reports.length = 0;
    fake.setRule(orgId, "cm.product.create", { level: 2 });
    gov = mode === "base" ? baseGovernance(t.db, { url: fake.url, key: fake.agentKey, timeoutMs: 500 }, { now: () => clock }) : standaloneGovernance(t.db, { now: () => clock });
    rt = { db: t.db, gov, executors: executors() };
    const staff: Actor = { kind: "person", id: randomUUID(), display: "Sam Staff", role: "staff", orgId };
    agent = mode === "base" ? { kind: "agent", id: randomUUID(), display: "bot", role: "agent", orgId, onBehalfOf: staff.id } : { kind: "person", id: randomUUID(), display: "Owen", role: "owner", orgId };
  };
  const ask = (k: string, p = params()) => governed(rt, { action: "cm.product.create", params: p, actor: agent, idempotencyKey: k });

  for (const mode of ["standalone", "base"] as const) {
    describe(`${mode}: an executor that cannot tell what happened`, () => {
      test("leaves the request outcome_unknown with the claim given back, and the same key finishes it", async () => {
        await fresh(mode);
        const k = key();
        const p = params();
        behaviour = ["unknown", "ok"];
        await assert.rejects(ask(k, p), /timed out/);
        let [row] = await rows();
        assert.equal(row.status, "outcome_unknown", "not failed (failed is final) and not approved (that says nothing happened)");
        assert.equal(row.claimedAt, null, "the claim is given back so the same request can run again");
        assert.deepEqual(row.outcome, { unknown: true, reason: "The action may have run: its outcome is not known.", code: "outcome_unknown" });
        assert.ok((await events()).includes("outcome_unknown"), "a receipt says the end is not known");
        if (mode === "base") assert.deepEqual(fake.reports.map((r) => r.outcome), [{ unknown: true, reason: "The action may have run: its outcome is not known.", code: "outcome_unknown" }], "Base is told the end is not known, not that it failed");

        const again = await ask(k, p);
        assert.equal(again.kind, "executed");
        [row] = await rows();
        assert.deepEqual([row.status, runs], ["executed", 2]);
        assert.deepEqual(row.outcome && (row.outcome as { ok?: boolean }).ok, true);
        if (mode === "base") assert.deepEqual(fake.reports.map((r) => Object.keys(r.outcome)[0]), ["unknown", "ok"]);
      });

      test("is not shown to the caller as a failure or as pending: it lists under its own status", async () => {
        await fresh(mode);
        behaviour = ["unknown"];
        await assert.rejects(ask(key()), /timed out/);
        assert.deepEqual((await gov.list(orgId, "outcome_unknown")).map((r) => r.status), ["outcome_unknown"]);
        assert.deepEqual(await gov.list(orgId, "approved"), []);
        assert.deepEqual(await gov.list(orgId, "failed"), []);
      });

      test("a definite failure afterwards is final: failed, and not run again", async () => {
        await fresh(mode);
        const k = key();
        const p = params();
        behaviour = ["unknown", "fail"];
        await assert.rejects(ask(k, p), /timed out/);
        await assert.rejects(ask(k, p), /definitely refused/);
        const [row] = await rows();
        assert.deepEqual([row.status, runs], ["failed", 2]);
        const again = await ask(k, p);
        assert.equal(again.kind, "ended");
        assert.equal(runs, 2);
      });
    });
  }

  describe("base: an outcome Base could not be told", () => {
    test("is settled here and queued, then delivered once Base answers, exactly once", async () => {
      await fresh();
      fake.force = { match: /\/report$/, status: 500, body: { kind: "error", code: "internal_error" } };
      const out = await ask(key());
      assert.equal(out.kind, "executed");
      const [row] = await rows();
      assert.equal(row.status, "executed", "the action ran: the ledger says so even though Base has not heard");
      let [queued] = await outbox();
      assert.deepEqual([queued.state, queued.requestId, queued.outcome], ["pending", row.id, { ok: true, detail: { status: 201, body: { ok: true } } }]);
      assert.deepEqual(fake.reports, []);

      // Not due yet: nothing is sent early.
      assert.deepEqual(await gov.deliverOutcomes!({ orgId }), { claimed: 0, delivered: 0, retrying: 0, refused: 0 });

      fake.force = null;
      advance(60_000);
      assert.deepEqual(await gov.deliverOutcomes!({ orgId }), { claimed: 1, delivered: 1, retrying: 0, refused: 0 });
      [queued] = await outbox();
      assert.equal(queued.state, "delivered");
      assert.equal(fake.reports.length, 1);
      assert.equal((fake.requests.get(row.baseRequestId!)!).status, "executed");

      advance(3_600_000);
      assert.deepEqual(await gov.deliverOutcomes!({ orgId }), { claimed: 0, delivered: 0, retrying: 0, refused: 0 });
      assert.equal(fake.reports.length, 1, "a delivered report is never sent twice");
    });

    test("retries with a growing backoff while Base is down", async () => {
      await fresh();
      fake.force = { match: /\/report$/, status: 503, body: { kind: "error", code: "unavailable" } };
      await ask(key());
      const due: number[] = [];
      for (let i = 0; i < 4; i++) {
        advance(24 * 3_600_000);
        const r = await gov.deliverOutcomes!({ orgId });
        assert.deepEqual([r.claimed, r.retrying], [1, 1]);
        const [row] = await outbox();
        assert.equal(row.state, "pending");
        due.push(row.nextAttemptAt.getTime() - clock.getTime());
      }
      assert.ok(due[1] > due[0] && due[2] > due[1], `the wait grows: ${due.join(", ")}`);
      assert.ok(due[3] <= 15 * 60_000 + 1, "and is capped");
      // Not due again until the wait is over.
      assert.equal((await gov.deliverOutcomes!({ orgId })).claimed, 0);
    });

    test("stops at a refusal: recorded on the row, never retried, the request is not touched", async () => {
      await fresh();
      fake.force = { match: /\/report$/, status: 500, body: {}, times: 1 };
      await ask(key());
      fake.force = { match: /\/report$/, status: 409, body: { kind: "refused", code: "approval_mismatch" } };
      advance(60_000);
      assert.deepEqual(await gov.deliverOutcomes!({ orgId }), { claimed: 1, delivered: 0, retrying: 0, refused: 1 });
      const [row] = await outbox();
      assert.deepEqual([row.state, row.lastError], ["refused", "approval_mismatch"]);
      advance(24 * 3_600_000);
      assert.equal((await gov.deliverOutcomes!({ orgId })).claimed, 0);
      assert.equal((await rows())[0].status, "executed");
    });

    test("already_settled means an earlier try landed: delivered, not a refusal", async () => {
      await fresh();
      fake.force = { match: /\/report$/, status: 500, body: {}, times: 1 };
      await ask(key());
      fake.force = { match: /\/report$/, status: 409, body: { kind: "refused", code: "already_settled" } };
      advance(60_000);
      assert.deepEqual(await gov.deliverOutcomes!({ orgId }), { claimed: 1, delivered: 1, retrying: 0, refused: 0 });
      assert.equal((await outbox())[0].state, "delivered");
    });

    test("a refusal on the first try is not queued for retry and settles nothing, but it is recorded (BASE0B LOW 5)", async () => {
      await fresh();
      fake.force = { match: /\/report$/, status: 409, body: { kind: "refused", code: "approval_mismatch" } };
      const out = await ask(key());
      assert.equal(out.kind, "executed", "the caller still gets the action's own result");
      assert.deepEqual((await outbox()).map((o) => [o.state, o.lastError]), [["refused", "approval_mismatch"]], "one refused row, with Base's code, is the record");
      assert.equal((await rows())[0].status, "approved");
      advance(24 * 3_600_000);
      assert.equal((await gov.deliverOutcomes!({ orgId })).claimed, 0, "and it is never sent again");
    });

    test("an unknown outcome queued while Base is down is replaced by the final one: one row, one report", async () => {
      await fresh();
      const k = key();
      const p = params();
      fake.force = { match: /\/report$/, status: 500, body: {} };
      behaviour = ["unknown", "ok"];
      await assert.rejects(ask(k, p), /timed out/);
      assert.deepEqual((await outbox()).map((o) => [o.state, (o.outcome as { unknown?: boolean }).unknown]), [["pending", true]]);
      await ask(k, p);
      const queued = await outbox();
      assert.equal(queued.length, 1);
      assert.equal((queued[0].outcome as { ok?: boolean }).ok, true);
      fake.force = null;
      advance(60_000);
      await gov.deliverOutcomes!({ orgId });
      assert.deepEqual(fake.reports.map((r) => Object.keys(r.outcome)[0]), ["ok"]);
    });

    test("a row is never claimed by two deliverers at once", async () => {
      await fresh();
      fake.force = { match: /\/report$/, status: 500, body: {}, times: 1 };
      await ask(key());
      advance(60_000);
      const [a, b] = await Promise.all([gov.deliverOutcomes!({ orgId }), gov.deliverOutcomes!({ orgId })]);
      assert.equal(a.claimed + b.claimed, 1);
      assert.equal(fake.reports.length, 1);
    });

    test("other orgs' rows are not delivered by a run scoped to one org", async () => {
      await fresh();
      fake.force = { match: /\/report$/, status: 500, body: {}, times: 1 };
      await ask(key());
      advance(60_000);
      assert.equal((await gov.deliverOutcomes!({ orgId: randomUUID() })).claimed, 0);
      assert.equal((await outbox())[0].state, "pending");
    });
  });

  describe("the cron route", () => {
    const hit = (app: ReturnType<typeof outcomeCronRoutes>, bearer?: string, method: "GET" | "POST" = "GET") => app.request("/internal/governance/deliver-outcomes", { method, headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });

    test("takes the cron secret, and delivers the due outcomes of its own shop only", async () => {
      await fresh();
      fake.force = { match: /\/report$/, status: 500, body: {}, times: 1 };
      await ask(key());
      fake.force = null;
      clock = new Date(Date.now() + 3_600_000);
      assert.equal((await hit(outcomeCronRoutes(rt, "s3cret", orgId))).status, 401);
      assert.equal((await hit(outcomeCronRoutes(rt, "s3cret", orgId), "wrong")).status, 401);
      assert.deepEqual(await (await hit(outcomeCronRoutes(rt, "s3cret", randomUUID()), "s3cret")).json(), { enabled: true, claimed: 0, delivered: 0, retrying: 0, refused: 0 });
      assert.deepEqual(await (await hit(outcomeCronRoutes(rt, "s3cret", orgId), "s3cret")).json(), { enabled: true, claimed: 1, delivered: 1, retrying: 0, refused: 0 });
    });

    test("the deployment scheduler delivers outcomes for active shops, disabled shops, and the platform", async () => {
      const t2 = await testDatabase("b0cron");
      try {
        behaviour = [];
        fake.reports.length = 0;
        const active = await seedShop(t2.db);
        const disabled = await seedShop(t2.db);
        const gov = baseGovernance(t2.db, { url: fake.url, key: fake.agentKey });
        fake.force = { match: /\/report$/, status: 500, body: {}, times: 3 };
        for (const { orgId } of [active, disabled]) {
          fake.setRule(orgId, "cm.product.create", { level: 2 });
          const actor: Actor = { kind: "agent", id: randomUUID(), display: "bot", role: "agent", orgId, onBehalfOf: randomUUID() };
          const result = await governed({ db: t2.db, gov, executors: executors() }, { action: "cm.product.create", params: params(), actor, idempotencyKey: key() });
          assert.equal(result.kind, "executed");
        }
        await t2.db.update(shops).set({ disabledAt: new Date() }).where(eq(shops.orgId, disabled.orgId));

        fake.setRule(PLATFORM_ORG, "cm.shop.create", { level: 2 });
        const secret = key();
        const platformKey = `cmplat_${"a".repeat(43)}`;
        const app = await createShopApp(t2.db, { env: { CRON_SECRET: secret, ARCHWAY_PLATFORM_ADMIN_KEY: platformKey, ARCHWAY_GOVERNANCE: "base", BASE_API_URL: fake.url, BASE_AGENT_KEY: fake.agentKey } });
        const platformOutcome = await app.request("/admin/v1/platform/shops", {
          method: "POST", headers: { authorization: `Bearer ${platformKey}`, "content-type": "application/json" },
          body: JSON.stringify({ name: "New shop", handle: "new-shop" }),
        });
        assert.equal(platformOutcome.status, 201);

        const due = await t2.db.update(govOutcomeOutbox).set({ nextAttemptAt: new Date(0) }).where(eq(govOutcomeOutbox.state, "pending")).returning();
        assert.deepEqual(new Set(due.map(row => row.orgId)), new Set([active.orgId, disabled.orgId, PLATFORM_ORG]));
        assert.equal((await hit(app)).status, 401);
        assert.equal(fake.reports.length, 0);
        const response = await hit(app, secret);
        assert.equal(response.status, 200);
        const expected = await t2.db.select({ id: govRequests.baseRequestId }).from(govRequests);
        assert.deepEqual(new Set(fake.reports.map(report => report.id)), new Set(expected.map(row => row.id)));
        assert.deepEqual(await response.json(), { enabled: true, claimed: 3, delivered: 3, retrying: 0, refused: 0 });
        assert.deepEqual(await (await hit(app, secret, "POST")).json(), { enabled: true, claimed: 0, delivered: 0, retrying: 0, refused: 0 });
        assert.equal(fake.reports.length, 3);
      } finally { await t2.drop(); }
    });

    test("standalone has nothing to deliver and says so", async () => {
      await fresh("standalone");
      assert.deepEqual(await (await hit(outcomeCronRoutes(rt, "s3cret"), "s3cret")).json(), { enabled: false, claimed: 0, delivered: 0, retrying: 0, refused: 0 });
    });
  });
});
