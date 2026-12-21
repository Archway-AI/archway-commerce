// BASE0B (VBASE0 MED 3 and LOW 5, 6, 7): what is owed to Base is never dropped silently, and is never sent after it has stopped being true.
//
//   MED 3  A final outcome meets a queued `unknown` that Base refused, and Base is down: the final was dropped, so Base never learned the end.
//   LOW 5  Base refuses a report the first time it is sent: nothing durable said so. A refused outbox row is the record an operator reads.
//   LOW 6  A queued `unknown` is sent after the request already ended here: Base would hear "unknown" after the end.
//   LOW 7  A delivery run of 25 rows at 5 s each outlasts its 60 s lease, so a second deliverer took rows still being sent; and a 400 from Base ended the
//          retries for good, though Base may only be refusing what an earlier version of this code sent.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { testDatabase } from "../checkout/test-support.ts";
import { govOutcomeOutbox, govRequests, orgs } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { baseGovernance } from "./base.ts";
import { FakeBase } from "./fake-base.ts";
import type { Actor, Governance } from "./port.ts";
import { governed } from "./run.ts";
import type { Executors, GovRuntime } from "./run.ts";
import { deliverDue } from "./outcome-outbox.ts";

const unknownError = () => Object.assign(new Error("the provider timed out"), { outcomeUnknown: true });

