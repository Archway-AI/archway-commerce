// The custom pixel Admin API and who may use it. Every write is owner-only (actions.ts `ownerOnly`): an owner acts directly; a staff person and
// an app are refused; an agent key may ask, and its request waits for an owner, whom no staff approval replaces. Config-as-code: GET returns every
// pixel and PUT takes that document back, adding or changing each pixel by id or name and never deleting one.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { ACTIONS } from "../governance/actions.ts";
import { baseGovernance } from "../governance/base.ts";
import { buildExecutors } from "../governance/executors.ts";
import { FakeBase } from "../governance/fake-base.ts";
import { createKey } from "../governance/keys.ts";
import { DEFAULT_RULES, evaluate } from "../governance/policy.ts";
import type { Actor } from "../governance/port.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { Json, OrderWorld } from "../orders/test-support.ts";

const PIXEL_ACTIONS = ["cm.pixel.create", "cm.pixel.update", "cm.pixel.connect", "cm.pixel.disconnect", "cm.pixel.delete"] as const;
const actor = (a: Partial<Actor>): Actor => ({ kind: "person", id: "k1", display: "K", role: "owner", orgId: "o1", ...a });

test("the five pixel actions are owner-only, level 1, move no money and have executors", () => {
  const executors = buildExecutors({});
  for (const name of PIXEL_ACTIONS) {
    assert.equal(ACTIONS[name].movesMoney, false, name);
    assert.equal(ACTIONS[name].ownerOnly, true, name);
    assert.equal(DEFAULT_RULES[name].level, 1, name);
    assert.equal(typeof executors[name], "function", name);
  }
});

test("policy: an owner acts; staff and apps are refused; an agent always waits for an owner, at any level", () => {
  const rules = { ...DEFAULT_RULES };
  const level3 = { ...DEFAULT_RULES, "cm.pixel.create": { level: 3 as const } };
  for (const name of PIXEL_ACTIONS) {
    assert.equal(evaluate(rules, name, {}, actor({})).decision, "allow", name);
    assert.equal(evaluate(rules, name, {}, actor({})).approval, "self_owner", name);
    const staff = evaluate(rules, name, {}, actor({ role: "staff" }));
    assert.deepEqual([staff.decision, staff.code], ["deny", "owner_only"], name);
    const app = evaluate(rules, name, {}, actor({ kind: "agent", role: "agent", app: { appId: "a", installationId: "i", title: "App", clientId: "c" } }));
    assert.deepEqual([app.decision, app.code], ["deny", "owner_only"], name);
    assert.equal(evaluate(rules, name, {}, actor({ kind: "agent", role: "agent", onBehalfOf: "owner-1" })).decision, "needs_approval", name);
  }
  assert.equal(evaluate(level3, "cm.pixel.create", {}, actor({ kind: "agent", role: "agent" })).decision, "needs_approval", "a shop's level 3 does not let an agent act alone");
  assert.equal(evaluate(level3, "cm.pixel.create", {}, actor({ role: "staff" })).decision, "deny", "nor a staff person");
  assert.equal(evaluate({ ...DEFAULT_RULES, "cm.pixel.create": { level: 0 } }, "cm.pixel.create", {}, actor({})).decision, "deny", "level 0 is observe-only, even for an owner");
});

