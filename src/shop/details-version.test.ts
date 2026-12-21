// Staff notification recipients (and every other list on /shop/details) are written whole, so a write made from an old copy erases what another
// person saved since. PATCH /shop/details takes two guards, each optional and each checked inside the executor's transaction with the shop row locked:
// `expectedVersion` (the `version` GET /shop/details answers with: the store details General edits, shared with PATCH /shop) and `expectedDigest` (the
// `staffNotificationDigest` it answers with: the recipient list alone). A write that changes only the recipient list does not move `version`, so a
// recipient add does not make an open General form stale; a stale guard is a 409, at submit or, for a request that was held, at approval, where the
// request ends failed with a readable reason and the newer data is kept.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop, ADMIN_TOKEN } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { createHash, randomBytes, randomUUIDv7 } from "node:crypto";
import { govRequests } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { recipientsDigest } from "./details.ts";

describe("PATCH /shop/details takes the version and the recipient digest the caller read", () => {
  let s: MockShop;
  let staff: string;
  before(async () => {
    s = await mockShop("detv");
    staff = (await createKey(s.db, { orgId: s.orgId, kind: "person", role: "staff", display: "Sam Staff" })).key;
  });
  after(async () => { await s.dropAll(); });

  const details = async () => (await s.admin("GET", "/shop/details")).json.shop as { version: number; staffNotificationAddresses: string[]; staffNotificationDigest: string };
  const readShop = async () => (await s.admin("GET", "/shop/details")).json.shop as { orderNumberFormatSuffix: string };
  const keyed = (method: string, path: string, body: unknown, key: string) => s.app.request(`/admin/v1/orgs/${s.orgId}${path}`, {
    method, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify(body),
  });

  test("a write that carries the current version works, and a change to a store detail moves the version on", async () => {
    const before = await details();
    const first = await s.admin("PATCH", "/shop/details", { orderNumberFormatPrefix: "A-", expectedVersion: before.version });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.shop.version, before.version + 1);
    assert.equal((await details()).version, before.version + 1, "GET shows the version the write answered with");
    const again = await s.admin("PATCH", "/shop/details", { orderNumberFormatPrefix: "B-", expectedVersion: before.version + 1 });
    assert.equal(again.status, 200, "the next write under the current version is not a conflict");
    assert.equal(again.json.shop.version, before.version + 2);
  });

  test("a recipient-only write does not move the version: an open General form stays current", async () => {
    const before = await details();
    const first = await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: ["only@x.example"], expectedDigest: before.staffNotificationDigest });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.shop.version, before.version);
    assert.equal((await details()).version, before.version);
    // The form that read the version before the recipient write still saves.
    const named = await s.admin("PATCH", "/shop", { name: "General saved after a recipient add", expectedVersion: before.version });
    assert.equal(named.status, 200, JSON.stringify(named.json));
    assert.equal(named.json.version, before.version + 1);
  });

  test("a stale version is a 409 that says so, and writes nothing", async () => {
    const read = await details();
    await s.ok("PATCH", "/shop/details", { orderNumberFormatSuffix: "-new", expectedVersion: read.version });
    const stale = await s.admin("PATCH", "/shop/details", { orderNumberFormatSuffix: "-stale", expectedVersion: read.version });
    assert.equal(stale.status, 409, JSON.stringify(stale.json));
    assert.match(String(stale.json.error ?? stale.json.userErrors?.[0]?.message), /^Version conflict/);
    assert.equal((await readShop()).orderNumberFormatSuffix, "-new");
    // A recipient write that also carries the version is refused when a store detail changed since it read, whatever its digest.
    const old = await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: ["stale@x.example"], expectedVersion: read.version, expectedDigest: read.staffNotificationDigest });
    assert.equal(old.status, 409, JSON.stringify(old.json));
    assert.ok(!(await details()).staffNotificationAddresses.includes("stale@x.example"));
  });

  test("the version is not a shop detail: it must be a version, and a body with only a version changes nothing", async () => {
    const read = await details();
    for (const expectedVersion of [0, -1, 1.5, "2", null]) {
      const res = await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: [], expectedVersion, expectedDigest: read.staffNotificationDigest });
      assert.equal(res.status, 400, `${JSON.stringify(expectedVersion)}: ${JSON.stringify(res.json)}`);
    }
    const alone = await s.admin("PATCH", "/shop/details", { expectedVersion: read.version });
    assert.equal(alone.status, 400, JSON.stringify(alone.json));
    assert.equal((await details()).version, read.version);
  });

  test("PATCH /shop and the recipient list have their own guards: neither makes the other stale", async () => {
    const read = await details();
    // A recipient add: the General form (version) is not stale, the recipient list (digest) moved on.
    const added = await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: ["shared@x.example"], expectedDigest: read.staffNotificationDigest });
    assert.equal(added.status, 200, JSON.stringify(added.json));
    const named = await s.admin("PATCH", "/shop", { name: "Named after the add", expectedVersion: read.version });
    assert.equal(named.status, 200, JSON.stringify(named.json));
    // A General save: the recipient form (digest) is not stale.
    const fresh = await details();
    assert.equal(fresh.version, read.version + 1);
    const again = await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: ["shared@x.example", "late@x.example"], expectedDigest: fresh.staffNotificationDigest });
    assert.equal(again.status, 200, JSON.stringify(again.json));
    // A stale copy of either is refused.
    const staleList = await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: ["stale@x.example"], expectedDigest: read.staffNotificationDigest });
    assert.equal(staleList.status, 409, JSON.stringify(staleList.json));
    const staleName = await s.admin("PATCH", "/shop", { name: "Stale name", expectedVersion: read.version });
    assert.equal(staleName.status, 409, JSON.stringify(staleName.json));
  });

  test("a recipient write answers with the digest of the list it saved, and GET shows the same one", async () => {
    const read = await details();
    assert.match(read.staffNotificationDigest, /^[0-9a-f]{64}$/);
    const saved = await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: ["Digest@X.example", "digest@x.example"], expectedDigest: read.staffNotificationDigest });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.deepEqual(saved.json.shop.staffNotificationAddresses, ["digest@x.example"], "lower-cased, repeats dropped");
    assert.notEqual(saved.json.shop.staffNotificationDigest, read.staffNotificationDigest);
    assert.equal((await details()).staffNotificationDigest, saved.json.shop.staffNotificationDigest);
    // The same list has the same digest; a second write under the digest the first one answered with is not a conflict.
    const next = await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: ["digest@x.example"], expectedDigest: saved.json.shop.staffNotificationDigest });
    assert.equal(next.status, 200, JSON.stringify(next.json));
    assert.equal(next.json.shop.staffNotificationDigest, saved.json.shop.staffNotificationDigest);
  });

  test("a stale digest is a 409 that says so, and writes nothing; two writers under one digest: one wins", async () => {
    const read = await details();
    const [a, b] = await Promise.all(["a@race.example", "b@race.example"].map((x) => s.admin("PATCH", "/shop/details", { staffNotificationAddresses: [x], expectedDigest: read.staffNotificationDigest })));
    assert.deepEqual([a.status, b.status].sort(), [200, 409], JSON.stringify([a.json, b.json]));
    const loser = a.status === 409 ? a : b;
    assert.match(String(loser.json.error ?? loser.json.userErrors?.[0]?.message), /^Version conflict/);
    assert.equal((await details()).staffNotificationAddresses.length, 1);
  });

  test("the digest must be a digest", async () => {
    for (const expectedDigest of ["", "abc", "Z".repeat(64), 5, null]) {
      const res = await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: [], expectedDigest });
      assert.equal(res.status, 400, `${JSON.stringify(expectedDigest)}: ${JSON.stringify(res.json)}`);
    }
    const alone = await s.admin("PATCH", "/shop/details", { expectedDigest: (await details()).staffNotificationDigest });
    assert.equal(alone.status, 400, "a body with only a digest changes nothing");
  });

  test("a store-detail write without a version is applied over whatever is there; a recipient write without a digest is refused", async () => {
    const read = await details();
    const blindName = await s.admin("PATCH", "/shop/details", { orderNumberFormatPrefix: "Z-" });
    assert.equal(blindName.status, 200, JSON.stringify(blindName.json));
    assert.equal(blindName.json.shop.version, read.version + 1, "a store detail moves the version on");
    const blind = await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: ["blind@x.example"] });
    assert.equal(blind.status, 400, JSON.stringify(blind.json));
    assert.match(String(blind.json.error), /expectedDigest/);
    assert.ok(!(await details()).staffNotificationAddresses.includes("blind@x.example"));
    // A recipient write beside a store detail is a recipient write: it needs the digest too.
    const mixed = await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: ["mixed@x.example"], orderNumberFormatPrefix: "Y-" });
    assert.equal(mixed.status, 400, JSON.stringify(mixed.json));
    assert.match(String(mixed.json.error), /expectedDigest/);
    assert.equal((await details()).version, read.version + 1, "a refused write changed nothing");
  });

  test("the version cannot guard a recipient write: two writers that read the same version are both refused, and neither add is lost or made", async () => {
    const read = await details();
    const before = read.staffNotificationAddresses;
    // The version does not move on a recipient write, so under it the second writer would have passed and erased the first add.
    const w1 = await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: [...before, "s1@x.example"], expectedVersion: read.version });
    const w2 = await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: [...before, "s2@x.example"], expectedVersion: read.version });
    for (const res of [w1, w2]) {
      assert.equal(res.status, 400, JSON.stringify(res.json));
      assert.match(String(res.json.error), /expectedDigest/);
    }
    assert.deepEqual((await details()).staffNotificationAddresses, before);
    // The same two writers under the digest: the first one wins, the second is a 409, and the first add is kept.
    const d1 = await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: [...before, "s1@x.example"], expectedDigest: read.staffNotificationDigest });
    const d2 = await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: [...before, "s2@x.example"], expectedDigest: read.staffNotificationDigest });
    assert.deepEqual([d1.status, d2.status], [200, 409], JSON.stringify([d1.json, d2.json]));
    assert.deepEqual((await details()).staffNotificationAddresses, [...before, "s1@x.example"]);
  });

  test("a held recipient request that carries only the version is refused when it is asked for, and when it is approved if it is already held", async () => {
    const read = await details();
    // At the request: the planner says what is missing, and no request is made.
    const asked = await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: [...read.staffNotificationAddresses, "held-v@x.example"], expectedVersion: read.version }, staff);
    assert.equal(asked.status, 400, JSON.stringify(asked.json));
    assert.match(String(asked.json.error), /expectedDigest/);
    // At the approval: a request already held with only the version (made before the rule) ends failed, and the owner's later add is kept.
    const parked = randomUUIDv7();
    const params = { body: { staffNotificationAddresses: [...read.staffNotificationAddresses, "held-v@x.example"] }, expectedVersion: read.version };
    await s.db.insert(govRequests).values({
      orgId: s.orgId, id: parked, action: "cm.shop.details_update", params, paramsSha256: "0".repeat(64), movesMoney: false, level: 1,
      requester: { id: "held-v", kind: "person", display: "Sam Staff" }, requesterId: "held-v", idempotencyKey: `held-v-${parked}`, status: "pending", executor: "commerce",
      approval: "person", reason: "held before the rule", expiresAt: new Date(Date.now() + 3_600_000),
    });
    await s.ok("PATCH", "/shop/details", { staffNotificationAddresses: [...read.staffNotificationAddresses, "owner-v@x.example"], expectedDigest: read.staffNotificationDigest });
    const approved = await s.admin("POST", `/approvals/${parked}/approve`, { note: "ok" }, ADMIN_TOKEN);
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    assert.equal(approved.json.approval.status, "failed", JSON.stringify(approved.json));
    // Failed requests store a code and a fixed sentence to keep raw messages private (src/governance/failure.ts).
    assert.deepEqual([approved.json.approval.outcome.code, approved.json.approval.outcome.error], ["INVALID", "The action's input was refused."]);
    assert.deepEqual((await details()).staffNotificationAddresses, [...read.staffNotificationAddresses, "owner-v@x.example"], "the owner's add is kept; the held one did not run");
  });

  test("a held request approved after another change fails with a readable reason and does not overwrite it", async () => {
    const owner = ADMIN_TOKEN;
    const read = await details();
    const asked = await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: ["held@x.example"], expectedDigest: read.staffNotificationDigest }, staff);
    assert.equal(asked.status, 202, JSON.stringify(asked.json));
    const requestId = asked.json.requestId as string;
    assert.ok(requestId);
    // Another person saves a different list first.
    await s.ok("PATCH", "/shop/details", { staffNotificationAddresses: ["other@x.example"], expectedDigest: read.staffNotificationDigest });
    // The approval is decided and run in one call: it answers 200 with the request as it now stands, which is failed, and why.
    const approved = await s.admin("POST", `/approvals/${requestId}/approve`, { note: "ok" }, owner);
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    assert.equal(approved.json.approval.status, "failed");
    // Failed requests store a code and a fixed sentence to keep raw messages private (src/governance/failure.ts).
    assert.deepEqual([approved.json.approval.outcome.code, approved.json.approval.outcome.error], ["refused_409", "The action conflicts with the current state of the shop."]);
    assert.equal(approved.json.result, undefined, "nothing ran");
    const ledger = await s.admin("GET", `/approvals/${requestId}`, undefined, owner);
    assert.equal(ledger.json.approval.status, "failed");
    assert.equal(ledger.json.approval.outcome.ok, false);
    assert.equal(ledger.json.approval.outcome.error, "The action conflicts with the current state of the shop.");
    assert.deepEqual((await details()).staffNotificationAddresses, ["other@x.example"], "the newer list is kept");
  });

  test("a held request approved with nothing changed in between is applied", async () => {
    const read = await details();
    const asked = await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: ["approved@x.example"], expectedDigest: read.staffNotificationDigest }, staff);
    assert.equal(asked.status, 202, JSON.stringify(asked.json));
    const approved = await s.admin("POST", `/approvals/${asked.json.requestId}/approve`, { note: "ok" }, ADMIN_TOKEN);
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    assert.deepEqual((await details()).staffNotificationAddresses, ["approved@x.example"]);
    assert.equal((await details()).version, read.version, "the store details were not touched");
  });

  test("the same Idempotency-Key replays the first answer: the version moves once and there is one request", async () => {
    const read = await details();
    const key = `detv-${Date.now()}`;
    const body = { staffNotificationAddresses: ["replay@x.example"], expectedDigest: read.staffNotificationDigest };
    const first = await keyed("PATCH", "/shop/details", body, key);
    assert.equal(first.status, 200);
    const firstJson = await first.json();
    const second = await keyed("PATCH", "/shop/details", body, key);
    assert.equal(second.status, 200, "the retry of a write that worked is not a conflict");
    assert.deepEqual(await second.json(), firstJson);
    assert.deepEqual((await details()).staffNotificationAddresses, ["replay@x.example"]);
    const rows = await s.t_pool_rows("select status from base.cm__gov_requests where org_id = $1 and action = 'cm.shop.details_update' and params::text like '%replay@x.example%'", [s.orgId]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "executed");
  });
});

