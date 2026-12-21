// The pricing writes go through governance like every other admin write: each is a registered action with the level the spec gives it and an
// executor, an owner's write runs and answers as before, an agent's level 1 write waits for a person, and a scheduled price (a sale) is level 2
// unless it cuts the price by more than 10 percent. A scheduled price is an overlay read at checkout; it never writes the variant's price, so it
// leaves the smart collections (which read the variant's price) as they are.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { ACTIONS } from "../governance/actions.ts";
import type { ActionName } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { createKey } from "../governance/keys.ts";
import { DEFAULT_RULES, evaluate, rulesWith } from "../governance/policy.ts";
import type { Actor } from "../governance/port.ts";
import { syncAll } from "../catalog/smart-collections.ts";
import { withTx } from "../db/client.ts";

const LEVEL_1 = [
  "cm.discount.create", "cm.discount.update", "cm.discount.delete", "cm.shipping_zone.create", "cm.shipping_zone.update", "cm.shipping_zone.delete",
  "cm.shipping_rate.create", "cm.shipping_rate.update", "cm.shipping_rate.delete", "cm.tax.set_mode",
] as const;
const SCHEDULED = ["cm.scheduled_price.create", "cm.scheduled_price.update", "cm.scheduled_price.delete"] as const;

describe("pricing writes are governed actions", () => {
  test("each is registered, moves no money, has its default level and an executor", () => {
    const executors = buildExecutors({});
    for (const name of [...LEVEL_1, ...SCHEDULED] as readonly ActionName[]) {
      assert.equal(ACTIONS[name].movesMoney, false, name);
      assert.equal(typeof executors[name], "function", name);
    }
    for (const name of LEVEL_1) assert.deepEqual(DEFAULT_RULES[name], { level: 1 }, name);
    for (const name of SCHEDULED) assert.deepEqual(DEFAULT_RULES[name], { level: 2, over: { above: 10, level: 1 } }, name);
  });

  test("a scheduled price is level 2 up to a 10 percent cut and level 1 above it, measured as cm.price.set measures", () => {
    const rules = rulesWith({});
    const agent: Actor = { kind: "agent", id: "a", role: "agent", orgId: "o" } as unknown as Actor;
    const level = (name: ActionName, fromMinor: number, toMinor: number) => evaluate(rules, name, { fromMinor, toMinor }, agent);
    for (const name of SCHEDULED) {
      assert.equal(level(name, 10000, 9000).level, 2, `${name}: exactly 10 percent is not above the limit`);
      assert.equal(level(name, 10000, 9001).decision, "allow");
      const deep = level(name, 10000, 8999);
      assert.deepEqual([deep.level, deep.decision], [1, "needs_approval"], name);
    }
    // The same number the price change uses, so the two stay one rule.
    assert.equal(level("cm.price.set", 10000, 8999).level, level("cm.scheduled_price.create", 10000, 8999).level);
  });

  describe("through the real app", () => {
    let s: MockShop;
    let agent: string;
    let variant: { id: string; version: number; product_id: string; price_minor: string };
    before(async () => {
      s = await mockShop("prg");
      const staff = await createKey(s.db, { orgId: s.orgId, kind: "person", role: "staff", display: "Staff" });
      agent = (await createKey(s.db, { orgId: s.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
      variant = await s.one("select id, version, product_id, price_minor::text from base.cm__variants where price_minor >= 2000 order by id limit 1");
    });
    after(async () => { await s.dropAll(); });

    const asAgent = async (method: string, path: string, body?: unknown) => {
      const res = await s.app.request(`/admin/v1/orgs/${s.orgId}${path}`, {
        method, headers: { authorization: `Bearer ${agent}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as any };
    };
    const requests = (action: string) => s.t_pool_rows("select status, approval from base.cm__gov_requests where org_id = $1 and action = $2 order by created_at", [s.orgId, action]);
    const soon = () => new Date(Date.now() + 86_400_000).toISOString();

    test("an owner's discount runs at once and leaves one executed request; an agent's waits for a person and creates nothing", async () => {
      const made = await s.ok("POST", "/discounts", { kind: "percentage", code: "OWNER10", percentOff: 10 }, 201);
      assert.equal(made.code, "OWNER10");
      assert.deepEqual((await requests("cm.discount.create")).map((r) => [r.status, r.approval]), [["executed", "self_owner"]]);

      const asked = await asAgent("POST", "/discounts", { kind: "percentage", code: "AGENT10", percentOff: 10 });
      assert.equal(asked.status, 202, JSON.stringify(asked.json));
      assert.equal(asked.json.status, "pending_approval");
      assert.equal((await s.t_pool_rows("select 1 from base.cm__discount_codes where org_id = $1 and code = 'AGENT10'", [s.orgId])).length, 0);
    });

    test("a bad request is refused by the planner before governance is asked", async () => {
      const before = (await requests("cm.discount.create")).length;
      assert.equal((await s.admin("POST", "/discounts", { kind: "percentage", percentOff: 500 })).status, 400);
      assert.equal((await s.admin("PUT", "/tax", { mode: "vat" })).status, 400);
      assert.equal((await requests("cm.discount.create")).length, before);
    });

    test("the tax mode, a zone, a rate and a pickup rate each leave a request of their own action", async () => {
      assert.deepEqual(await s.ok("PUT", "/tax", { mode: "stripe_tax" }), { taxMode: "stripe_tax" });
      await s.ok("PUT", "/tax", { mode: "none" });
      const zone = await s.ok("POST", "/shipping/zones", { name: "Gov zone", countries: ["US"] }, 201);
      const rate = await s.ok("POST", `/shipping/zones/${zone.id}/rates`, { name: "Gov flat", amountMinor: 500 }, 201);
      await s.ok("POST", "/shipping/pickup-rates", { name: "Gov pickup" }, 201);
      await s.ok("DELETE", `/shipping/rates/${rate.id}?expectedVersion=${rate.version}`);
      for (const action of ["cm.tax.set_mode", "cm.shipping_zone.create", "cm.shipping_rate.create", "cm.shipping_rate.delete"]) {
        assert.ok((await requests(action)).length > 0, action);
      }
      assert.equal((await requests("cm.shipping_rate.create")).length, 2);
    });

    test("a scheduled price: a small cut by an agent runs, a cut above 10 percent waits, and its approval creates it", async () => {
      const list = Number(variant.price_minor);
      const base = { startsAt: soon() };
      const small = await asAgent("POST", `/variants/${variant.id}/scheduled-prices`, { ...base, priceMinor: Math.ceil(list * 0.95) });
      assert.equal(small.status, 201, JSON.stringify(small.json));

      const deepPrice = Math.floor(list * 0.5);
      const deep = await asAgent("POST", `/variants/${variant.id}/scheduled-prices`, { ...base, priceMinor: deepPrice });
      assert.equal(deep.status, 202, JSON.stringify(deep.json));
      assert.equal(deep.json.level, 1);
      const count = async () => Number((await s.one<{ n: string }>("select count(*)::text as n from base.cm__scheduled_prices where variant_id = $1", [variant.id])).n);
      assert.equal(await count(), 1, "the deep cut is not stored while it waits");

      // The owner approves it (the shared admin token is the owner), and it runs once.
      const approved = await s.admin("POST", `/approvals/${deep.json.requestId}/approve`, {});
      assert.equal(approved.status, 200, JSON.stringify(approved.json));
      assert.equal(await count(), 2);

      // Changing and removing a stored sale are governed by the same depth: an agent moving the deep sale deeper or deleting it waits.
      const [row] = await s.t_pool_rows("select id, version from base.cm__scheduled_prices where variant_id = $1 and price_minor = $2", [variant.id, deepPrice]);
      const waits = await asAgent("DELETE", `/scheduled-prices/${row.id}?expectedVersion=${row.version}`);
      assert.equal(waits.status, 202, JSON.stringify(waits.json));
      const stale = await asAgent("DELETE", `/scheduled-prices/${row.id}?expectedVersion=${row.version + 5}`);
      assert.equal(stale.status, 409, "a stale version is refused before the decision");
    });

    test("scheduled prices never write the variant, so no smart collection needs a resync: membership stays what a full resync computes", async () => {
      const list = Number(variant.price_minor);
      const col = await s.ok("POST", "/collections", { title: "Cheap watch", handle: "cheap-watch" }, 201);
      await s.ok("PUT", `/collections/${col.id}/rules`, {
        expectedVersion: col.version, ruleSet: { appliedDisjunctively: true, rules: [
          { column: "VARIANT_PRICE", relation: "LESS_THAN", condition: String(list / 100) }, { column: "IS_PRICE_REDUCED", relation: "EQUALS", condition: "true" },
        ] },
      });
      const members = async () => (await s.t_pool_rows("select product_id from base.cm__collection_products where collection_id = $1 order by product_id", [col.id])).map((r) => r.product_id);
      const variantRow = () => s.one("select version, price_minor::text, compare_at_minor::text from base.cm__variants where id = $1", [variant.id]);
      const before = { members: await members(), variant: await variantRow() };
      assert.ok(before.members.length > 0, "the rule selects something, so an unchanged membership means something");

      const made = await s.ok("POST", `/variants/${variant.id}/scheduled-prices`, { startsAt: new Date(Date.now() - 3_600_000).toISOString(), priceMinor: Math.floor(list / 2) }, 201);
      const moved = await s.ok("PATCH", `/scheduled-prices/${made.id}`, { expectedVersion: made.version, priceMinor: Math.floor(list / 4) });
      await s.ok("DELETE", `/scheduled-prices/${made.id}?expectedVersion=${moved.version}`);

      assert.deepEqual(await variantRow(), before.variant, "the variant row is untouched");
      assert.deepEqual(await members(), before.members);
      await withTx(s.db, (tx) => syncAll(tx, s.orgId));
      assert.deepEqual(await members(), before.members, "a full resync finds nothing to change");
    });
  });
});
