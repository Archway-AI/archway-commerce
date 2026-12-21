import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createKey } from "../../governance/keys.ts";
import { mockShop } from "../test-support.ts";
import type { MockShop } from "../test-support.ts";
import { SECTION_DEFINITIONS } from "./definitions.ts";
import { createStudioPublisher } from "../../../packages/content-studio/index.ts";

describe("Content Studio publisher HTTP contract", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("studio"); });
  after(async () => { await s?.dropAll(); });

  test("the agent creates and edits each document through governance, and retries a create once", async () => {
    const staff = await createKey(s.db, { orgId: s.orgId, kind: "person", role: "staff", display: "Editor" });
    const agent = await createKey(s.db, { orgId: s.orgId, kind: "agent", onBehalfOf: staff.id, display: "Studio" });
    const client = createStudioPublisher({ origin: "http://engine.test", orgId: s.orgId, agentKey: agent.key, fetch: async (url, init) => s.app.request(new Request(url, init)) });
    const doc = { title: "From Studio", handle: "from-studio", body: "<p>Draft</p>", isPublished: false };
    const page = await client.createPage(doc, "page-create");
    assert.equal(page.status, 201);
    const { id, version } = await page.json();
    assert.equal((await (await client.createPage(doc, "page-create")).json()).id, id);
    assert.equal((await client.updatePage(id, version, { title: "Revised page" }, "page-edit")).status, 200);
    const blog = await s.ok("POST", "/blogs", { title: "Studio blog" }, 201);
    const article = await client.createArticle({ ...doc, blogId: blog.id, author: { name: "Editor" }, tags: ["Studio"] }, "article-create");
    assert.equal(article.status, 201);
    const post = await article.json();
    assert.equal((await client.updateArticle(post.id, post.version, { summary: "Revised post", author: null }, "article-edit")).status, 200);
    assert.equal((await s.ok("GET", `/articles/${post.id}`)).author.name, "");
    const definition = SECTION_DEFINITIONS.find(d => d.type === "section_newsletter_signup")!;
    const input = { type: definition.type, name: definition.name, fieldDefinitions: definition.fieldDefinitions, storefrontAccess: true };
    await s.ok("POST", "/metaobject-definitions", input, 201);
    const section = await client.createSection({ type: "section_newsletter_signup", handle: "signup", fields: [{ key: "heading", value: "Join the list" }] }, "section-create");
    assert.equal(section.status, 201);
    const block = await section.json();
    assert.equal((await client.updateSection(block.id, block.version, { fields: [{ key: "heading", value: "Get updates" }] }, "section-edit")).status, 200);
    const missing = await client.setSections(id, version + 1, [`gid://shopify/Metaobject/${block.legacyId}`], "sections-before-definition");
    assert.equal(missing.status, 400);
    await s.ok("POST", "/metafield-definitions", { ownerType: "PAGE", namespace: "archway", key: "sections", name: "Sections", type: "list.metaobject_reference", storefrontAccess: true }, 201);
    const assigned = await client.setSections(id, version + 1, [`gid://shopify/Metaobject/${block.legacyId}`], "sections-order");
    assert.equal(assigned.status, 200);
    assert.equal((await s.ok("GET", `/landing-pages/${id}`)).sections[0].fields.heading, "Get updates");
    const schemaRequests = await s.t_pool_rows("select action from base.cm__gov_requests where org_id=$1 and action in ('cm.metaobject_definition.create', 'cm.metafield_definition.create') and status='executed' order by action", [s.orgId]);
    assert.deepEqual(schemaRequests.map(r => r.action), ["cm.metafield_definition.create", "cm.metaobject_definition.create"]);
    const requests = await s.t_pool_rows("select distinct action from base.cm__gov_requests where org_id=$1 and requester_id=$2 and status='executed'", [s.orgId, agent.id]);
    assert.deepEqual(requests.map(r => r.action).sort(), ["cm.article.create", "cm.article.update", "cm.landing_page.set_sections", "cm.metaobject.create", "cm.metaobject.update", "cm.page.create", "cm.page.update"]);
  });

  test("agent writes report pending approval, version conflicts, invalid fields and shop mismatch", async () => {
    const staff = await createKey(s.db, { orgId: s.orgId, kind: "person", role: "staff", display: "Publisher" });
    const agent = await createKey(s.db, { orgId: s.orgId, kind: "agent", onBehalfOf: staff.id, display: "Studio" });
    const options = { origin: "http://engine.test", agentKey: agent.key, fetch: async (input: RequestInfo | URL, init?: RequestInit) => s.app.request(new Request(input, init)) };
    const client = createStudioPublisher({ ...options, orgId: s.orgId });
    const pageInput = { title: "Publication test", handle: "publication-test", isPublished: true };
    const page = await (await client.createPage(pageInput, "publication")).json();
    const pending = await client.updatePage(page.id, page.version, { isPublished: false }, "hide");
    assert.equal(pending.status, 202);
    assert.equal((await pending.json()).status, "pending_approval");
    assert.equal((await s.ok("GET", `/pages/${page.id}`)).isPublished, true);
    const stale = await client.updatePage(page.id, page.version + 1, { title: "Stale" }, "stale");
    assert.equal(stale.status, 409);
    const unconfigured = await client.createSection({ type: "section_hero", handle: "hero", fields: [{ key: "heading", value: "Hero" }] }, "unconfigured");
    assert.equal(unconfigured.status, 400);
    const names = (await s.ok("GET", "/metaobject-definitions")).definitions.map((d: { type: string }) => d.type);
    assert.ok(!names.includes("section_hero"));
    const definition = SECTION_DEFINITIONS.find(d => d.type === "section_featured_collection")!;
    await s.ok("POST", "/metaobject-definitions", { ...definition, storefrontAccess: true }, 201);
    const invalid = await client.createSection({ type: "section_featured_collection", handle: "invalid", fields: [] }, "invalid");
    assert.equal(invalid.status, 400);
    const [error] = (await invalid.json()).userErrors;
    assert.deepEqual(error.field, ["fields", "heading"]);
    assert.ok(error.message && error.code);
    const otherShop = createStudioPublisher({ ...options, orgId: randomUUID() });
    assert.equal((await otherShop.createPage(pageInput, "other")).status, 401);
  });

});