describe("Settings > Customer events > Custom pixels API", () => {
  let w: OrderWorld;
  let staff: string, agent: string, ownerTwo: string;
  before(async () => {
    w = await orderWorld("pix");
    const s = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Staff" });
    staff = s.key;
    agent = (await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: s.id })).key;
    ownerTwo = (await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Second owner" })).key;
  });
  after(async () => { await w.done(); });

  const pixelEvents = async () => (await w.events("shop/update")).filter((e) => Array.isArray(e.changed) && (e.changed as string[]).includes("customPixels"));
  const meta = { name: "Meta pixel", code: "analytics.subscribe('checkout_completed', function (e) { fetch('https://graph.facebook.com/x', { method: 'POST', body: e.id }); });", allowedDomains: ["https://graph.facebook.com/", "connect.facebook.net"], cookieNames: ["_fbp"] };

  test("a shop with no pixels reads an empty configuration", async () => {
    const res = await w.admin("GET", "/custom-pixels");
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { pixels: [], limit: 20 });
  });

  test("an owner adds a pixel: disconnected, version 1, hosts made plain, one event that names it and holds no code", async () => {
    const res = await w.admin("POST", "/custom-pixels", meta);
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.status, "disconnected");
    assert.equal(res.json.version, 1);
    assert.deepEqual(res.json.allowedDomains, ["graph.facebook.com", "connect.facebook.net"]);
    assert.deepEqual(res.json.privacy, { permission: "required", analytics: true, marketing: true, preferences: false, saleOfData: false });
    const [event] = await pixelEvents();
    assert.deepEqual(event.customPixel, { id: res.json.id, name: "Meta pixel", kind: "custom", status: "disconnected" });
    assert.ok(!JSON.stringify(event).includes("graph.facebook.com/x"), "the event carries no code");
  });

  test("bad input is a 400 naming its field, and stores nothing", async () => {
    const before = (await w.admin("GET", "/custom-pixels")).json.pixels.length;
    const cases: [Record<string, unknown>, string][] = [
      [{ name: "a", code: "</script><script>alert(1)</script>" }, "code"],
      [{ name: "b", code: "x", allowedDomains: ["*.evil.example"] }, "allowedDomains"],
      [{ name: "c", code: "x", allowedDomains: ["169.254.169.254"] }, "allowedDomains"],
      [{ name: "d", code: "x", allowedDomains: ["metadata.internal"] }, "allowedDomains"],
      [{ name: "e", code: "x", allowedDomains: ["http://plain.example"] }, "allowedDomains"],
      [{ name: "f", code: "x", status: "connected" }, "status"],
      [{ name: "g", code: "x", privacy: { analytics: "yes" } }, "privacy.analytics"],
      [{ name: "h", kind: "gtm", gtm: { containerId: "UA-1" } }, "gtm.containerId"],
      [{ name: "i", kind: "gtm", gtm: { containerId: "GTM-ABC" }, code: "x" }, "code"],
      [{ name: "j", code: "x", script: "y" }, "script"],
      [{ name: "META PIXEL", code: "x" }, "name"],
    ];
    for (const [body, field] of cases) {
      const res = await w.admin("POST", "/custom-pixels", body);
      assert.ok(res.status === 400 || res.status === 409, `${field}: ${res.status} ${JSON.stringify(res.json)}`);
      assert.deepEqual(res.json.userErrors?.[0]?.field, field.split(/(?<=\w)\.(?=\w)/).length > 1 ? field.split(".") : [field], `${field}: ${JSON.stringify(res.json)}`);
    }
    assert.equal((await w.admin("GET", "/custom-pixels")).json.pixels.length, before);
  });

  test("a staff person can read but not add, change, connect or delete; nothing is stored or held", async () => {
    const [pixel] = (await w.admin("GET", "/custom-pixels", undefined, staff)).json.pixels;
    assert.equal(pixel.name, "Meta pixel");
    const calls: [string, string, unknown][] = [
      ["POST", "/custom-pixels", { name: "Staff pixel", code: "1;" }],
      ["PUT", "/custom-pixels", { pixels: [{ name: "Staff pixel", code: "1;" }] }],
      ["PATCH", `/custom-pixels/${pixel.id}`, { code: "2;" }],
      ["POST", `/custom-pixels/${pixel.id}/connect`, {}],
      ["POST", `/custom-pixels/${pixel.id}/disconnect`, {}],
      ["DELETE", `/custom-pixels/${pixel.id}`, {}],
    ];
    for (const [method, path, body] of calls) {
      const res = await w.admin(method, path, body, staff);
      assert.equal(res.status, 403, `${method} ${path}: ${JSON.stringify(res.json)}`);
    }
    const held = await w.t.pool.query("select count(*)::int as n from base.cm__gov_requests where org_id = $1 and action like 'cm.pixel.%' and status = 'pending'", [w.shop.orgId]);
    assert.equal(held.rows[0].n, 0);
    assert.equal((await w.admin("GET", "/custom-pixels")).json.pixels[0].version, 1);
  });

  test("an agent's request waits; a staff person cannot approve it (rejecting is fine); an owner approves and it runs, checked again", async () => {
    const asked = await w.admin("POST", "/custom-pixels", { name: "Agent pixel", code: "1;", allowedDomains: ["tiktok.example.com"] }, agent);
    assert.equal(asked.status, 202, JSON.stringify(asked.json));
    const byStaff = await w.admin("POST", `/approvals/${asked.json.requestId}/approve`, {}, staff);
    assert.equal(byStaff.status, 403, JSON.stringify(byStaff.json));
    assert.ok(!(await w.admin("GET", "/custom-pixels")).json.pixels.some((p: { name: string }) => p.name === "Agent pixel"));
    const approved = await w.admin("POST", `/approvals/${asked.json.requestId}/approve`, {}, ownerTwo);
    assert.equal(approved.json.approval?.status, "executed", JSON.stringify(approved.json));
    assert.ok((await w.admin("GET", "/custom-pixels")).json.pixels.some((p: { name: string }) => p.name === "Agent pixel"));

    const again = await w.admin("POST", "/custom-pixels", { name: "Rejected pixel", code: "1;" }, agent);
    assert.equal(again.status, 202);
    const rejected = await w.admin("POST", `/approvals/${again.json.requestId}/reject`, {}, staff);
    assert.equal(rejected.status, 200, JSON.stringify(rejected.json));
    assert.equal(rejected.json.approval?.status, "rejected");
  });

  test("a held request whose stored body no longer passes today's rules fails when it runs and stores nothing", async () => {
    const asked = await w.admin("POST", "/custom-pixels", { name: "Held pixel", code: "1;" }, agent);
    assert.equal(asked.status, 202);
    // As if the request were stored under an older, looser rule: the executor parses it again.
    await w.t.pool.query("update base.cm__gov_requests set params = jsonb_set(params, '{body,allowedDomains}', '[\"10.0.0.1\"]') where org_id = $1 and id = $2", [w.shop.orgId, asked.json.requestId]);
    const approved = await w.admin("POST", `/approvals/${asked.json.requestId}/approve`, {}, ownerTwo);
    assert.notEqual(approved.json.approval?.status, "executed", JSON.stringify(approved.json));
    assert.ok(!(await w.admin("GET", "/custom-pixels")).json.pixels.some((p: { name: string }) => p.name === "Held pixel"));
  });

  test("connect, disconnect and a stale version", async () => {
    const [pixel] = (await w.admin("GET", "/custom-pixels")).json.pixels;
    const on = await w.admin("POST", `/custom-pixels/${pixel.id}/connect`, { expectedVersion: pixel.version });
    assert.equal(on.status, 200, JSON.stringify(on.json));
    assert.equal(on.json.status, "connected");
    assert.equal(on.json.version, pixel.version + 1);
    const stale = await w.admin("POST", `/custom-pixels/${pixel.id}/disconnect`, { expectedVersion: pixel.version });
    assert.equal(stale.status, 409);
    const twice = await w.admin("POST", `/custom-pixels/${pixel.id}/connect`, {});
    assert.equal(twice.json.unchanged, true, "connecting a connected pixel changes nothing");
    const off = await w.admin("POST", `/custom-pixels/${pixel.id}/disconnect`, {});
    assert.equal(off.json.status, "disconnected");
  });

  test("PUT takes GET's document back: by id a rename, by name a change, a new name a new pixel; one left out is kept", async () => {
    const doc = (await w.admin("GET", "/custom-pixels")).json;
    const count = doc.pixels.length;
    const [first] = doc.pixels;
    const edited = {
      ...doc,
      pixels: [
        { ...first, name: "Meta (renamed)", status: "connected" },
        { name: "GTM", kind: "gtm", gtm: { containerId: "GTM-ABC123", emitGa4Events: true }, allowedDomains: ["region1.google-analytics.com"] },
      ],
    };
    const res = await w.admin("PUT", "/custom-pixels", edited);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual(res.json.created, ["GTM"]);
    assert.deepEqual(res.json.updated, ["Meta (renamed)"]);
    assert.equal(res.json.pixels.length, count + 1, "the pixels the document left out are kept");
    const renamed = res.json.pixels.find((p: { id: string }) => p.id === first.id);
    assert.equal(renamed.name, "Meta (renamed)");
    assert.equal(renamed.status, "connected");
    const again = await w.admin("PUT", "/custom-pixels", (await w.admin("GET", "/custom-pixels")).json);
    assert.deepEqual([again.json.created, again.json.updated], [[], []], "GET then PUT changes nothing");
    const secondGtm = await w.admin("POST", "/custom-pixels", { name: "GTM 2", kind: "gtm", gtm: { containerId: "GTM-DEF" } });
    assert.equal(secondGtm.status, 409, "one GTM pixel a shop");
    const kindChange = await w.admin("PUT", "/custom-pixels", { pixels: [{ name: "GTM", code: "1;" }] });
    assert.equal(kindChange.status, 400);
  });

  test("delete removes one pixel and says so; the shop's limit holds", async () => {
    const doc = (await w.admin("GET", "/custom-pixels")).json;
    const target = doc.pixels.find((p: { name: string }) => p.name === "Agent pixel");
    const res = await w.admin("DELETE", `/custom-pixels/${target.id}`, { expectedVersion: target.version });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal((await w.admin("GET", "/custom-pixels")).json.pixels.length, doc.pixels.length - 1);
    const last = (await pixelEvents()).at(-1)!;
    assert.equal(last.deleted, true);
    for (let i = (await w.admin("GET", "/custom-pixels")).json.pixels.length; i < 20; i++) assert.equal((await w.admin("POST", "/custom-pixels", { name: `Fill ${i}`, code: "1;" })).status, 201);
    const over = await w.admin("POST", "/custom-pixels", { name: "One too many", code: "1;" });
    assert.equal(over.status, 409, JSON.stringify(over.json));
  });

  test("another shop's pixel is not found", async () => {
    const other = "0191f5f5-0000-7000-8000-00000000ffff";
    assert.equal((await w.admin("PATCH", `/custom-pixels/${other}`, { code: "x" })).status, 404);
  });
});

