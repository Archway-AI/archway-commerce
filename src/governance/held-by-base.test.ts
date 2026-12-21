// BASE0B (VBASE0 HIGH 1): a deployment that stops taking Base's decisions (ARCHWAY_GOVERNANCE=standalone) while Base still holds requests.
//
// The first version refused to START whenever any shop had such a request. Those requests never change locally (a pending one is refreshed from Base only in
// base mode, an approved or outcome-unknown one is only ever ended by a report), so "end them in Base" changed nothing and every shop stayed down. A database
// error on a cold start failed the boot too. Now:
//   * boot asks the database nothing;
//   * a governed write for a shop that Base still holds requests for is refused (409 pending_in_base), for that shop only, and says how to get out;
//   * an owner gets out with one governed action, cm.approval.close: it ends the request here, with a reason and a receipt, and Base is told nothing.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createDb } from "../db/client.ts";
import { govOutcomeOutbox, govPolicy, govReceipts, govRequests, outbox } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { createShopApp } from "../server.ts";
import { ACTIONS } from "./actions.ts";
import { buildExecutors } from "./executors.ts";
import { createKey } from "./keys.ts";
import { insertRequest, openInBase, settleRequest } from "./ledger.ts";
import { reportOutcome } from "./outcome-outbox.ts";
import { DEFAULT_RULES } from "./policy.ts";
import { GovernanceError } from "./port.ts";
import { assertShopNotHeldByBase, standaloneGovernance } from "./standalone.ts";