describe("the outcomes owed to Base", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let fake: FakeBase;
  let orgId: string;
  let clock: Date;
  let gov: Governance;
  let rt: GovRuntime;
  let agent: Actor;
  let behaviour: Array<"ok" | "unknown">;
  const key = () => `k-${randomUUID()}`;
  const params = () => ({ title: "T", handle: `t-${randomUUID().slice(0, 8)}` });
  const rows = () => t.db.select().from(govRequests).where(eq(govRequests.orgId, orgId));
  const outbox = () => t.db.select().from(govOutcomeOutbox).where(eq(govOutcomeOutbox.orgId, orgId));
  const advance = (ms: number) => { clock = new Date(clock.getTime() + ms); };
  const baseDown = () => { fake.force = { match: /\/report$/, status: 500, body: {} }; };

  before(async () => { t = await testDatabase("b0final"); fake = await new FakeBase().start(); });
  after(async () => { await fake.stop(); await t.drop(); });

  const executors: Executors = {
    "cm.product.create": async () => {
      if ((behaviour.shift() ?? "ok") === "unknown") throw unknownError();
      return { status: 201, body: { ok: true } };
    },
  };
  const fresh = async (timeoutMs = 500) => {
    orgId = randomUUID();
    await t.db.insert(orgs).values({ id: orgId, name: `org ${orgId}` });
    clock = new Date("2026-12-07T12:00:00Z");
    behaviour = [];
    fake.force = null;
    fake.reports.length = 0;
    fake.setRule(orgId, "cm.product.create", { level: 2 });
    gov = baseGovernance(t.db, { url: fake.url, key: fake.agentKey, timeoutMs }, { now: () => clock });
    rt = { db: t.db, gov, executors };
    agent = { kind: "agent", id: randomUUID(), display: "bot", role: "agent", orgId, onBehalfOf: randomUUID() };
  };
  const ask = (k: string, p = params()) => governed(rt, { action: "cm.product.create", params: p, actor: agent, idempotencyKey: k });

  describe("MED 3: a final outcome is never dropped", () => {
    test("an unknown that Base refused does not stop the end from being queued when Base is down", async () => {
      await fresh();
      const k = key();
      const p = params();
      baseDown();
      behaviour = ["unknown", "ok"];
      await assert.rejects(ask(k, p), /timed out/);
      fake.force = { match: /\/report$/, status: 403, body: { code: "FORBIDDEN" } };
      advance(60_000);
      assert.equal((await gov.deliverOutcomes!({ orgId })).refused, 1);
      assert.deepEqual((await outbox()).map((o) => o.state), ["refused"], "Base said no to the unknown");

      baseDown();
      const out = await ask(k, p);
      assert.equal(out.kind, "executed");
      const [queued] = await outbox();
      assert.deepEqual([queued.state, (queued.outcome as { ok?: boolean }).ok], ["pending", true], "the end is queued, not dropped");

      fake.force = null;
      advance(60 * 60_000);
      assert.equal((await gov.deliverOutcomes!({ orgId })).delivered, 1);
      assert.deepEqual(fake.reports.map((r) => Object.keys(r.outcome)[0]), ["ok"], "Base is told the end");
    });

    test("an outcome that cannot be queued is logged as an error and the row that blocks it is kept", async () => {
      await fresh();
      const { id } = await gov.submit({ action: "cm.product.create", params: params(), actor: agent, idempotencyKey: key() });
      fake.force = { match: /\/report$/, status: 403, body: { code: "forbidden" } };
      await assert.rejects(gov.report(orgId, id, { ok: true }));
      const lines: string[] = [];
      const restore = setLogSink((line, level) => { if (level === "error") lines.push(line); });
      try { await assert.rejects(gov.report(orgId, id, { ok: false, error: "different" })); } finally { restore(); }
      const logged = lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.event === "governance.outcome_not_queued");
      assert.ok(logged, `an error line was written: ${lines.join(" | ")}`);
      assert.equal(logged.requestId, id);
      assert.deepEqual(logged.outcome, { ok: false, error: "different" }, "the outcome is in the log, so it is kept");
      assert.deepEqual((await outbox()).map((o) => [o.state, o.outcome]), [["refused", { ok: true }]], "the blocking row is untouched");
    });
  });

  test("a late unknown leaves a queued final intact", async () => {
    await fresh();
    baseDown();
    const { request } = await ask(key());
    const [before] = await outbox();
    await gov.report(orgId, request.id, { unknown: true, reason: "awaiting confirmation" });
    assert.deepEqual(await outbox(), [before]);
  });

  test("a final delivered inline replaces the earlier refused unknown in the outbox", async () => {
    await fresh();
    const r = await gov.submit({ action: "cm.product.create", params: params(), actor: agent, idempotencyKey: key() });
    fake.force = { match: /\/report$/, status: 403, body: { code: "FORBIDDEN" } };
    await assert.rejects(gov.report(orgId, r.id, { unknown: true, reason: "timeout" }));
    fake.force = null;
    await gov.report(orgId, r.id, { ok: true });
    assert.deepEqual((await outbox()).map(o => [o.state, o.outcome]), [["delivered", { ok: true }]]);
  });

  test("a refused final prevents a later inline unknown from being reported", async () => {
    await fresh();
    const r = await gov.submit({ action: "cm.product.create", params: params(), actor: agent, idempotencyKey: key() });
    fake.force = { match: /\/report$/, status: 409, body: { code: "approval_mismatch" } };
    await assert.rejects(gov.report(orgId, r.id, { ok: true }));
    fake.force = null;
    await gov.report(orgId, r.id, { unknown: true, reason: "timeout" });
    assert.deepEqual(fake.reports, []);
    assert.equal((await rows())[0].status, "approved");
  });

  test("an unknown is durable before the first HTTP reply", async (tctx) => {
    await fresh();
    const r = await gov.submit({ action: "cm.product.create", params: params(), actor: agent, idempotencyKey: key() });
    const unknown = { unknown: true as const, reason: "awaiting confirmation" };
    const fetch = globalThis.fetch;
    let durableStatus: string | undefined;
    tctx.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
      durableStatus = (await rows())[0].status;
      return fetch(url, init);
    });
    await gov.report(orgId, r.id, unknown);
    assert.equal(durableStatus, "outcome_unknown");
  });

  for (const sender of ["inline", "queue"] as const) {
    test(`an in-flight ${sender} unknown cannot arrive after a final`, async (tctx) => {
      await fresh(5_000);
      const r = await gov.submit({ action: "cm.product.create", params: params(), actor: agent, idempotencyKey: key() });
      const unknown = { unknown: true as const, reason: "awaiting confirmation" };
      if (sender === "queue") {
        baseDown();
        await gov.report(orgId, r.id, unknown);
        advance(60_000);
        fake.force = null;
      }
      const received = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const fetch = globalThis.fetch;
      const sent: string[] = [];
      tctx.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
        const { outcome } = JSON.parse(String(init.body));
        if (outcome.unknown) {
          received.resolve();
          await release.promise;
        }
        sent.push(outcome.unknown ? "unknown" : "final");
        return fetch(url, init);
      });
      const first = sender === "inline" ? gov.report(orgId, r.id, unknown) : gov.deliverOutcomes!({ orgId });
      await received.promise;
      try {
        await t.pool.query("select id from base.cm__gov_requests where org_id = $1 and id = $2 for update nowait", [orgId, r.id]);
        await t.pool.query("select request_id from base.cm__gov_outcome_outbox where org_id = $1 and request_id = $2 for update nowait", [orgId, r.id]);
        await gov.report(orgId, r.id, { ok: true });
        assert.deepEqual(sent, [], "the final waits for the in-flight unknown");
      } finally {
        release.resolve();
        await first;
      }
      assert.deepEqual(sent, ["unknown", "final"]);
      assert.deepEqual(fake.reports.map(x => x.outcome), [unknown, { ok: true }]);
    });
  }

  test("the receiver ignores an unknown packet that arrives after settlement", async () => {
    await fresh();
    const { request } = await ask(key());
    const res = await fetch(`${fake.url}/v1/commerce/requests/${request.baseRequestId}/report`, {
      method: "POST",
      headers: { authorization: `Bearer ${fake.agentKey}`, "content-type": "application/json" },
      body: JSON.stringify({ outcome: { unknown: true, reason: "timeout" } }),
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code.toLowerCase(), "already_settled");
    assert.equal(fake.reports.length, 1);
  });

  test("Base's refusal of a final staged behind an unknown leaves the request unsettled", async (tctx) => {
    await fresh(5_000);
    const { id } = await gov.submit({ action: "cm.product.create", params: params(), actor: agent, idempotencyKey: key() });
    const received = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const fetch = globalThis.fetch;
    tctx.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
      const { outcome } = JSON.parse(String(init.body));
      if (!outcome.unknown) return Response.json({ code: "FORBIDDEN" }, { status: 403 });
      received.resolve();
      await release.promise;
      return fetch(url, init);
    });
    const unknown = { unknown: true as const, reason: "awaiting confirmation" };
    const first = gov.report(orgId, id, unknown);
    await received.promise;
    try {
      await gov.report(orgId, id, { ok: true });
    } finally {
      release.resolve();
      await first;
    }
    assert.deepEqual(fake.reports.map((report) => report.outcome), [unknown]);
    assert.equal((await rows())[0].status, "outcome_unknown");
    assert.deepEqual((await outbox()).map((row) => [row.state, row.lastError]), [["refused", "forbidden"]]);
  });

  test("a reply from an expired sender cannot overwrite a reclaimed report", async (tctx) => {
    await fresh(5_000);
    const { id } = await gov.submit({ action: "cm.product.create", params: params(), actor: agent, idempotencyKey: key() });
    const received = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const fetch = globalThis.fetch;
    let attempts = 0;
    tctx.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
      if (++attempts !== 1) return fetch(url, init);
      received.resolve();
      await release.promise;
      return Response.json({ code: "FORBIDDEN" }, { status: 403 });
    });
    const first = gov.report(orgId, id, { ok: true });
    await received.promise;
    try {
      const [claimed] = await outbox();
      assert.equal(claimed.state, "pending");
      advance(60_001);
      assert.deepEqual(await gov.deliverOutcomes!({ orgId }), { claimed: 1, delivered: 1, retrying: 0, refused: 0 });
    } finally {
      release.resolve();
      await first;
    }
    assert.equal(fake.reports.length, 1);
    assert.equal((await rows())[0].status, "executed");
    assert.deepEqual((await outbox()).map((row) => [row.state, row.lastError]), [["delivered", null]]);
  });

  test("an initial 400 retains the outcome for an hourly retry", async () => {
    await fresh();
    fake.force = { match: /\/report$/, status: 400, body: { code: "invalid_request" } };
    await ask(key());
    const [row] = await outbox();
    assert.equal(row.state, "pending");
    assert.equal(row.nextAttemptAt.getTime() - clock.getTime(), 3_600_000);
    assert.match(row.lastError!, /invalid_request/);
    fake.force = null;
    advance(3_600_000);
    assert.equal((await gov.deliverOutcomes!({ orgId })).delivered, 1);
    assert.deepEqual(fake.reports.map(r => r.outcome), [row.outcome]);
  });

  describe("LOW 5: a report Base refuses leaves a record", () => {
    test("a final outcome refused on the first try is recorded as a refused row with Base's code, and settles nothing", async () => {
      await fresh();
      fake.force = { match: /\/report$/, status: 409, body: { kind: "refused", code: "approval_mismatch" } };
      const out = await ask(key());
      assert.equal(out.kind, "executed", "the caller still gets the action's own result");
      const [row] = await outbox();
      assert.deepEqual([row.state, row.lastError, (row.outcome as { ok?: boolean }).ok], ["refused", "approval_mismatch", true]);
      assert.equal((await rows())[0].status, "approved", "Base did not take it, so nothing is settled here");
    });

    test("an unknown refused on the first try is recorded too, and the request is still outcome_unknown", async () => {
      await fresh();
      fake.force = { match: /\/report$/, status: 403, body: { code: "FORBIDDEN" } };
      behaviour = ["unknown"];
      await assert.rejects(ask(key()), /timed out/);
      const [row] = await outbox();
      assert.deepEqual([row.state, row.lastError], ["refused", "forbidden"]);
      assert.equal((await rows())[0].status, "outcome_unknown");
    });
  });

  describe("LOW 6: an unknown is not sent after the end", () => {
    test("a queued unknown whose request has ended here is not sent: it is marked superseded", async () => {
      await fresh();
      baseDown();
      behaviour = ["unknown"];
      await assert.rejects(ask(key()), /timed out/);
      assert.deepEqual((await outbox()).map((o) => (o.outcome as { unknown?: boolean }).unknown), [true]);
      // The request ended here while the row waited, by a path that did not touch the row.
      await t.pool.query("update base.cm__gov_requests set status = 'executed', outcome = '{\"ok\":true}' where org_id = $1", [orgId]);
      fake.force = null;
      advance(60 * 60_000);
      const result = await gov.deliverOutcomes!({ orgId });
      assert.deepEqual(fake.reports, [], "Base was not told `unknown` after the end");
      assert.equal(result.delivered, 0);
      const [row] = await outbox();
      assert.deepEqual([row.state, row.lastError], ["delivered", "superseded: the request ended here"]);
    });
  });

  describe("LOW 7: the lease and a 400", () => {
    test("rows claimed for a run stay claimed for the longest it can take: rows times the send timeout, plus a margin", async () => {
      await fresh();
      baseDown();
      await ask(key());
      await ask(key());
      await ask(key());
      fake.force = null;
      advance(60 * 60_000);
      let seen: { next: number }[] = [];
      await deliverDue(t.db, async () => {
        const [row] = await t.db.select().from(govOutcomeOutbox).where(eq(govOutcomeOutbox.orgId, orgId)).limit(1);
        seen.push({ next: row.nextAttemptAt.getTime() });
        return null;
      }, () => clock, { orgId, limit: 5, sendTimeoutMs: 20_000 });
      assert.equal(seen.length, 3, "three rows");
      for (const s of seen) assert.ok(s.next - clock.getTime() >= 5 * 20_000, `lease ${(s.next - clock.getTime()) / 1000} s is shorter than the run`);
    });

    test("a second deliverer does not take a row while the first is still sending", async () => {
      await fresh(5_000);
      baseDown();
      await ask(key());
      fake.force = null;
      advance(60 * 60_000);
      let second = { claimed: -1 };
      const first = deliverDue(t.db, async () => {
        advance(100_000); // the first deliverer is slow: longer than the old 60 s lease
        second = await deliverDue(t.db, async () => null, () => clock, { orgId });
        return null;
      }, () => clock, { orgId, sendTimeoutMs: 5_000, limit: 25 });
      await first;
      assert.equal(second.claimed, 0);
    });

    test("a 400 is not final: the row waits an hour and is sent again, so a fix that is deployed is picked up", async () => {
      await fresh();
      baseDown();
      await ask(key());
      fake.force = { match: /\/report$/, status: 400, body: { kind: "invalid", code: "invalid_request" } };
      advance(60 * 60_000);
      assert.deepEqual(await gov.deliverOutcomes!({ orgId }), { claimed: 1, delivered: 0, retrying: 1, refused: 0 });
      let [row] = await outbox();
      assert.deepEqual([row.state, row.lastError?.includes("invalid_request")], ["pending", true]);
      assert.ok(row.nextAttemptAt.getTime() - clock.getTime() >= 55 * 60_000, "it waits about an hour, not seconds");
      assert.equal((await gov.deliverOutcomes!({ orgId })).claimed, 0, "not before the hour is up");
      // The code is fixed and deployed: Base takes it.
      fake.force = null;
      advance(61 * 60_000);
      assert.deepEqual(await gov.deliverOutcomes!({ orgId }), { claimed: 1, delivered: 1, retrying: 0, refused: 0 });
      [row] = await outbox();
      assert.equal(row.state, "delivered");
    });

    test("a 403 is still final", async () => {
      await fresh();
      baseDown();
      await ask(key());
      fake.force = { match: /\/report$/, status: 403, body: { code: "FORBIDDEN" } };
      advance(60 * 60_000);
      assert.equal((await gov.deliverOutcomes!({ orgId })).refused, 1);
    });
  });
});
