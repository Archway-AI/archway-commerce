// BASE0B (VBASE0 MED 2): a payment link's life, and the window in which an earlier try's session is looked for, count from when the request FIRST RAN,
// not from when it was made. A request approved a day after it was made used to get a link that lived 31 minutes; one retried after 23.5 hours used to change
// the session's parameters, which Stripe refuses for a key it still holds.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { testDatabase } from "../checkout/test-support.ts";
import { govRequests, orgs } from "../db/schema.ts";
import { claimRequest } from "./ledger.ts";
import type { Actor } from "./port.ts";
import { governed } from "./run.ts";
import type { ExecCtx, Executors } from "./run.ts";
import { standaloneGovernance } from "./standalone.ts";

describe("the time a request first ran", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let orgId: string;
  let owner: Actor;
  let seen: ExecCtx[];
  before(async () => { t = await testDatabase("b0first"); });
  after(async () => { await t.drop(); });

  const executors: Executors = {
    "cm.order_edit.send_payment_link": async (ctx) => { seen.push(ctx); throw Object.assign(new Error("the provider timed out"), { outcomeUnknown: true }); },
  };
  const ask = async (key: string) => {
    try { return await governed({ db: t.db, gov: standaloneGovernance(t.db), executors }, { action: "cm.order_edit.send_payment_link", params: { id: "e", owedMinor: 100 }, actor: owner, idempotencyKey: key }); }
    catch { return undefined; }
  };
  const row = async (key: string) => (await t.db.select().from(govRequests).where(eq(govRequests.idempotencyKey, key)))[0];
  const fresh = async () => {
    orgId = randomUUID();
    seen = [];
    await t.db.insert(orgs).values({ id: orgId, name: `org ${orgId}` });
    owner = { kind: "person", id: randomUUID(), display: "Owen", role: "owner", orgId };
  };

  test("the first claim sets it, and a later claim does not move it", async () => {
    await fresh();
    const key = `k-${randomUUID()}`;
    await ask(key);
    const first = (await row(key)).firstRunAt;
    assert.ok(first, "set when the request first ran");
    assert.ok(Math.abs(first.getTime() - Date.now()) < 10_000);
    await t.pool.query("update base.cm__gov_requests set first_run_at = now() - interval '5 hours' where idempotency_key = $1", [key]);
    const before5h = (await row(key)).firstRunAt!;
    await ask(key); // a second run of the same request (outcome unknown, so it runs again)
    assert.equal((await row(key)).firstRunAt!.getTime(), before5h.getTime(), "the second claim left it where it was");
  });

  test("an executor is told the request began when it first ran, not when it was made", async () => {
    await fresh();
    const key = `k-${randomUUID()}`;
    await ask(key);
    // The request was made two days ago and first ran an hour ago: its session's life counts from the hour.
    await t.pool.query("update base.cm__gov_requests set created_at = now() - interval '2 days', first_run_at = now() - interval '1 hour' where idempotency_key = $1", [key]);
    await ask(key);
    const ctx = seen.at(-1)!;
    assert.equal(ctx.resumed, true);
    assert.ok(ctx.startedAt, "has a start");
    assert.ok(Math.abs(ctx.startedAt.getTime() - (Date.now() - 3600_000)) < 10_000, `startedAt ${ctx.startedAt.toISOString()} is the first run`);
  });

  test("a request approved a day after it was made starts at the approval", async () => {
    await fresh();
    const key = `k-${randomUUID()}`;
    const agent: Actor = { kind: "agent", id: randomUUID(), display: "bot", role: "agent", orgId, onBehalfOf: randomUUID() };
    const gov = standaloneGovernance(t.db);
    const rt = { db: t.db, gov, executors };
    const asked = await governed(rt, { action: "cm.order_edit.send_payment_link", params: { id: "e", owedMinor: 100 }, actor: agent, idempotencyKey: key });
    assert.equal(asked.kind, "pending");
    await t.pool.query("update base.cm__gov_requests set created_at = now() - interval '30 hours' where idempotency_key = $1", [key]);
    const { decideAndRun } = await import("./run.ts");
    await decideAndRun(rt, orgId, asked.request.id, { ...owner, id: randomUUID() }, "approve");
    const ctx = seen.at(-1)!;
    assert.ok(Math.abs(ctx.startedAt!.getTime() - Date.now()) < 10_000, `startedAt ${ctx.startedAt!.toISOString()} is the approval's run, not the request's creation`);
  });

  test("claimRequest returns the row with it set", async () => {
    await fresh();
    const key = `k-${randomUUID()}`;
    const gov = standaloneGovernance(t.db);
    const r = await gov.submit({ action: "cm.order_edit.send_payment_link", params: { id: "e", owedMinor: 100 }, actor: owner, idempotencyKey: key });
    assert.equal(r.firstRunAt, null, "not run yet");
    const claimed = await claimRequest(t.db, orgId, r.id, undefined);
    assert.ok(claimed?.firstRunAt);
  });
});