// An agent's request for an owner-only action runs only once a person who is an owner of the shop approved it, in either governance
// mode and on every path that runs it. The agent here acts for a staff person.
describe("custom pixels: an agent's request runs only with an owner's approval", () => {
  let w: OrderWorld;
  let fake: FakeBase;
  let base: ReturnType<OrderWorld["adminWith"]>;
  let staff: { id: string; key: string }, agent: { id: string; key: string }, owner: { id: string; key: string };
  before(async () => {
    w = await orderWorld("pixgov");
    staff = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Staff" });
    agent = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id });
    owner = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Owner" });
    fake = await new FakeBase().start();
    base = w.adminWith(baseGovernance(w.t.db, { url: fake.url, key: fake.agentKey, timeoutMs: 10_000 }));
  });
  after(async () => { await fake.stop(); await w.done(); });

  const inBase = async (method: string, path: string, body: unknown, token: string) => {
    const res = await base.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() as Json };
  };
  const pixelNamed = async (name: string) => (await w.admin("GET", "/custom-pixels")).json.pixels.find((p: { name: string }) => p.name === name);
  const request = async (id: string) => (await w.t.pool.query("select status, approval, approver_id, base_request_id, outcome from base.cm__gov_requests where org_id = $1 and id = $2", [w.shop.orgId, id])).rows[0];
  const body = (name: string) => ({ name, code: "1;", allowedDomains: ["collect.example.com"] });

  test("the executor refuses a staff person or an app as the requester, whatever let the request reach it", async () => {
    const create = buildExecutors({})["cm.pixel.create"]!;
    const asStaff: Actor = { kind: "person", id: staff.id, display: "Staff", role: "staff", orgId: w.shop.orgId };
    const asApp: Actor = { kind: "agent", id: "inst-1", display: "App", role: "agent", orgId: w.shop.orgId, onBehalfOf: owner.id, app: { appId: "a", installationId: "inst-1", title: "App", clientId: "c" } };
    for (const requester of [asStaff, asApp]) {
      await assert.rejects(create({ db: w.db, orgId: w.shop.orgId, requestId: randomUUID(), requester }, { body: body(`By ${requester.display}`) }), { status: 403, code: "owner_only" });
      assert.equal(await pixelNamed(`By ${requester.display}`), undefined);
    }
  });

  test("standalone: a request approved by policy or by a staff person (as if the ledger said so) does not run", async () => {
    for (const [approval, approverId] of [["policy", null], ["person", "staff"]] as const) {
      const name = `Forged ${approval}`;
      const asked = await w.admin("POST", "/custom-pixels", body(name), agent.key);
      assert.equal(asked.status, 202, JSON.stringify(asked.json));
      await w.t.pool.query("update base.cm__gov_requests set status = 'approved', approval = $3, approver_id = $4 where org_id = $1 and id = $2", [w.shop.orgId, asked.json.requestId, approval, approverId && staff.id]);
      const run = await w.admin("POST", `/approvals/${asked.json.requestId}/execute`, {}, agent.key);
      assert.notEqual(run.json.approval?.status, "executed", JSON.stringify(run.json));
      const row = await request(asked.json.requestId);
      assert.deepEqual([row.status, row.outcome?.code], ["failed", "owner_approval_required"], approval);
      assert.equal(await pixelNamed(name), undefined, approval);
    }
  });

  test("base mode, Base's level 2: an agent's create or connect is refused, not run, and nothing is stored", async () => {
    fake.setRule(w.shop.orgId, "cm.pixel.create", { level: 2 });
    fake.setRule(w.shop.orgId, "cm.pixel.connect", { level: 2 });
    const asked = await inBase("POST", "/custom-pixels", body("Level two"), agent.key);
    assert.deepEqual([asked.status, asked.json.code], [409, "approval_hold_unavailable"], JSON.stringify(asked.json));
    assert.equal(await pixelNamed("Level two"), undefined);
    const made = await w.admin("POST", "/custom-pixels", body("Owner's"));
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const connect = await inBase("POST", `/custom-pixels/${made.json.id}/connect`, {}, agent.key);
    assert.deepEqual([connect.status, connect.json.code], [409, "approval_hold_unavailable"], JSON.stringify(connect.json));
    assert.equal((await pixelNamed("Owner's")).status, "disconnected");
    const stored = await w.t.pool.query("select count(*)::int as n from base.cm__gov_requests where org_id = $1 and action like 'cm.pixel.%' and base_request_id is not null", [w.shop.orgId]);
    assert.equal(stored.rows[0].n, 0, "no request was stored for Base to hold or run");
  });

  test("base mode: a staff person approving in Base's own screen does not let the agent run it; an owner approving there does", async () => {
    fake.setRule(w.shop.orgId, "cm.pixel.create", { level: 1 });
    const byStaff = await inBase("POST", "/custom-pixels", body("Staff approved"), agent.key);
    assert.equal(byStaff.status, 202, JSON.stringify(byStaff.json));
    fake.approveInBase((await request(byStaff.json.requestId)).base_request_id, staff.id);
    const refused = await inBase("POST", `/approvals/${byStaff.json.requestId}/execute`, {}, agent.key);
    assert.notEqual(refused.json.approval?.status, "executed", JSON.stringify(refused.json));
    assert.deepEqual([(await request(byStaff.json.requestId)).status, (await request(byStaff.json.requestId)).outcome?.code], ["failed", "owner_approval_required"]);
    assert.equal(await pixelNamed("Staff approved"), undefined);
    assert.equal(fake.requests.get((await request(byStaff.json.requestId)).base_request_id)!.status, "failed", "Base is told it failed");

    const byOwner = await inBase("POST", "/custom-pixels", body("Owner approved in Base"), agent.key);
    assert.equal(byOwner.status, 202, JSON.stringify(byOwner.json));
    fake.approveInBase((await request(byOwner.json.requestId)).base_request_id, owner.id);
    const ran = await inBase("POST", `/approvals/${byOwner.json.requestId}/execute`, {}, agent.key);
    assert.equal(ran.json.approval?.status, "executed", JSON.stringify(ran.json));
    assert.ok(await pixelNamed("Owner approved in Base"));
  });

  test("base mode: an owner approving through this engine runs it; a staff person approving here is refused", async () => {
    fake.setRule(w.shop.orgId, "cm.pixel.create", { level: 1 });
    const asked = await inBase("POST", "/custom-pixels", body("Owner approved here"), agent.key);
    assert.equal(asked.status, 202, JSON.stringify(asked.json));
    assert.equal((await inBase("POST", `/approvals/${asked.json.requestId}/approve`, {}, staff.key)).status, 403);
    const approved = await inBase("POST", `/approvals/${asked.json.requestId}/approve`, {}, owner.key);
    assert.equal(approved.json.approval?.status, "executed", JSON.stringify(approved.json));
    assert.ok(await pixelNamed("Owner approved here"));
  });

  test("standalone: an owner's approval still runs the agent's request", async () => {
    const asked = await w.admin("POST", "/custom-pixels", body("Standalone owner approved"), agent.key);
    assert.equal(asked.status, 202, JSON.stringify(asked.json));
    const approved = await w.admin("POST", `/approvals/${asked.json.requestId}/approve`, {}, owner.key);
    assert.equal(approved.json.approval?.status, "executed", JSON.stringify(approved.json));
    assert.ok(await pixelNamed("Standalone owner approved"));
  });
});