// An agent without customer_pii reads staffNotificationDigest (it needs it to guard a write) but not the addresses. The digest must not let it find
// out who is on the list: an unkeyed hash of the list can be recomputed for any guess and compared (VSETCUT2).
describe("the recipient digest does not confirm a guess at a hidden address", () => {
  let s: MockShop;
  const SECRET = "hidden.owner@private.example";
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  before(async () => { s = await mockShop("detg"); });
  after(async () => { await s.dropAll(); });

  test("sha256 of the list, in any plain form, is not the digest GET answers with, so no guess is confirmed", async () => {
    const read = async () => (await s.admin("GET", "/shop/details")).json.shop as { staffNotificationDigest: string };
    const digest = (await read()).staffNotificationDigest;
    const saved = await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: [SECRET], expectedDigest: digest });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    const shown = (await read()).staffNotificationDigest;
    assert.match(shown, /^[0-9a-f]{64}$/);
    // The forms an attacker tries: the JSON list (what the engine used to hash), the bare address, a joined list, the list with the org in front.
    const forms = [JSON.stringify([SECRET]), SECRET, [SECRET].join(","), `${s.orgId}:${SECRET}`, JSON.stringify([s.orgId, [SECRET]]), JSON.stringify([SECRET]).toLowerCase()];
    for (const form of forms) assert.notEqual(sha256(form), shown, `sha256(${form.slice(0, 20)}...) equals the digest`);
    // A guess that is wrong and one that is right look alike: neither matches.
    assert.notEqual(sha256(JSON.stringify(["someone.else@private.example"])), shown);
  });

  test("it is still a digest of the list: the same list answers the same value, another list another, and a caller can send it back", async () => {
    const one = recipientsDigest(s.orgId, ["a@x.example", "b@x.example"]);
    assert.equal(recipientsDigest(s.orgId, ["a@x.example", "b@x.example"]), one);
    assert.notEqual(recipientsDigest(s.orgId, ["b@x.example", "a@x.example"]), one, "order is part of the list");
    assert.notEqual(recipientsDigest(s.orgId, ["a@x.example"]), one);
    const digest = ((await s.admin("GET", "/shop/details")).json.shop as { staffNotificationDigest: string }).staffNotificationDigest;
    assert.equal((await s.admin("PATCH", "/shop/details", { staffNotificationAddresses: [SECRET, "second@private.example"], expectedDigest: digest })).status, 200);
  });

  test("it is keyed by the shop and by the server's key: the same list in another shop, or under another key, has another digest", () => {
    const list = ["a@x.example"];
    const here = recipientsDigest("00000000-0000-4000-8000-00000000000a", list);
    assert.notEqual(recipientsDigest("00000000-0000-4000-8000-00000000000b", list), here, "another shop");
    const old = process.env.ARCHWAY_SECRETS_KEY;
    try {
      process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
      const first = recipientsDigest("00000000-0000-4000-8000-00000000000a", list);
      assert.equal(recipientsDigest("00000000-0000-4000-8000-00000000000a", list), first, "stable under one key");
      process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
      assert.notEqual(recipientsDigest("00000000-0000-4000-8000-00000000000a", list), first, "another key");
    } finally {
      if (old === undefined) delete process.env.ARCHWAY_SECRETS_KEY; else process.env.ARCHWAY_SECRETS_KEY = old;
    }
  });
});
