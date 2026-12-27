// One contract, two deciders. Every scenario below runs against the standalone adapter and against the Base adapter talking to a fake Base
// over real HTTP. The scenarios say what the port promises (allow, ask, deny, who may approve, run once, money, fail closed); where the
// two modes differ on purpose (an owner's own L1 request, who runs a money action) the harness says how, and the test reads that.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import pg from "pg";
import { after, before, describe, test } from "node:test";
import { and, asc, eq, sql } from "drizzle-orm";
import { testDatabase } from "../checkout/test-support.ts";
import { govPolicy, govReceipts, govRequests, orgs, shops } from "../db/schema.ts";
import { ACTIONS } from "./actions.ts";
import type { ActionName } from "./actions.ts";
import { baseGovernance } from "./base.ts";
import { FakeBase } from "./fake-base.ts";
import type { FakeRule } from "./fake-base.ts";
import { GovernanceError } from "./port.ts";
import type { Actor, Governance, Params } from "./port.ts";
import type { Rule } from "./policy.ts";
import { decideAndRun, governed, runApproved } from "./run.ts";
import type { Executors, GovRuntime } from "./run.ts";
import { standaloneGovernance } from "./standalone.ts";

type Db = Awaited<ReturnType<typeof testDatabase>>["db"];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One org, its people, and a way to set its rules and to break its decider. Each test makes its own, so tests do not meet. */
type Org = {
  id: string; rt: GovRuntime; calls: string[];
  owner: Actor; staff: Actor; staff2: Actor; agent: Actor; outsider: Actor;
  configure(rules: Partial<Record<ActionName, Rule>>): Promise<void>;
  /** Runtimes whose decider cannot answer, one per way it can fail. */
  broken(): Promise<{ name: string; rt: GovRuntime }[]>;
};
type Harness = { name: "standalone" | "base"; ownerBypass: boolean; fake?: FakeBase; org(): Promise<Org>; close(): Promise<void> };

const person = (orgId: string, role: "owner" | "staff", display: string): Actor => ({ kind: "person", id: randomUUID(), display, role, orgId });
const agentFor = (p: Actor): Actor => ({ kind: "agent", id: randomUUID(), display: `agent of ${p.display}`, role: "agent", orgId: p.orgId, onBehalfOf: p.id });

async function closedPort(): Promise<number> {
  return new Promise((resolve) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); }); });
}

async function harness(kind: Harness["name"], db: Db): Promise<Harness> {
  const fake = kind === "base" ? await new FakeBase().start() : undefined;
  const baseAt = (url: string, key = fake?.agentKey ?? "") => baseGovernance(db, { url, key, timeoutMs: 400 });
  return {
    name: kind,
    ownerBypass: kind === "standalone",
    fake,
    async close() { await fake?.stop(); },
    async org() {
      const id = randomUUID();
      await db.insert(orgs).values({ id, name: `org ${id}` });
      const owner = person(id, "owner", "Olive Owner");
      const staff = person(id, "staff", "Sam Staff");
      const calls: string[] = [];
      const executors: Executors = Object.fromEntries((Object.keys(ACTIONS) as ActionName[]).map((a) => [a, async (_ctx: unknown, params: Params) => {
        calls.push(a);
        await sleep(15);
        return { status: 200 as const, body: { ran: a, params } };
      }]));
      const gov: Governance = kind === "standalone" ? standaloneGovernance(db) : baseAt(fake!.url);
      const rt: GovRuntime = { db, gov, executors };
      return {
        id, rt, calls, owner, staff, staff2: person(id, "staff", "Sue Staff"), agent: agentFor(staff), outsider: person(randomUUID(), "staff", "Out Sider"),
        async configure(rules) {
          if (kind === "standalone") await db.insert(govPolicy).values({ orgId: id, rules }).onConflictDoUpdate({ target: govPolicy.orgId, set: { rules } });
          else for (const [action, rule] of Object.entries(rules)) fake!.setRule(id, action, { level: rule.level, twoPeople: rule.twoPeople } satisfies FakeRule);
        },
        async broken() {
          if (kind === "standalone") {
            const bad = async (rules: unknown) => { await db.insert(govPolicy).values({ orgId: id, rules }).onConflictDoUpdate({ target: govPolicy.orgId, set: { rules } }); };
            await bad({ "cm.product.update": { level: 7 } });
            return [{ name: "a policy row with an impossible level", rt }];
          }
          const out: { name: string; rt: GovRuntime }[] = [];
          for (const mode of ["reset", "server-error", "garbled", "slow"] as const) {
            const through = new FakeBase();
            through.mode = mode;
            await through.start();
            out.push({ name: `Base answers: ${mode}`, rt: { db, executors, gov: baseAt(through.url, through.agentKey) } });
            after(() => through.stop());
          }
          out.push({ name: "Base is not listening", rt: { db, executors, gov: baseAt(`http://127.0.0.1:${await closedPort()}`) } });
          return out;
        },
      };
    },
  };
}

const requests = async (db: Db, orgId: string) => db.select().from(govRequests).where(eq(govRequests.orgId, orgId));
const receipts = async (db: Db, orgId: string) => (await db.select().from(govReceipts).where(eq(govReceipts.orgId, orgId)).orderBy(asc(govReceipts.createdAt), asc(govReceipts.id)));
const events = async (db: Db, orgId: string) => (await receipts(db, orgId)).map((r) => r.event);
const refused = async (promise: Promise<unknown>, code: string, status?: number) => {
  await assert.rejects(promise, (e: unknown) => e instanceof GovernanceError && e.code === code && (status === undefined || e.status === status), `expected GovernanceError ${code}`);
};
const key = () => `k-${randomUUID()}`;

