// The discovery and content-model writes go through governance like every other admin write: each is a registered action with the level the
// spec gives it, an allowed one runs the same executor and answers the same as before, and a level 1 write by an agent waits for a person.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { ACTIONS } from "../governance/actions.ts";
import type { ActionName } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { createKey } from "../governance/keys.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { ADMIN_TOKEN, mockShop } from "./test-support.ts";
import type { MockShop } from "./test-support.ts";

const LEVEL_2 = [
  "cm.blog.update", "cm.blog.publish", "cm.article.update", "cm.article.publish",
  "cm.menu.create", "cm.menu.update", "cm.redirect.create", "cm.redirect.update", "cm.redirect.delete", "cm.metafield_definition.create", "cm.metafield_definition.update",
  "cm.metafield.set", "cm.metafield.delete", "cm.metaobject_definition.create", "cm.metaobject_definition.update", "cm.metaobject.create", "cm.metaobject.update",
  "cm.metaobject.upsert", "cm.file.create", "cm.brand.set", "cm.collection.set_rules", "cm.filter.configure",
] as const;
const LEVEL_1 = ["cm.blog.delete", "cm.blog.unpublish", "cm.article.delete", "cm.article.unpublish", "cm.page.delete", "cm.menu.delete", "cm.metafield_definition.delete", "cm.metaobject_definition.delete", "cm.metaobject.delete", "cm.file.delete", "cm.collection.resync"] as const;

describe("discovery and content writes are governed actions", () => {
  test("each is registered, moves no money, has its default level and an executor", () => {
    const executors = buildExecutors({});
    for (const [level, names] of [[2, LEVEL_2], [1, LEVEL_1]] as const) {
      for (const name of names as readonly ActionName[]) {
        assert.equal(ACTIONS[name].movesMoney, false, name);
        assert.equal(DEFAULT_RULES[name].level, level, name);
        assert.equal(typeof executors[name], "function", name);
      }
    }
  });

  describe("through the real app", () => {
    let s: MockShop;
    let agent: string;
    before(async () => {
      s = await mockShop("gov");
      const staff = await createKey(s.db, { orgId: s.orgId, kind: "person", role: "staff", display: "Staff" });
      agent = (await createKey(s.db, { orgId: s.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
    });
    after(async () => { await s.dropAll(); });

    const requests = async (action: string) => (await s.t_pool_rows("select status, approval from base.cm__gov_requests where org_id = $1 and action = $2 order by created_at", [s.orgId, action]));

    test("an owner's write runs at once, answers as before and leaves one executed request", async () => {
      const res = await s.app.request(`/admin/v1/orgs/${s.orgId}/menus`, {
        method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ handle: "gov-menu", title: "Gov", items: [] }),
      });
      assert.equal(res.status, 201);
      assert.ok(res.headers.get("x-governance-request"));
      const menu = (await res.json()) as { id: string; version: number };
      assert.equal((await requests("cm.menu.create"))[0].status, "executed");

      // Level 1 by the owner is self-approved and runs.
      assert.equal((await s.admin("DELETE", `/menus/${menu.id}?expectedVersion=${menu.version}`)).status, 200);
      assert.deepEqual((await requests("cm.menu.delete")).map((r) => [r.status, r.approval]), [["executed", "self_owner"]]);
    });

    test("a level 1 write by an agent waits for a person and runs nothing; a level 2 write by the same agent runs", async () => {
      const asRequest = (method: string, path: string, body?: unknown) => s.app.request(`/admin/v1/orgs/${s.orgId}${path}`, {
        method, headers: { authorization: `Bearer ${agent}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
      });
      const created = (await (await asRequest("POST", "/menus", { handle: "agent-menu", title: "Agent", items: [] })).json()) as { id: string; version: number };
      assert.ok(created.id);
      const asked = await asRequest("DELETE", `/menus/${created.id}?expectedVersion=${created.version}`);
      assert.equal(asked.status, 202);
      assert.equal(((await asked.json()) as { status: string }).status, "pending_approval");
      assert.equal((await s.admin("GET", `/menus/${created.id}`)).status, 200, "the menu is still there");
      assert.equal((await requests("cm.menu.delete")).at(-1)?.status, "pending");
    });

    test("an agent cannot hide a published post or page through an ordinary edit", async () => {
      const blog = await s.ok("POST", "/blogs", { title: "Policy journal" }, 201);
      const post = await s.ok("POST", "/articles", { blogId: blog.id, title: "Still visible" }, 201);
      const page = await s.ok("POST", "/pages", { title: "Still visible" }, 201);
      for (const [path, body, action] of [
        [`/articles/${post.id}`, { isPublished: false }, "cm.article.unpublish"],
        [`/articles/${post.id}`, { publishDate: "2099-12-01T12:00:00Z" }, "cm.article.unpublish"],
        [`/pages/${page.id}`, { isPublished: false }, "cm.content.unpublish"],
      ] as const) {
        const res = await s.admin("PATCH", path, { ...body, expectedVersion: 1 }, agent);
        assert.equal(res.status, 202);
        assert.equal((await requests(action)).at(-1)?.status, "pending");
        assert.equal((await s.ok("GET", path)).isPublished, true);
      }
    });

    test("a bad request is refused by the planner before governance is asked", async () => {
      const before = (await requests("cm.collection.set_rules")).length;
      const [collection] = await s.t_pool_rows("select id, version from base.cm__collections limit 1");
      const res = await s.admin("PUT", `/collections/${collection.id}/rules`, { expectedVersion: collection.version, ruleSet: { nonsense: true } });
      assert.equal(res.status, 400);
      assert.equal((await requests("cm.collection.set_rules")).length, before);
    });
  });
});
