// The storefront filter list is replaced whole, so a save made from an old copy erases what another person saved since. There is no version column to
// compare, so GET /filters/settings answers with a `digest` of the list (a hash of exactly what it shows) and PUT /filters/settings and POST
// /filters/defaults take the `expectedDigest` the caller read. The executor of cm.filter.configure compares it inside its transaction, under a lock
// that every writer of the list takes. A stale one is a 409, at submit or, for a request that was held, at approval, where the request ends failed
// with a readable reason and the newer list is kept.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop, ADMIN_TOKEN } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { createKey } from "../governance/keys.ts";

type List = { filters: { key: string; label: string; position: number; enabled: boolean }[]; digest: string };

describe("the filter list takes the digest the caller read", () => {
  let s: MockShop;
  let staff: string;
  before(async () => {
    s = await mockShop("fltv");
    staff = (await createKey(s.db, { orgId: s.orgId, kind: "person", role: "staff", display: "Sam Staff" })).key;
  });
  after(async () => { await s.dropAll(); });

  const list = async () => (await s.admin("GET", "/filters/settings")).json as List;
  const keys = async () => (await list()).filters.map((f) => f.key);
  const put = (filters: unknown[], expectedDigest?: string, token: string = ADMIN_TOKEN) =>
    s.admin("PUT", "/filters/settings", { filters, ...(expectedDigest === undefined ? {} : { expectedDigest }) }, token);
  const keyed = (method: string, path: string, body: unknown, key: string) => s.app.request(`/admin/v1/orgs/${s.orgId}${path}`, {
    method, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify(body),
  });

  test("GET answers with a digest that changes with the list and with nothing else", async () => {
    await s.ok("PUT", "/filters/settings", { filters: [] });
    const empty = await list();
    assert.match(empty.digest, /^[0-9a-f]{64}$/, "an empty list has a digest too");
    assert.equal((await list()).digest, empty.digest, "a read changes nothing");
    await s.ok("PUT", "/filters/settings", { filters: [{ key: "vendor" }] });
    const one = await list();
    assert.notEqual(one.digest, empty.digest);
    await s.ok("PUT", "/filters/settings", { filters: [{ key: "vendor", label: "Maker" }] });
    assert.notEqual((await list()).digest, one.digest, "a label is part of it");
    await s.ok("PUT", "/filters/settings", { filters: [{ key: "vendor", label: "Maker", enabled: false }] });
    const off = await list();
    await s.ok("PUT", "/filters/settings", { filters: [{ key: "vendor", label: "Maker", enabled: false }] });
    assert.equal((await list()).digest, off.digest, "the same list is the same digest");
  });

  test("a write that carries the current digest works and answers with the new one", async () => {
    const read = await list();
    const saved = await put([{ key: "availability" }, { key: "price" }], read.digest);
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    const now = await list();
    assert.equal(saved.json.digest, now.digest);
    assert.notEqual(now.digest, read.digest);
    assert.deepEqual(now.filters.map((f) => f.key), ["availability", "price"]);
  });

  test("a stale digest is a 409 that says so, and writes nothing", async () => {
    const read = await list();
    await s.ok("PUT", "/filters/settings", { filters: [{ key: "tag" }], expectedDigest: read.digest });
    const stale = await put([{ key: "vendor" }], read.digest);
    assert.equal(stale.status, 409, JSON.stringify(stale.json));
    assert.match(String(stale.json.error ?? stale.json.userErrors?.[0]?.message), /^Version conflict/);
    assert.deepEqual(await keys(), ["tag"]);
    const defaults = await s.admin("POST", "/filters/defaults", { expectedDigest: read.digest });
    assert.equal(defaults.status, 409, "Add default filters is refused over a list that changed too");
    assert.deepEqual(await keys(), ["tag"]);
  });

  test("Add default filters with the current digest adds, and answers with the new digest", async () => {
    await s.ok("PUT", "/filters/settings", { filters: [{ key: "tag" }] });
    const read = await list();
    const added = await s.admin("POST", "/filters/defaults", { expectedDigest: read.digest });
    assert.equal(added.status, 200, JSON.stringify(added.json));
    assert.ok(added.json.added.includes("vendor"));
    assert.equal(added.json.digest, (await list()).digest);
  });

  test("a digest that is not a digest is a 400, before anything is asked", async () => {
    for (const expectedDigest of [1, "", "short", "G".repeat(64), null]) {
      const res = await s.admin("PUT", "/filters/settings", { filters: [{ key: "vendor" }], expectedDigest });
      assert.equal(res.status, 400, `${JSON.stringify(expectedDigest)}: ${JSON.stringify(res.json)}`);
    }
  });

  test("a caller that sends no digest keeps the old behaviour: the list is replaced", async () => {
    const blind = await put([{ key: "category" }]);
    assert.equal(blind.status, 200, JSON.stringify(blind.json));
    assert.deepEqual(await keys(), ["category"]);
  });

  test("two writes that read the same list: one is applied and the other is a 409, whichever is first", async () => {
    await s.ok("PUT", "/filters/settings", { filters: [{ key: "vendor" }] });
    const read = await list();
    const settled = await Promise.all([put([{ key: "price" }], read.digest), put([{ key: "tag" }], read.digest), s.admin("POST", "/filters/defaults", { expectedDigest: read.digest })]);
    assert.deepEqual(settled.map((r) => r.status).sort(), [200, 409, 409], JSON.stringify(settled.map((r) => r.json)));
  });

  describe("a held request", () => {
    before(async () => {
      // cm.filter.configure is level 2: a person on staff runs it. An org policy of level 1 holds it for an owner.
      await s.t_pool_rows("insert into base.cm__gov_policy (org_id, rules) values ($1, $2) on conflict (org_id) do update set rules = excluded.rules", [s.orgId, JSON.stringify({ "cm.filter.configure": { level: 1 } })]);
    });
    after(async () => { await s.t_pool_rows("delete from base.cm__gov_policy where org_id = $1", [s.orgId]); });

    test("approved after another change fails with a readable reason and does not overwrite it", async () => {
      await s.ok("PUT", "/filters/settings", { filters: [{ key: "vendor" }] });
      const read = await list();
      const asked = await put([{ key: "price" }, { key: "tag" }], read.digest, staff);
      assert.equal(asked.status, 202, JSON.stringify(asked.json));
      const requestId = asked.json.requestId as string;
      // The owner saves a different list first (an owner's write is self-approved).
      const other = await put([{ key: "vendor" }, { key: "availability" }], read.digest);
      assert.equal(other.status, 200, JSON.stringify(other.json));
      // The approval is decided and run in one call: it answers 200 with the request as it now stands, which is failed, and why.
    const approved = await s.admin("POST", `/approvals/${requestId}/approve`, { note: "ok" }, ADMIN_TOKEN);
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    assert.equal(approved.json.approval.status, "failed");
    // Failed requests store a code and a fixed sentence to keep raw messages private (src/governance/failure.ts).
    assert.deepEqual([approved.json.approval.outcome.code, approved.json.approval.outcome.error], ["refused_409", "The action conflicts with the current state of the shop."]);
    assert.equal(approved.json.result, undefined, "nothing ran");
    const ledger = await s.admin("GET", `/approvals/${requestId}`, undefined, ADMIN_TOKEN);
      assert.equal(ledger.json.approval.status, "failed");
      assert.equal(ledger.json.approval.outcome.error, "The action conflicts with the current state of the shop.");
      assert.deepEqual(await keys(), ["vendor", "availability"], "the newer list is kept");
    });

    test("approved with nothing changed in between is applied", async () => {
      const read = await list();
      const asked = await put([{ key: "tag" }], read.digest, staff);
      assert.equal(asked.status, 202, JSON.stringify(asked.json));
      const approved = await s.admin("POST", `/approvals/${asked.json.requestId}/approve`, { note: "ok" }, ADMIN_TOKEN);
      assert.equal(approved.status, 200, JSON.stringify(approved.json));
      assert.deepEqual(await keys(), ["tag"]);
    });
  });

  test("the same Idempotency-Key replays the first answer: the list is written once and there is one request", async () => {
    await s.ok("PUT", "/filters/settings", { filters: [{ key: "vendor" }] });
    const read = await list();
    const key = `fltv-${Date.now()}`;
    const body = { filters: [{ key: "availability", label: "Replay probe" }], expectedDigest: read.digest };
    const first = await keyed("PUT", "/filters/settings", body, key);
    assert.equal(first.status, 200);
    const firstJson = await first.json();
    const second = await keyed("PUT", "/filters/settings", body, key);
    assert.equal(second.status, 200, "the retry of a write that worked is not a conflict");
    assert.deepEqual(await second.json(), firstJson);
    assert.deepEqual((await list()).filters.map((f) => f.label), ["Replay probe"]);
    const rows = await s.t_pool_rows("select status from base.cm__gov_requests where org_id = $1 and action = 'cm.filter.configure' and params::text like '%Replay probe%'", [s.orgId]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "executed");
  });
});