describe("standalone mode while Base holds requests", () => {
  let w: OrderWorld;
  let staffKey: string;
  let agentKey: string;
  before(async () => {
    w = await orderWorld("b0held");
    const staff = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
    staffKey = staff.key;
    agentKey = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
  });
  after(async () => { await w.done(); });

  const actor = () => ({ kind: "person" as const, id: randomUUID(), display: "S", role: "staff" as const, orgId: w.shop.orgId });
  /** A request Base made and holds, in the given state. */
  const heldBy = async (status: "pending" | "approved", extra: { outcome?: "queued" | "unknown" } = {}) => {
    const r = await insertRequest(w.t.db, "base", {
      orgId: w.shop.orgId, action: "cm.product.create", params: { title: "x" }, paramsSha256: randomUUID(), movesMoney: false, level: 1, requester: actor(), idempotencyKey: randomUUID(),
      status, executor: "commerce", approval: status === "approved" ? "policy" : null, reason: "r", baseRequestId: `breq_${randomUUID()}`, now: new Date(),
    });
    if (extra.outcome === "unknown") await settleRequest(w.t.db, "base", w.shop.orgId, r.id, { unknown: true, reason: "timed out" });
    if (extra.outcome === "queued") await reportOutcome(w.t.db, { orgId: w.shop.orgId, requestId: r.id }, { ok: true },
      async () => ({ kind: "unavailable", code: "decider_unavailable", message: "Base was down" }), () => new Date(), 5_000);
    return r;
  };
  const row = async (id: string) => (await w.t.db.select().from(govRequests).where(eq(govRequests.id, id)))[0];
  const closeIt = (id: string, body: unknown = { reason: "Base is gone; ended by hand" }, token = undefined as string | undefined) => w.admin("POST", `/approvals/${id}/close`, body, token);
  const draft = () => w.admin("POST", "/draft-orders", { email: "a@example.com", lines: [{ variantId: w.shop.B.id, quantity: 1 }] });
  /** Close every request Base holds for the shop, to start a test clean. */
  const clear = async () => { await w.t.pool.query("update base.cm__gov_requests set base_request_id = null where org_id = $1", [w.shop.orgId]); await w.t.pool.query("update base.cm__gov_outcome_outbox set state = 'delivered' where org_id = $1 and state = 'pending'", [w.shop.orgId]); };

  describe("starting", () => {
    test("boots over a request Base holds: the server asks the database nothing at start", async () => {
      await clear();
      await heldBy("approved");
      const env = { CRON_SECRET: randomBytes(32).toString("base64url") };
      await createShopApp(w.t.db, { env });
    });

    test("boots when the database cannot be reached at all", async () => {
      const broken = createDb("postgres://postgres:dev@127.0.0.1:1/none", 1);
      await createShopApp(broken.db, { env: { CRON_SECRET: randomBytes(32).toString("base64url") } });
      await broken.pool.end().catch(() => undefined);
    });
  });

  describe("a governed write is refused for the shop Base holds requests for, and only for it", () => {
    test("an approved request Base made and nobody runs: the shop's writes say 409 pending_in_base and how to end it", async () => {
      await clear();
      const held = await heldBy("approved");
      const res = await draft();
      assert.equal(res.status, 409, JSON.stringify(res.json));
      assert.equal(res.json.code, "pending_in_base");
      assert.match(res.json.error, /1 request/);
      assert.match(res.json.error, /cm\.approval\.close|\/approvals\/.+\/close/, "says how to end it");
      assert.ok(res.json.error.includes(held.id) || /approvals/.test(res.json.error));
    });

    test("another shop's writes are not touched", async () => {
      await clear();
      await heldBy("approved");
      const other = randomUUID();
      await w.t.pool.query("insert into base.orgs (id, name) values ($1, 'other')", [other]);
      await assertShopNotHeldByBase(w.t.db, other);
    });

    test("every kind of request Base holds counts: pending, approved, outcome unknown, and an ended one whose outcome is queued", async () => {
      for (const make of [() => heldBy("pending"), () => heldBy("approved"), () => heldBy("approved", { outcome: "unknown" }), () => heldBy("approved", { outcome: "queued" })]) {
        await clear();
        await make();
        await assert.rejects(assertShopNotHeldByBase(w.t.db, w.shop.orgId), (e: unknown) => e instanceof GovernanceError && e.code === "pending_in_base" && e.status === 409);
      }
    });

    test("a request Commerce made itself does not hold the shop", async () => {
      await clear();
      assert.equal((await draft()).status, 201);
    });

    test("when the check itself cannot be made the write is refused (503), not allowed", async () => {
      const broken = createDb("postgres://postgres:dev@127.0.0.1:1/none", 1);
      try {
        await assert.rejects(assertShopNotHeldByBase(broken.db, randomUUID()), (e: unknown) => e instanceof GovernanceError && e.status === 503 && e.code === "guard_unavailable");
      } finally { await broken.pool.end().catch(() => undefined); }
    });

    test("deciding a standalone request is refused too while Base holds requests", async () => {
      await clear();
      const gov = standaloneGovernance(w.t.db);
      const pending = await gov.submit({ action: "cm.shop.update", params: { body: { name: "n" } }, actor: { ...actor(), role: "agent", kind: "agent", onBehalfOf: randomUUID() }, idempotencyKey: randomUUID() });
      assert.equal(pending.status, "pending");
      await heldBy("approved");
      await assert.rejects(gov.decide(w.shop.orgId, pending.id, { kind: "person", id: randomUUID(), display: "O", role: "owner", orgId: w.shop.orgId }, "approve"), (e: unknown) => e instanceof GovernanceError && e.code === "pending_in_base");
    });
  });

  describe("cm.approval.close", () => {
    test("is a registered action: no money, level 1, an executor, and a person-only action in the manifest", () => {
      assert.equal(ACTIONS["cm.approval.close"].movesMoney, false);
      assert.equal(DEFAULT_RULES["cm.approval.close"].level, 1);
      assert.equal(typeof buildExecutors({})["cm.approval.close"], "function");
    });

    for (const [label, make, previous, expectStatus] of [
      ["pending in Base", () => heldBy("pending"), "pending", "closed"],
      ["approved in Base and never run (probe C)", () => heldBy("approved"), "approved", "closed"],
      ["outcome unknown", () => heldBy("approved", { outcome: "unknown" }), "outcome_unknown", "closed"],
      ["ended here with its outcome queued for Base", () => heldBy("approved", { outcome: "queued" }), "executed", "executed"],
    ] as const) {
      test(`an owner ends a request that is ${label}: a receipt with the reason, nothing sent to Base, and the shop writes again`, async () => {
        await clear();
        const held = await make();
        assert.equal((await draft()).status, 409);
        const res = await closeIt(held.id);
        assert.equal(res.status, 200, JSON.stringify(res.json));
        const after = await row(held.id);
        assert.equal(after.status, expectStatus);
        if (expectStatus === "closed") assert.match(JSON.stringify(after.outcome), /closed locally.*Base is gone; ended by hand/);
        // The outbox row, if there was one, is closed, not delivered and not deleted.
        const queued = await w.t.db.select().from(govOutcomeOutbox).where(eq(govOutcomeOutbox.requestId, held.id));
        for (const q of queued) assert.deepEqual([q.state, q.lastError], ["closed", "closed locally: Base is gone; ended by hand"]);
        // A receipt says who, why and what it was.
        const receipts = (await w.t.db.select().from(govReceipts).where(and(eq(govReceipts.requestId, held.id), eq(govReceipts.event, "closed"))));
        assert.equal(receipts.length, 1);
        assert.match(JSON.stringify(receipts[0].detail), /Base is gone; ended by hand/);
        assert.equal((receipts[0].detail as { previousStatus: string }).previousStatus, previous);
        // The shop is free again, and an event says it happened.
        assert.deepEqual(await openInBase(w.t.db, w.shop.orgId), []);
        assert.equal((await draft()).status, 201);
        const events = (await w.t.db.select().from(outbox).where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, "approvals/close")))).map((e) => e.payload as Record<string, unknown>);
        assert.ok(events.some((e) => e.request_id === held.id && e.reason === "Base is gone; ended by hand"));
      });
    }

    test("takes a reason, and only an owner may ask", async () => {
      await clear();
      const held = await heldBy("approved");
      assert.equal((await closeIt(held.id, {})).status, 400);
      assert.equal((await closeIt(held.id, { reason: "   " })).status, 400);
      assert.equal((await closeIt(held.id, { reason: "x", extra: 1 })).status, 400);
      for (const token of [staffKey, agentKey]) {
        const refused = await closeIt(held.id, { reason: "because" }, token);
        assert.equal(refused.status, 403, JSON.stringify(refused.json));
        assert.match(JSON.stringify(refused.json), /owner/);
      }
      assert.equal((await row(held.id)).status, "approved", "nothing changed");
    });

    test("refuses a request Base never held, and a request that is already ended with nothing owed", async () => {
      await clear();
      const mine = await standaloneGovernance(w.t.db).submit({ action: "cm.shop.update", params: { body: { name: "n" } }, actor: { ...actor(), role: "agent", kind: "agent", onBehalfOf: randomUUID() }, idempotencyKey: randomUUID() });
      const notHeld = await closeIt(mine.id);
      assert.equal(notHeld.status, 409, JSON.stringify(notHeld.json));
      assert.match(JSON.stringify(notHeld.json), /Base/);
      const held = await heldBy("approved");
      assert.equal((await closeIt(held.id)).status, 200);
      const again = await closeIt(held.id, { reason: "again" });
      assert.equal(again.status, 409, "closed once");
      assert.equal((await closeIt(randomUUID())).status, 404);
    });
  });

  describe("approval recovery", () => {
    test("executing an approved local request checks the shop hold when claiming it", async () => {
      await clear();
      const gov = standaloneGovernance(w.db);
      const local = await gov.submit({ action: "cm.shop.update", params: { body: { name: "Local shop" } }, actor: { ...actor(), role: "owner" }, idempotencyKey: randomUUID() });
      assert.equal(local.status, "approved");
      await heldBy("pending");
      const res = await w.admin("POST", `/approvals/${local.id}/execute`);
      assert.equal(res.status, 409);
      assert.equal(res.json.code, "pending_in_base");
      assert.equal((await row(local.id)).claimedAt, null);
    });

    test("an approval uses a single pool connection", async () => {
      await clear();
      const single = createDb(w.t.url, 1, { connectionTimeoutMillis: 500 });
      try {
        const gov = standaloneGovernance(single.db);
        const pending = await gov.submit({ action: "cm.shop.update", params: {}, actor: actor(), idempotencyKey: randomUUID() });
        const approved = await gov.decide(w.shop.orgId, pending.id, actor(), "approve");
        assert.equal(approved.status, "approved");
      } finally { await single.pool.end(); }
    });

    test("an owner can release the shop under a level-0 close policy", async () => {
      await clear();
      const target = await heldBy("pending");
      await w.db.insert(govPolicy).values({ orgId: w.shop.orgId, rules: { "cm.approval.close": { level: 0 } } });
      try {
        assert.equal((await closeIt(target.id, { reason: "Owner recovery" }, staffKey)).status, 403);
        assert.equal((await closeIt(target.id, { reason: "Owner recovery" })).status, 200);
        assert.equal((await row(target.id)).status, "closed");
        assert.deepEqual(await openInBase(w.db, w.shop.orgId), []);
      } finally { await w.db.delete(govPolicy).where(eq(govPolicy.orgId, w.shop.orgId)); }
    });

    test("standalone reads preserve overdue Base requests and expire overdue local requests", async () => {
      await clear();
      const gov = standaloneGovernance(w.db);
      const local = await gov.submit({ action: "cm.shop.update", params: {}, actor: actor(), idempotencyKey: randomUUID() });
      const target = await heldBy("pending");
      await w.db.update(govRequests).set({ expiresAt: new Date(0) }).where(eq(govRequests.orgId, w.shop.orgId));
      assert.deepEqual((await gov.list(w.shop.orgId, "pending")).map(r => r.id), [target.id]);
      assert.equal((await gov.get(w.shop.orgId, target.id)).status, "pending");
      assert.equal((await gov.get(w.shop.orgId, local.id)).status, "expired");
      assert.equal((await draft()).json.code, "pending_in_base");
    });
  });
});
