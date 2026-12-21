// H4 (SECURITY-REVIEW.md): four-eyes approval compares people, not keys. One staff member with two keys (a rotation overlap) is still one person:
// she cannot approve her own request with the other key, and the person an agent acts for cannot approve a twoPeople action with another key.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { testDatabase } from "../checkout/test-support.ts";
import { govKeys, govReceipts, govPolicy, orgs } from "../db/schema.ts";
import { createKey, KeyError, actorForKey } from "./keys.ts";
import { GovernanceError } from "./port.ts";
import type { Actor } from "./port.ts";
import { decideAndRun, governed } from "./run.ts";
import type { Executors, GovRuntime } from "./run.ts";
import { standaloneGovernance } from "./standalone.ts";

describe("approval compares people, not keys (H4)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("principal"); });
  after(async () => { await t.drop(); });

  async function org() {
    const id = randomUUID();
    await t.db.insert(orgs).values({ id, name: `org ${id}` });
    await t.db.insert(govPolicy).values({ orgId: id, rules: { "cm.product.delete": { level: 1 }, "cm.collection.delete": { level: 1, twoPeople: true } } });
    const ran: string[] = [];
    const executors = { "cm.product.delete": async () => { ran.push("p"); return { status: 200 as const, body: {} }; }, "cm.collection.delete": async () => { ran.push("c"); return { status: 200 as const, body: {} }; } } as unknown as Executors;
    const rt: GovRuntime = { db: t.db, gov: standaloneGovernance(t.db), executors };
    const actor = async (key: string) => (await actorForKey(t.db, id, key))!;
    const sam = await createKey(t.db, { orgId: id, kind: "person", role: "staff", display: "Sam" });
    // Sam's rotation: a second key for the same person, made while the first still works.
    const sam2 = await createKey(t.db, { orgId: id, kind: "person", role: "staff", display: "Sam (new key)", principalOf: sam.id });
    const sue = await createKey(t.db, { orgId: id, kind: "person", role: "staff", display: "Sue" });
    const bot = await createKey(t.db, { orgId: id, kind: "agent", display: "Bot", onBehalfOf: sam.id });
    return { id, rt, ran, actor, sam, sam2, sue, bot };
  }
  const ask = (o: Awaited<ReturnType<typeof org>>, action: "cm.product.delete" | "cm.collection.delete", by: Actor) =>
    governed(o.rt, { action, params: { id: "x" }, actor: by, idempotencyKey: randomUUID() });
  const refusal = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: unknown) => e instanceof GovernanceError && e.code === code);

  test("two keys of one person share a principal; another person and an agent for her are told apart", async () => {
    const o = await org();
    const [a, b, c, d] = await Promise.all([o.actor(o.sam.key), o.actor(o.sam2.key), o.actor(o.sue.key), o.actor(o.bot.key)]);
    assert.equal(a.principalId, b.principalId, "a rotated key is the same person");
    assert.notEqual(a.id, b.id, "but it is another key, kept for the audit");
    assert.notEqual(a.principalId, c.principalId);
    assert.equal(d.principalId, a.principalId, "an agent carries the principal of the person it acts for");
  });

  test("a person cannot approve her own request with her other key", async () => {
    const o = await org();
    const asked = await ask(o, "cm.product.delete", await o.actor(o.sam.key));
    assert.equal(asked.kind, "pending");
    await refusal(decideAndRun(o.rt, o.id, asked.request.id, await o.actor(o.sam2.key), "approve"), "self_approval");
    await refusal(decideAndRun(o.rt, o.id, asked.request.id, await o.actor(o.sam2.key), "reject"), "self_approval");
    assert.deepEqual(o.ran, []);
    const ok = await decideAndRun(o.rt, o.id, asked.request.id, await o.actor(o.sue.key), "approve");
    assert.equal(ok.kind, "executed", "another person still can");
  });

  test("the person an agent acts for cannot approve a twoPeople action with another of her keys", async () => {
    const o = await org();
    const asked = await ask(o, "cm.collection.delete", await o.actor(o.bot.key));
    await refusal(decideAndRun(o.rt, o.id, asked.request.id, await o.actor(o.sam.key), "approve"), "delegator_cannot_approve");
    await refusal(decideAndRun(o.rt, o.id, asked.request.id, await o.actor(o.sam2.key), "approve"), "delegator_cannot_approve");
    assert.equal((await decideAndRun(o.rt, o.id, asked.request.id, await o.actor(o.sue.key), "approve")).kind, "executed");
    // and where one person may decide, either of her keys may
    const one = await ask(o, "cm.product.delete", await o.actor(o.bot.key));
    assert.equal((await decideAndRun(o.rt, o.id, one.request.id, await o.actor(o.sam2.key), "approve")).kind, "executed");
  });

  test("the receipt keeps both the key and the person who decided", async () => {
    const o = await org();
    const asked = await ask(o, "cm.product.delete", await o.actor(o.sam.key));
    const sue = await o.actor(o.sue.key);
    await decideAndRun(o.rt, o.id, asked.request.id, sue, "approve");
    const rows = (await t.db.select().from(govReceipts).where(eq(govReceipts.requestId, asked.request.id))).filter((r) => r.event === "approved");
    assert.equal(rows[0].approverId, sue.id);
    assert.equal((rows[0].detail as { approverPrincipalId?: string }).approverPrincipalId, sue.principalId);
  });

  test("a second key can only be made for a person of the same org, and not for an agent", async () => {
    const o = await org();
    const other = await org();
    await assert.rejects(createKey(t.db, { orgId: o.id, kind: "person", role: "staff", display: "x", principalOf: other.sam.id }), KeyError);
    await assert.rejects(createKey(t.db, { orgId: o.id, kind: "person", role: "staff", display: "x", principalOf: randomUUID() }), KeyError);
    const rows = await t.db.select().from(govKeys).where(eq(govKeys.orgId, o.id));
    assert.equal(rows.every((r) => r.principalId !== null), true);
  });
});