describe("the governance port: one contract, two deciders", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("gov"); });
  after(async () => { await t.drop(); });

  for (const kind of ["standalone", "base"] as const) {
    describe(`${kind} adapter`, () => {
      let h: Harness;
      before(async () => { h = await harness(kind, t.db); });
      after(async () => { await h.close(); });

      test("allow: a level 2 action runs once, and the request and receipts say who asked and what happened", async () => {
        const o = await h.org();
        await o.configure({ "cm.product.update": { level: 2 } });
        const preview = await o.rt.gov.preview("cm.product.update", { id: "p1" }, o.agent);
        assert.deepEqual([preview.decision, preview.level, preview.movesMoney], ["allow", 2, false]);
        assert.equal((await requests(t.db, o.id)).length, 0, "a preview writes nothing");

        const out = await governed(o.rt, { action: "cm.product.update", params: { id: "p1" }, actor: o.agent, idempotencyKey: key() });
        assert.equal(out.kind, "executed");
        assert.deepEqual(o.calls, ["cm.product.update"]);
        const [row] = await requests(t.db, o.id);
        assert.deepEqual([row.status, row.requesterId, row.approval, row.executor], ["executed", o.agent.id, "policy", "commerce"]);
        assert.deepEqual(await events(t.db, o.id), ["requested", "executed"]);
        const [first] = await receipts(t.db, o.id);
        assert.deepEqual([first.requesterId, first.decision, first.paramsSha256 === row.paramsSha256], [o.agent.id, "allow", true]);
      });

      test("needs approval: a level 1 action by staff waits, runs nothing, and shows in the pending list", async () => {
        const o = await h.org();
        await o.configure({ "cm.product.delete": { level: 1 } });
        assert.equal((await o.rt.gov.preview("cm.product.delete", { id: "p1" }, o.staff)).decision, "needs_approval");
        const out = await governed(o.rt, { action: "cm.product.delete", params: { id: "p1" }, actor: o.staff, idempotencyKey: key() });
        assert.equal(out.kind, "pending");
        assert.deepEqual(o.calls, []);
        assert.deepEqual((await o.rt.gov.list(o.id, "pending")).map((r) => r.id), [out.request.id]);
        assert.deepEqual(await events(t.db, o.id), ["requested"]);
      });

      test("deny: level 0 refuses everyone, stores no request, runs nothing and leaves a denied receipt", async () => {
        const o = await h.org();
        await o.configure({ "cm.product.update": { level: 0 } });
        for (const actor of [o.owner, o.staff, o.agent]) {
          assert.equal((await o.rt.gov.preview("cm.product.update", {}, actor)).decision, "deny");
          await refused(governed(o.rt, { action: "cm.product.update", params: {}, actor, idempotencyKey: key() }), kind === "base" ? "policy_denied" : "observe_only", 403);
        }
        assert.deepEqual(o.calls, []);
        assert.equal((await requests(t.db, o.id)).length, 0);
        assert.deepEqual(await events(t.db, o.id), ["denied", "denied", "denied"]);
      });

      test("a bulk price edit cannot bypass an observe-only price policy", async () => {
        const o = await h.org();
        const action = "cm.product.bulk_edit";
        const params = { maxPriceChangePercent: 2 };
        await o.configure({ [action]: { level: 2 }, "cm.price.set": { level: 0 } });
        assert.equal((await o.rt.gov.preview(action, {}, o.staff)).decision, "allow");
        assert.equal((await o.rt.gov.preview(action, params, o.staff)).decision, "deny");
        await refused(governed(o.rt, { action, params, actor: o.staff, idempotencyKey: key() }),
          kind === "base" ? "separate_approvals" : "observe_only", kind === "base" ? 409 : 403);
        assert.deepEqual(o.calls, []);
      });

      test("a bound credential move respects the settings policy", async () => {
        const o = await h.org();
        const action = "cm.shop.secret_set";
        const params = { name: "webhooks.storefrontProtectionBypass", destinationSettings: { webhooks: { storefrontUrl: "https://store.example.com/hook" } } };
        const move = () => governed(o.rt, { action, params, actor: o.staff, idempotencyKey: key() });
        await o.configure({ [action]: { level: 2 }, "cm.shop.settings_update": { level: 0 } });
        assert.equal((await o.rt.gov.preview(action, params, o.staff)).decision, "deny");
        await refused(move(), kind === "base" ? "separate_approvals" : "observe_only", kind === "base" ? 409 : 403);
        assert.deepEqual(o.calls, []);
        await o.configure({ [action]: { level: 2 }, "cm.shop.settings_update": { level: 1 } });
        if (kind === "base") {
          await refused(move(), "separate_approvals", 409);
          const settings = await governed(o.rt, { action: "cm.shop.settings_update", params: { settings: params.destinationSettings }, actor: o.staff, idempotencyKey: key() });
          assert.equal(settings.kind, "pending");
          await decideAndRun(o.rt, o.id, settings.request.id, o.owner, "approve");
          await governed(o.rt, { action, params: { name: params.name, destination: params.destinationSettings.webhooks.storefrontUrl }, actor: o.staff, idempotencyKey: key() });
          assert.deepEqual(o.calls, ["cm.shop.settings_update", action]);
        } else {
          assert.equal((await move()).kind, "pending");
        }
      });

      test("a subscription draft's commit is held to the policy of each change it makes", async () => {
        const action = "cm.subscription.draft_commit";
        const at = "2027-03-01T00:00:00.000Z";
        const cases: [Params, ActionName][] = [
          [{ contractStatus: "cancelled" }, "cm.subscription.cancel"], [{ contractStatus: "paused" }, "cm.subscription.pause"],
          [{ contractStatus: "active" }, "cm.subscription.resume"], [{ nextBillingAt: at }, "cm.subscription.set_next_billing_date"],
          [{ contractStatus: "active", nextBillingAt: at }, "cm.subscription.set_next_billing_date"],
        ];
        for (const [change, strict] of cases) {
          const o = await h.org();
          const params = { draftId: "d1", snapshot: "s1", ...change };
          const ask = (p: Params = params) => governed(o.rt, { action, params: p, actor: o.staff, idempotencyKey: key() });
          const open = { level: 2 } as const;
          const others = { [action]: open, "cm.subscription.cancel": open, "cm.subscription.pause": open, "cm.subscription.resume": open, "cm.subscription.set_next_billing_date": open };
          await o.configure(others);
          if (kind === "base") {
            // Base authorizes one action per request, so it cannot hold such a commit to every policy at once: it is refused whatever the levels.
            const looked = await o.rt.gov.preview(action, params, o.staff);
            assert.deepEqual([looked.decision, looked.code], ["deny", "separate_approvals"], strict);
            assert.ok(looked.reason.includes(strict), looked.reason);
            await refused(ask(), "separate_approvals", 409);
            assert.equal((await ask({ draftId: "d1", snapshot: "s1" })).kind, "executed", "a draft that changes neither is held to its own policy only");
            assert.deepEqual(o.calls, [action]);
            continue;
          }
          assert.equal((await ask()).kind, "executed");
          await o.configure({ ...others, [strict]: { level: 0 } });
          assert.equal((await o.rt.gov.preview(action, params, o.staff)).decision, "deny", strict);
          await refused(ask(), "observe_only", 403);
          assert.equal((await events(t.db, o.id)).at(-1), "denied");
          assert.equal((await ask({ draftId: "d1", snapshot: "s1" })).kind, "executed", "a draft that changes neither is held to its own policy only");
          assert.deepEqual(o.calls, [action, action]);

          await o.configure({ ...others, [strict]: { level: 1 } });
          assert.equal((await o.rt.gov.preview(action, params, o.staff)).decision, "needs_approval", strict);
          const asked = await ask();
          assert.equal(asked.kind, "pending", strict);
          assert.equal(o.calls.length, 2);
          assert.equal((await decideAndRun(o.rt, o.id, asked.request.id, o.staff2, "approve")).kind, "executed");
          assert.equal(o.calls.length, 3);
        }
      });

      test("a policy tightened between a draft commit's look at its lifecycle actions and the request itself still denies it", async () => {
        const action = "cm.subscription.draft_commit";
        for (const [change, strict] of [[{ contractStatus: "cancelled" }, "cm.subscription.cancel"], [{ nextBillingAt: "2027-03-01T00:00:00.000Z" }, "cm.subscription.set_next_billing_date"]] as const) {
          const o = await h.org();
          const open = { level: 2 } as const;
          await o.configure({ [action]: open, "cm.subscription.cancel": open, "cm.subscription.set_next_billing_date": open });
          const params = { draftId: "d1", snapshot: "s1", ...change };
          if (h.fake) h.fake.afterPreview = () => h.fake!.setRule(o.id, strict, { level: 0 });
          else await o.configure({ [action]: open, [strict]: { level: 0 } });
          try {
            await refused(governed(o.rt, { action, params, actor: o.staff, idempotencyKey: key() }), kind === "base" ? "separate_approvals" : "observe_only");
          } finally { if (h.fake) h.fake.afterPreview = null; }
          assert.deepEqual(o.calls, [], `${strict}: nothing ran`);
          assert.equal((await requests(t.db, o.id)).filter((r) => r.status === "approved" || r.status === "executed").length, 0);
        }
      });

      test("owner-only once values wait for an owner after staff approves", async () => {
        const o = await h.org();
        for (const action of ["cm.app.create", "cm.app.install", "cm.app.rotate_secret", "cm.key.mint"] as const) {
          await o.configure({ [action]: { level: 1, twoPeople: true } });
          const asked = await governed(o.rt, { action, params: {}, actor: o.owner, idempotencyKey: key() });
          assert.equal(asked.kind, "pending");
          const decision = await decideAndRun(o.rt, o.id, asked.request.id, o.staff, "approve");
          assert.equal(decision.kind, "waiting");
          assert.equal(decision.request.status, "approved");
          assert.match(decision.message, /owner/i);
          await refused(runApproved(o.rt, o.id, asked.request.id, o.staff), "owner_only", 403);
          await refused(runApproved(o.rt, o.id, asked.request.id), "owner_only", 403);
          assert.deepEqual(o.calls, []);
          const done = await runApproved(o.rt, o.id, asked.request.id, o.owner);
          assert.equal(done.kind, "executed");
          assert.deepEqual(o.calls.splice(0), [action]);
        }
        const held = await governed(o.rt, { action: "cm.key.mint", params: {}, actor: o.owner, idempotencyKey: key() });
        const rejected = await decideAndRun(o.rt, o.id, held.request.id, o.staff, "reject");
        assert.equal(rejected.request.status, "rejected");
        assert.deepEqual(o.calls, []);
      });

      test("an action nobody declared is denied", async () => {
        const o = await h.org();
        const d = await o.rt.gov.preview("cm.shop.delete", {}, o.owner);
        assert.equal(d.decision, "deny");
        await assert.rejects(o.rt.gov.submit({ action: "cm.shop.delete", params: {}, actor: o.owner, idempotencyKey: key() }), (e: unknown) => e instanceof GovernanceError && e.status === 403);
        assert.deepEqual(o.calls, []);
      });

      test("who may approve: a person, not the requester, in the same org", async () => {
        const o = await h.org();
        await o.configure({ "cm.product.delete": { level: 1 } });
        const asked = await governed(o.rt, { action: "cm.product.delete", params: { id: "p1" }, actor: o.staff, idempotencyKey: key() });
        const id = asked.request.id;
        await refused(decideAndRun(o.rt, o.id, id, o.staff, "approve"), "self_approval", 403);
        await refused(decideAndRun(o.rt, o.id, id, o.agent, "approve"), "approver_not_person", 403);
        await refused(decideAndRun(o.rt, o.id, id, o.outsider, "approve"), "approver_wrong_org", 403);
        assert.deepEqual(o.calls, []);
        assert.equal((await o.rt.gov.get(o.id, id)).status, "pending");
        const done = await decideAndRun(o.rt, o.id, id, o.staff2, "approve", "ok");
        assert.equal(done.kind, "executed");
        assert.deepEqual(o.calls, ["cm.product.delete"]);
        const row = (await requests(t.db, o.id))[0];
        assert.deepEqual([row.status, row.approverId, row.approval], ["executed", o.staff2.id, "person"]);
        assert.deepEqual(await events(t.db, o.id), ["requested", "approved", "executed"]);
      });

      test("a rejected request never runs, and cannot be approved afterwards", async () => {
        const o = await h.org();
        await o.configure({ "cm.product.delete": { level: 1 } });
        const asked = await governed(o.rt, { action: "cm.product.delete", params: { id: "p1" }, actor: o.staff, idempotencyKey: key() });
        const rejected = await decideAndRun(o.rt, o.id, asked.request.id, o.staff2, "reject", "no");
        assert.equal(rejected.request.status, "rejected");
        await refused(decideAndRun(o.rt, o.id, asked.request.id, o.owner, "approve"), "already_decided", 409);
        assert.deepEqual(o.calls, []);
      });

      test("the person an agent acts for may approve its request, unless the action needs two people", async () => {
        const o = await h.org();
        await o.configure({ "cm.product.delete": { level: 1 }, "cm.collection.delete": { level: 1, twoPeople: true } });
        const one = await governed(o.rt, { action: "cm.product.delete", params: { id: "p1" }, actor: o.agent, idempotencyKey: key() });
        assert.equal((await decideAndRun(o.rt, o.id, one.request.id, o.staff, "approve")).kind, "executed", "the delegating person approves");

        const two = await governed(o.rt, { action: "cm.collection.delete", params: { id: "c1" }, actor: o.agent, idempotencyKey: key() });
        await refused(decideAndRun(o.rt, o.id, two.request.id, o.staff, "approve"), "delegator_cannot_approve", 403);
        assert.equal((await decideAndRun(o.rt, o.id, two.request.id, o.staff2, "approve")).kind, "executed", "a second person approves");
        assert.deepEqual(o.calls, ["cm.product.delete", "cm.collection.delete"]);
      });

      test("an owner acting directly on a level 1 action: self-approved in standalone mode; in base mode Base decides and asks for approval", async () => {
        const o = await h.org();
        await o.configure({ "cm.order.release_hold": { level: 1 } });
        const out = await governed(o.rt, { action: "cm.order.release_hold", params: { idOrNumber: "1001" }, actor: o.owner, idempotencyKey: key() });
        if (h.ownerBypass) {
          assert.equal(out.kind, "executed");
          const [row] = await requests(t.db, o.id);
          assert.deepEqual([row.approval, row.approverId], ["self_owner", o.owner.id]);
          assert.equal((await receipts(t.db, o.id))[0].note, "self-approved by owner");
        } else {
          assert.equal(out.kind, "pending");
          assert.deepEqual(o.calls, []);
        }
      });

      test("approving twice, or two people approving at once, runs the action once", async () => {
        const o = await h.org();
        await o.configure({ "cm.product.delete": { level: 1 } });
        const asked = await governed(o.rt, { action: "cm.product.delete", params: { id: "p1" }, actor: o.agent, idempotencyKey: key() });
        const settled = await Promise.allSettled([
          decideAndRun(o.rt, o.id, asked.request.id, o.staff, "approve"),
          decideAndRun(o.rt, o.id, asked.request.id, o.staff2, "approve"),
          decideAndRun(o.rt, o.id, asked.request.id, o.owner, "approve"),
        ]);
        assert.equal(settled.filter((s) => s.status === "fulfilled").length, 1);
        for (const s of settled) if (s.status === "rejected") assert.equal((s.reason as GovernanceError).code, "already_decided");
        await refused(decideAndRun(o.rt, o.id, asked.request.id, o.staff2, "approve"), "already_decided", 409);
        assert.deepEqual(o.calls, ["cm.product.delete"]);
      });

      test("two callers that try to run one approved request: one runs it", async () => {
        const o = await h.org();
        await o.configure({ "cm.inventory.set": { level: 2 } });
        const request = await o.rt.gov.submit({ action: "cm.inventory.set", params: { variantId: "v1", onHand: 3 }, actor: o.staff, idempotencyKey: key() });
        assert.equal(request.status, "approved");
        const runs = await Promise.all([runApproved(o.rt, o.id, request.id), runApproved(o.rt, o.id, request.id), runApproved(o.rt, o.id, request.id)].map((p) => p.catch((e) => e)));
        assert.equal(o.calls.length, 1, "the action ran once");
        // A caller that arrives after the run gets the stored result back (REV-16), so up to three answers say "executed", and they are the same answer.
        const executed = runs.filter((r) => r.kind === "executed");
        assert.ok(executed.length >= 1);
        for (const run of executed) assert.deepEqual(run.result, executed[0].result);
        for (const run of executed) assert.deepEqual(run.result, { status: 200, body: { ran: "cm.inventory.set", params: { variantId: "v1", onHand: 3 } } });
        assert.equal((await o.rt.gov.get(o.id, request.id)).status, "executed");
      });

      test("the same idempotency key is the same request: it runs once, and a replay gets the same answer", async () => {
        const o = await h.org();
        await o.configure({ "cm.product.update": { level: 2 } });
        const k = key();
        const a = await governed(o.rt, { action: "cm.product.update", params: { id: "p1", body: { title: "A", tags: ["x"] } }, actor: o.staff, idempotencyKey: k });
        const b = await governed(o.rt, { action: "cm.product.update", params: { body: { tags: ["x"], title: "A" }, id: "p1" }, actor: o.staff, idempotencyKey: k });
        assert.equal(a.kind, "executed");
        assert.equal(b.kind, "executed");
        assert.equal(b.request.id, a.request.id);
        assert.deepEqual(b.kind === "executed" && b.result, a.kind === "executed" && a.result);
        assert.equal(o.calls.length, 1);
        assert.equal((await requests(t.db, o.id)).length, 1);
      });

      test("the same key sent at the same moment twice runs once", async () => {
        const o = await h.org();
        await o.configure({ "cm.product.update": { level: 2 } });
        const k = key();
        const both = await Promise.all([1, 2].map(() => governed(o.rt, { action: "cm.product.update", params: { id: "p1" }, actor: o.staff, idempotencyKey: k })));
        assert.equal(o.calls.length, 1);
        assert.equal(both[0].request.id, both[1].request.id);
        assert.equal((await requests(t.db, o.id)).length, 1);
      });

      test("a key used again with other parameters is refused, and nothing runs", async () => {
        const o = await h.org();
        await o.configure({ "cm.product.update": { level: 2 } });
        const k = key();
        await governed(o.rt, { action: "cm.product.update", params: { id: "p1" }, actor: o.staff, idempotencyKey: k });
        await refused(governed(o.rt, { action: "cm.product.update", params: { id: "p2" }, actor: o.staff, idempotencyKey: k }), "idempotency_conflict", 409);
        assert.equal(o.calls.length, 1);
      });

      test("money: standalone runs a refund itself; in base mode Commerce hands it to Base and does not run it", async () => {
        const o = await h.org();
        await o.configure({ "cm.payment.refund": { level: 2 } });
        const params = { idOrNumber: "1001", amountMinor: 1200, reason: "damaged" };
        assert.equal((await o.rt.gov.preview("cm.payment.refund", params, o.agent)).movesMoney, true);
        const out = await governed(o.rt, { action: "cm.payment.refund", params, actor: o.agent, idempotencyKey: key() });
        const [row] = await requests(t.db, o.id);
        assert.equal(row.movesMoney, true);
        if (kind === "standalone") {
          assert.equal(out.kind, "executed");
          assert.deepEqual(o.calls, ["cm.payment.refund"]);
        } else {
          assert.equal(out.kind, "handed_to_base");
          assert.deepEqual(o.calls, []);
          assert.equal(row.executor, "base");
          // Base refuses to be told about a money action by an outside system: the adapter passes its answer on.
          await refused(o.rt.gov.report(o.id, out.request.id, { ok: true }), "money_not_external", 409);
          assert.equal((await o.rt.gov.get(o.id, out.request.id)).status, "executed", "Base ran it: the request stays as Base reported it, and Commerce records no outcome of its own");
        }
      });

      test("money: standalone runs a subscription billing attempt itself; in base mode Commerce hands it to Base and does not run it", async () => {
        const o = await h.org();
        await o.configure({ "cm.subscription.billing_attempt_create": { level: 2 } });
        const params = { contractId: randomUUID(), idempotencyKey: "bill-1", originTime: null, cycleIndex: null, cycleDate: null };
        assert.equal((await o.rt.gov.preview("cm.subscription.billing_attempt_create", params, o.staff)).movesMoney, true);
        const out = await governed(o.rt, { action: "cm.subscription.billing_attempt_create", params, actor: o.staff, idempotencyKey: key() });
        const [row] = await requests(t.db, o.id);
        assert.equal(row.movesMoney, true);
        if (kind === "standalone") {
          assert.equal(out.kind, "executed");
          assert.deepEqual(o.calls, ["cm.subscription.billing_attempt_create"]);
        } else {
          assert.equal(out.kind, "handed_to_base");
          assert.deepEqual(o.calls, []);
          assert.equal(row.executor, "base");
          await refused(o.rt.gov.report(o.id, out.request.id, { ok: true }), "money_not_external", 409);
        }
      });

      test("only the signed-in buyer can submit a subscription delivery selection", async () => {
        const o = await h.org();
        const action = "cm.subscription.select_delivery";
        for (const actor of [o.owner, o.staff, o.agent]) {
          await refused(governed(o.rt, { action, params: { contractId: randomUUID() }, actor, idempotencyKey: key() }), "person_only", 403);
        }
        assert.deepEqual(await requests(t.db, o.id), []);
        assert.deepEqual(o.calls, []);
      });

      // CORESUB5 item 2: a subscription action only a person may ask for is refused for an agent key before anything is asked of the decider, at any
      // level and in either mode, as cm.order.clear_line_tax_review is; a billing attempt is never handed to Base for an agent. Skip is not one of them.
      test("person only: an agent key is refused each subscription action a person alone may ask for, at any level, and nothing is submitted", async () => {
        const PERSON_ONLY_SUBSCRIPTION = ["cm.subscription.billing_cycle_batch", "cm.subscription.fail", "cm.subscription.billing_attempt_create", "cm.subscription.unskip", "cm.subscription.create", "cm.subscription.atomic_create",
          "cm.subscription.draft_open", "cm.subscription.draft_edit", "cm.subscription.draft_commit", "cm.subscription.set_next_billing_date"] as const;
        for (const level of [1, 2, 3] as const) {
          const o = await h.org();
          await o.configure(Object.fromEntries(PERSON_ONLY_SUBSCRIPTION.map((a) => [a, { level }])));
          for (const action of PERSON_ONLY_SUBSCRIPTION) {
            const params = { contractId: randomUUID(), draftId: randomUUID(), idempotencyKey: "k", skippedAt: "2027-01-06" };
            await refused(governed(o.rt, { action, params, actor: o.agent, idempotencyKey: key() }), "person_only", 403);
            if (kind === "standalone") {
              const d = await o.rt.gov.preview(action, params, o.agent);
              assert.deepEqual([action, d.decision, d.code], [action, "deny", "person_only"]);
            }
          }
          assert.deepEqual([level, await requests(t.db, o.id), o.calls], [level, [], []], "nothing submitted, queued or run");
          if (level !== 2) continue;
          // A person asks: the billing attempt runs here or goes to Base as money does; the rest run here.
          const out = await governed(o.rt, { action: "cm.subscription.billing_attempt_create", params: { contractId: randomUUID(), idempotencyKey: "p" }, actor: o.staff, idempotencyKey: key() });
          assert.equal(out.kind, kind === "standalone" ? "executed" : "handed_to_base");
          assert.equal((await governed(o.rt, { action: "cm.subscription.unskip", params: { contractId: randomUUID(), skippedAt: "2027-01-06" }, actor: o.staff, idempotencyKey: key() })).kind, "executed");
        }
        // Skip is as m1/v1 has it: an agent key at level 2 runs it.
        const o = await h.org();
        await o.configure({ "cm.subscription.skip": { level: 2 } });
        assert.equal((await governed(o.rt, { action: "cm.subscription.skip", params: { contractId: randomUUID(), by: "agent" }, actor: o.agent, idempotencyKey: key() })).kind, "executed");
      });

      test("money that needs approval: approved by a person, still not run by Commerce in base mode", async () => {
        const o = await h.org();
        await o.configure({ "cm.payment.refund": { level: 1 } });
        const asked = await governed(o.rt, { action: "cm.payment.refund", params: { idOrNumber: "1001", amountMinor: 9000, reason: "x" }, actor: o.staff, idempotencyKey: key() });
        assert.equal(asked.kind, "pending");
        const done = await decideAndRun(o.rt, o.id, asked.request.id, o.staff2, "approve");
        assert.equal(done.kind, kind === "standalone" ? "executed" : "handed_to_base");
        assert.equal(o.calls.length, kind === "standalone" ? 1 : 0);
      });

      test("fail closed: when the decider cannot answer, nothing is allowed, stored or run", async () => {
        const o = await h.org();
        await o.configure({ "cm.product.update": { level: 3 } });
        const wanted = kind === "standalone" ? ["policy_invalid"] : ["decider_unavailable"];
        for (const { name, rt } of await o.broken()) {
          const preview = await rt.gov.preview("cm.product.update", { id: "p1" }, o.owner);
          assert.equal(preview.decision, "deny", name);
          assert.ok(wanted.includes(preview.code ?? ""), `${name}: ${preview.code}`);
          await assert.rejects(governed(rt, { action: "cm.product.update", params: { id: "p1" }, actor: o.owner, idempotencyKey: key() }),
            (e: unknown) => e instanceof GovernanceError && wanted.includes(e.code) && (e.status === 503 || e.status === 403), name);
          await assert.rejects(rt.gov.submit({ action: "cm.product.update", params: { id: "p1" }, actor: o.owner, idempotencyKey: key() }), GovernanceError, name);
        }
        assert.deepEqual(o.calls, []);
        assert.equal((await requests(t.db, o.id)).length, 0);
      });

      if (kind === "standalone") test("a standalone request nobody decides in time expires and cannot be approved", async () => {
        const o = await h.org();
        await o.configure({ "cm.product.delete": { level: 1 } });
        const asked = await governed(o.rt, { action: "cm.product.delete", params: { id: "p1" }, actor: o.staff, idempotencyKey: key() });
        await t.db.update(govRequests).set({ expiresAt: sql`now() - interval '1 minute'` }).where(and(eq(govRequests.orgId, o.id), eq(govRequests.id, asked.request.id)));
        await refused(decideAndRun(o.rt, o.id, asked.request.id, o.staff2, "approve"), "expired", 409);
        assert.deepEqual(await o.rt.gov.list(o.id, "pending"), []);
        assert.equal((await o.rt.gov.get(o.id, asked.request.id)).status, "expired");
        assert.deepEqual(await events(t.db, o.id), ["requested", "expired"]);
        assert.deepEqual(o.calls, []);
      });

      test("an action that fails is reported as failed, and the error reaches the caller", async () => {
        const o = await h.org();
        await o.configure({ "cm.page.update": { level: 2 } });
        o.rt.executors["cm.page.update"] = async () => { throw new Error("version conflict"); };
        await assert.rejects(governed(o.rt, { action: "cm.page.update", params: { id: "g1" }, actor: o.staff, idempotencyKey: key() }), /version conflict/);
        const [row] = await requests(t.db, o.id);
        // The ledger keeps a code and a fixed sentence; the raw message reaches the caller (above) and the server log only.
        assert.deepEqual([row.status, row.outcome], ["failed", { ok: false, code: "internal_error", error: "The action failed. The cause is in the server log." }]);
        assert.deepEqual(await events(t.db, o.id), ["requested", "failed"]);
      });
    });
  }

  describe("what only one adapter can show", () => {
    test("Base refuses a service-account key, and the adapter passes that on as a denial", async () => {
      const fake = await new FakeBase().start();
      try {
        const orgId = randomUUID();
        await t.db.insert(orgs).values({ id: orgId, name: "svc" });
        fake.setRule(orgId, "cm.product.update", { level: 3 });
        const actor = person(orgId, "staff", "Sam");
        const gov = baseGovernance(t.db, { url: fake.url, key: fake.serviceKey });
        const d = await gov.preview("cm.product.update", {}, actor);
        assert.deepEqual([d.decision, d.code], ["deny", "policy_denied"]);
        await refused(gov.submit({ action: "cm.product.update", params: {}, actor, idempotencyKey: key() }), "policy_denied", 403);
        assert.equal((await requests(t.db, orgId)).length, 0);
        assert.deepEqual(await events(t.db, orgId), ["denied"]);
      } finally { await fake.stop(); }
    });

    test("Base refuses an agent that acts for no one", async () => {
      const fake = await new FakeBase().start();
      try {
        const orgId = randomUUID();
        await t.db.insert(orgs).values({ id: orgId, name: "orphan" });
        fake.setRule(orgId, "cm.product.update", { level: 3 });
        const orphan: Actor = { kind: "agent", id: randomUUID(), display: "orphan", role: "agent", orgId };
        await refused(baseGovernance(t.db, { url: fake.url, key: fake.agentKey }).submit({ action: "cm.product.update", params: {}, actor: orphan, idempotencyKey: key() }), "policy_denied", 403);
      } finally { await fake.stop(); }
    });

    test("a request approved in Base's own screen runs when someone asks Commerce to run it", async () => {
      const fake = await new FakeBase().start();
      try {
        const orgId = randomUUID();
        await t.db.insert(orgs).values({ id: orgId, name: "cockpit" });
        fake.setRule(orgId, "cm.product.delete", { level: 1 });
        const calls: string[] = [];
        const rt: GovRuntime = { db: t.db, gov: baseGovernance(t.db, { url: fake.url, key: fake.agentKey }), executors: { "cm.product.delete": async () => { calls.push("ran"); return { status: 200, body: {} }; } } };
        const staff = person(orgId, "staff", "Sam");
        const asked = await governed(rt, { action: "cm.product.delete", params: { id: "p1" }, actor: staff, idempotencyKey: key() });
        assert.equal(asked.kind, "pending");
        await refused(runApproved(rt, orgId, asked.request.id), "not_approved", 409);
        fake.approveInBase(asked.request.baseRequestId!, randomUUID());
        assert.equal((await runApproved(rt, orgId, asked.request.id)).kind, "executed");
        assert.deepEqual(calls, ["ran"]);
        assert.equal(fake.requests.get(asked.request.baseRequestId!)!.status, "executed", "Base was told how it ended");
      } finally { await fake.stop(); }
    });

    test("standalone: a policy row replaces the default for one action, and measured sizes pick the level", async () => {
      const orgId = randomUUID();
      await t.db.insert(orgs).values({ id: orgId, name: "rules" });
      const gov = standaloneGovernance(t.db);
      const agent = agentFor(person(orgId, "staff", "Sam"));
      const price = (fromMinor: number, toMinor: number) => gov.preview("cm.price.set", { fromMinor, toMinor }, agent);
      assert.equal((await price(1000, 1100)).decision, "allow", "10 percent is not over 10 percent");
      assert.equal((await price(1000, 1101)).decision, "needs_approval");
      assert.equal((await price(1000, 899)).decision, "needs_approval", "a cut counts as much as a rise");
      assert.equal((await price(0, 1)).decision, "needs_approval", "a price that rises from zero is over any limit");
      const refund = (amountMinor: number) => gov.preview("cm.payment.refund", { amountMinor }, agent);
      assert.equal((await refund(4999)).decision, "allow", "under 50.00 acts and notifies");
      assert.equal((await refund(5000)).decision, "needs_approval");
      await t.db.insert(govPolicy).values({ orgId, rules: { "cm.price.set": { level: 2, over: { above: 50, level: 1 } } } });
      assert.equal((await price(1000, 1400)).decision, "allow", "this org allows up to 50 percent");
      assert.equal((await price(1000, 1600)).decision, "needs_approval");
      await t.db.update(govPolicy).set({ rules: { "cm.price.set": { level: 2, over: { above: -1, level: 1 } } } }).where(eq(govPolicy.orgId, orgId));
      assert.equal((await price(1000, 1100)).code, "policy_invalid");
    });

    test("standalone: refund thresholds read cm__shops.currency when params.currency is omitted and prefer params.currency when present", async () => {
      const gov = standaloneGovernance(t.db);
      const makeOrg = async (currency: string, country: string) => {
        const orgId = randomUUID();
        await t.db.insert(orgs).values({ id: orgId, name: `${currency} org` });
        await t.db.insert(shops).values({ orgId, name: `${currency} shop`, currency, country, storefrontTokenSha256: `tok-${orgId}` });
        return agentFor(person(orgId, "staff", `${currency} Staff`));
      };
      const jpyAgent = await makeOrg("JPY", "JP");
      const gbpAgent = await makeOrg("GBP", "GB");

      assert.equal((await gov.preview("cm.payment.refund", { amountMinor: 49 }, jpyAgent)).decision, "allow", "JPY shop allows 49 without params.currency");
      assert.equal((await gov.preview("cm.payment.refund", { amountMinor: 50 }, jpyAgent)).decision, "needs_approval", "JPY shop holds 50 without params.currency");

      assert.equal((await gov.preview("cm.payment.refund", { amountMinor: 4999 }, gbpAgent)).decision, "allow", "GBP shop allows 4999 without params.currency");
      assert.equal((await gov.preview("cm.payment.refund", { amountMinor: 5000 }, gbpAgent)).decision, "needs_approval", "GBP shop holds 5000 without params.currency");

      // params.currency overrides the shop's currency.
      assert.equal((await gov.preview("cm.payment.refund", { amountMinor: 4999, currency: "GBP" }, jpyAgent)).decision, "allow");
      assert.equal((await gov.preview("cm.payment.refund", { amountMinor: 5000, currency: "GBP" }, jpyAgent)).decision, "needs_approval");
      assert.equal((await gov.preview("cm.payment.refund", { amountMinor: 49, currency: "JPY" }, gbpAgent)).decision, "allow");
      assert.equal((await gov.preview("cm.payment.refund", { amountMinor: 50, currency: "JPY" }, gbpAgent)).decision, "needs_approval");
    });
  });

  test("receipts are append-only: no update, no delete, no truncate", async () => {
    const orgId = randomUUID();
    await t.db.insert(orgs).values({ id: orgId, name: "log" });
    const gov = standaloneGovernance(t.db);
    await assert.rejects(gov.submit({ action: "cm.nope", params: {}, actor: person(orgId, "owner", "O"), idempotencyKey: key() }), GovernanceError);
    assert.equal((await receipts(t.db, orgId)).length, 1);
    await assert.rejects(t.pool.query("update base.cm__gov_receipts set note = 'changed'"), /immutable_column/);
    await assert.rejects(t.pool.query("update base.cm__gov_receipts set created_at = now()"), /immutable_column/);
    await assert.rejects(t.pool.query("delete from base.cm__gov_receipts"), /append_only/);
    await assert.rejects(t.pool.query("truncate base.cm__gov_receipts"), /append_only/);
    assert.equal((await receipts(t.db, orgId)).length, 1);
  });

  // The guard compared `current_setting(..., true) = 'on'`, which is NULL when the setting was never set, and `NOT (NULL AND x)` is NULL: the check passed. A session that never
  // ran the erasure could set the markers, and with the erasure on, `note` could be set to NULL. Only the exact markers, with the erasure on, may change a receipt.
  test("receipts: outside an erasure nothing changes, and during one only the exact markers are allowed", async () => {
    const orgId = randomUUID();
    await t.db.insert(orgs).values({ id: orgId, name: "log2" });
    const id = randomUUID();
    await t.pool.query(`insert into base.cm__gov_receipts (org_id, id, mode, action, event, requester_id, requester_display, params_sha256, detail, note)
      values ($1, $2, 'standalone', 'cm.x', 'requested', 'r', 'R', 'sha', '{"secret": "x"}', 'approver words')`, [orgId, id]);
    const fresh = new pg.Client({ connectionString: t.url });
    await fresh.connect();
    try {
      // A session that never set the setting (it reads NULL) and one that has set it to '' (what a finished erasure leaves behind).
      assert.equal((await fresh.query("select current_setting('cm.privacy_erasure', true) as v")).rows[0].v, null);
      for (const change of [`detail = '{"redacted": true}'`, `note = '[redacted]'`, `note = null`, `detail = null`, `detail = '{"a": 1}'`]) {
        await assert.rejects(fresh.query(`update base.cm__gov_receipts set ${change} where id = $1`, [id]), /immutable_column/, `never set: ${change}`);
      }
      await fresh.query("begin");
      await fresh.query("select set_config('cm.privacy_erasure', 'on', true)");
      for (const change of [`note = null`, `detail = null`, `note = 'other'`, `detail = '{"redacted": false}'`, `detail = '{"redacted": true, "x": 1}'`]) {
        await fresh.query("savepoint s");
        await assert.rejects(fresh.query(`update base.cm__gov_receipts set ${change} where id = $1`, [id]), /immutable_column/, `erasure on: ${change}`);
        await fresh.query("rollback to savepoint s");
      }
      await fresh.query("commit");
      for (const change of [`detail = '{"redacted": true}'`, `note = '[redacted]'`]) {
        await assert.rejects(fresh.query(`update base.cm__gov_receipts set ${change} where id = $1`, [id]), /immutable_column/, `after an erasure: ${change}`);
      }
      await fresh.query("begin");
      await fresh.query("select set_config('cm.privacy_erasure', 'on', true)");
      await fresh.query(`update base.cm__gov_receipts set detail = '{"redacted": true}', note = '[redacted]' where id = $1`, [id]);
      await fresh.query("commit");
      const [row] = (await t.pool.query("select detail, note from base.cm__gov_receipts where id = $1", [id])).rows;
      assert.deepEqual(row, { detail: { redacted: true }, note: "[redacted]" });
    } finally { await fresh.end(); }
  });
});
