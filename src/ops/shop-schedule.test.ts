import assert from "node:assert/strict";
import { test } from "node:test";
import { runShopSchedule } from "./shop-schedule.ts";

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { opened, open };
};
const settle = () => new Promise(resolve => setImmediate(resolve));
const schedule = (shops: string[], mark: (orgId: string) => Promise<unknown> = async () => undefined) => ({ order: async () => shops, mark });

test("a slow shop first does not delay the next shop's start", async () => {
  const slow = gate();
  const started: string[] = [];
  const out = runShopSchedule(schedule(["a", "b"]), async orgId => {
    started.push(orgId);
    if (orgId === "a") await slow.opened;
    return orgId;
  }, { concurrency: 4 });
  await settle();
  assert.deepEqual(started, ["a", "b"], "b starts while a is still running");
  slow.open();
  const batch = await out;
  assert.deepEqual(batch.attempts, [{ orgId: "a", value: "a" }, { orgId: "b", value: "b" }], "attempts keep the schedule's order");
  assert.equal(batch.deferred, 0);
});

test("no more than the given number of shops run at once", async () => {
  const release = gate();
  let running = 0;
  let peak = 0;
  const out = runShopSchedule(schedule(["a", "b", "c", "d", "e", "f"]), async orgId => {
    peak = Math.max(peak, ++running);
    await release.opened;
    running--;
    return orgId;
  }, { concurrency: 4 });
  await settle();
  assert.equal(running, 4);
  release.open();
  const batch = await out;
  assert.equal(peak, 4);
  assert.equal(batch.attempts.length, 6);
});

test("without a concurrency the shops run one after another", async () => {
  const slow = gate();
  const started: string[] = [];
  const out = runShopSchedule(schedule(["a", "b"]), async orgId => {
    started.push(orgId);
    if (orgId === "a") await slow.opened;
    return orgId;
  });
  await settle();
  assert.deepEqual(started, ["a"]);
  slow.open();
  await out;
  assert.deepEqual(started, ["a", "b"]);
});

test("a concurrency of 0, a negative number or NaN still runs every shop, one at a time", async () => {
  for (const concurrency of [0, -1, Number.NaN, 0.4]) {
    const out = await runShopSchedule(schedule(["a", "b", "c"]), async orgId => orgId, { concurrency });
    assert.deepEqual(out.attempts.map(a => a.orgId), ["a", "b", "c"]);
    assert.equal(out.deferred, 0);
  }
});

test("no shop starts after the deadline", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const started: string[] = [];
  const batch = await runShopSchedule(schedule(["a", "b", "c", "d"]), async orgId => {
    started.push(orgId);
    if (orgId === "b") t.mock.timers.tick(1_000);
    return orgId;
  }, { budgetMs: 1_000, concurrency: 2 });
  assert.deepEqual(started, ["a", "b"]);
  assert.deepEqual(batch.attempts.map(a => a.orgId), ["a", "b"]);
  assert.equal(batch.shops, 4);
  assert.equal(batch.deferred, 2);

  const none = await runShopSchedule(schedule(["a"]), async orgId => orgId, { budgetMs: 0, concurrency: 2 });
  assert.deepEqual(none, { attempts: [], shops: 1, deferred: 1 });
});

test("the deadline is checked again after the rotation mark", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const started: string[] = [];
  const batch = await runShopSchedule(schedule(["a", "b"], async () => { t.mock.timers.tick(1_000); }), async orgId => {
    started.push(orgId);
    return orgId;
  }, { budgetMs: 1_000, concurrency: 2 });
  assert.deepEqual(started, []);
  assert.equal(batch.deferred, 2);
});

test("a slow rotation write cannot take a reserved slot away from a shop", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const marked: string[] = [];
  const batch = await runShopSchedule(schedule(["a", "b"], orgId => {
    marked.push(orgId);
    t.mock.timers.tick(1_001);
    throw new Error("write unavailable");
  }), async orgId => orgId, { budgetMs: 6_000, minRemainingMs: 5_000 });
  assert.deepEqual(batch.attempts, [{ orgId: "a", value: "a" }]);
  assert.deepEqual(marked, ["a"]);
  assert.equal(batch.deferred, 1);
});

test("reserved slots count an error but keep an unstarted shop first when a sibling finishes", async () => {
  const marked: string[] = [];
  const slow = gate();
  const batch = runShopSchedule(schedule(["a", "b", "c"], async orgId => { marked.push(orgId); }), async orgId => {
    if (orgId === "a") return undefined;
    await slow.opened;
    throw new Error("shop unavailable");
  }, { concurrency: 2, minRemainingMs: 5_000 });
  await settle();
  slow.open();
  const result = await batch;
  assert.deepEqual(marked, ["b"]);
  assert.deepEqual(result.attempts.map(a => [a.orgId, "error" in a]), [["b", true]]);
  assert.equal(result.deferred, 2);
});

test("one shop's error does not stop the others", async () => {
  const batch = await runShopSchedule(schedule(["a", "b", "c"]), async orgId => {
    if (orgId === "b") throw new Error("b failed");
    return orgId;
  }, { concurrency: 2 });
  assert.deepEqual(batch.attempts.map(a => [a.orgId, "error" in a]), [["a", false], ["b", true], ["c", false]]);
  assert.equal(batch.deferred, 0);
});

test("a failed rotation write does not stop any shop", async () => {
  const marked: string[] = [];
  const batch = await runShopSchedule(schedule(["a", "b", "c"], async orgId => {
    marked.push(orgId);
    throw new Error("new row violates row-level security policy");
  }), async orgId => orgId, { concurrency: 2 });
  assert.deepEqual(marked.sort(), ["a", "b", "c"]);
  assert.deepEqual(batch.attempts.map(a => "value" in a && a.value), ["a", "b", "c"]);
});

test("a shop that returns undefined ends the starting of new shops; shops in flight finish and count", async () => {
  const slow = gate();
  const started: string[] = [];
  const out = runShopSchedule(schedule(["a", "b", "c", "d"]), async orgId => {
    started.push(orgId);
    if (orgId === "a") return undefined;
    await slow.opened;
    return orgId;
  }, { concurrency: 2 });
  await settle();
  slow.open();
  const batch = await out;
  assert.deepEqual(started, ["a", "b"]);
  assert.deepEqual(batch.attempts, [{ orgId: "b", value: "b" }]);
  assert.equal(batch.shops, 4);
  assert.equal(batch.deferred, 3);
});
