// Sections and landing pages through the real app: the definitions and demo page seed, the Storefront API reads them as plain metaobjects,
// the ordered sections validate, publishing and unpublishing hide and show them, and every write is a governed action.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { ACTIONS } from "../../governance/actions.ts";
import { buildExecutors } from "../../governance/executors.ts";
import { createKey } from "../../governance/keys.ts";
import { DEFAULT_RULES } from "../../governance/policy.ts";
import { mockShop } from "../test-support.ts";
import type { MockShop } from "../test-support.ts";
import { SECTION_DEFINITIONS, SECTION_TYPES } from "./definitions.ts";
import { seedSections } from "./seed.ts";

const NEW_ACTIONS = ["cm.content.publish", "cm.content.unpublish", "cm.landing_page.set_sections"] as const;

describe("section and landing page actions are governed", () => {
  test("registered, no money, with a level and an executor", () => {
    const executors = buildExecutors({});
    for (const name of NEW_ACTIONS) {
      assert.equal(ACTIONS[name].movesMoney, false);
      assert.equal(typeof executors[name], "function", name);
    }
    assert.equal(DEFAULT_RULES["cm.content.publish"].level, 2);
    assert.equal(DEFAULT_RULES["cm.landing_page.set_sections"].level, 2);
    assert.equal(DEFAULT_RULES["cm.content.unpublish"].level, 1);
  });
});

describe("sections and landing pages", () => {
  let s: MockShop;
  let page: { id: string; version: number };
  before(async () => {
    s = await mockShop("sections");
    assert.deepEqual(await seedSections(s.db, s.orgId), { seeded: true, pageHandle: "demo-landing" });
    const row = await s.one<{ id: string; version: number }>("select id, version from base.cm__pages where org_id = $1 and handle = 'demo-landing'", [s.orgId]);
    page = row;
  });
  after(async () => { await s.dropAll(); });

  const landing = () => s.admin("GET", `/landing-pages/${page.id}`);

  test("seeding twice changes nothing; the section types and the FAQ item exist as metaobject definitions", async () => {
    assert.deepEqual(await seedSections(s.db, s.orgId), { seeded: false });
    const { json } = await s.admin("GET", "/metaobject-definitions");
    const types = json.definitions.map((d: { type: string }) => d.type);
    for (const d of SECTION_DEFINITIONS) assert.ok(types.includes(d.type), d.type);
    assert.deepEqual([...SECTION_TYPES].sort(), ["section_hero", "section_rich_text", "section_image_with_text", "section_featured_collection", "section_product_grid", "section_collection_list", "section_testimonials", "section_faq", "section_newsletter_signup"].sort());
  });

  test("picker searches return only the requested kind and page, and resolve a selected value directly", async () => {
    const first = await s.ok("GET", "/section-references?kind=faqItems&limit=1");
    assert.equal(first.items.length, 1);
    assert.ok(first.next);
    const second = await s.ok("GET", `/section-references?kind=faqItems&limit=1&after=${first.next}`);
    assert.equal(second.items.length, 1);
    assert.equal(second.next, null);
    assert.notEqual(first.items[0].gid, second.items[0].gid);
    const search = await s.ok("GET", "/section-references?kind=faqItems&q=return");
    assert.deepEqual(search.items.map((i: { title: string }) => i.title), ["Can I return an order?"]);
    await s.ok("POST", "/metaobjects", { type: "faq_item", handle: "unassigned", fields: { question: "Unassigned question", answer: "Answer" } }, 201);
    const previous = await s.ok("POST", "/pages", { title: "Before the demo", templateSuffix: "landing" }, 201);
    const next = await s.ok("POST", "/pages", { title: "Following the demo", templateSuffix: "landing" }, 201);
    const selected = await s.ok("GET", `/landing-pages/${page.id}?references=selected`);
    assert.equal(selected.previous, previous.id);
    assert.equal(selected.next, next.id);
    assert.deepEqual(selected.references.faqItems, [...first.items, ...second.items]);
    const sectionSearch = await s.ok("GET", "/section-references?kind=sections&q=Questions");
    assert.equal(sectionSearch.items.length, 1);
    assert.equal(sectionSearch.items[0].section.type, "section_faq");
  });

  test("the original references response remains complete while the picker defaults to a single page", async () => {
    for (let i = 0; i < 21; i++) {
      await s.ok("POST", "/metaobjects", { type: "faq_item", handle: `sizing-${i}`, fields: { question: `Sizing FAQ ${i}`, answer: "See the size guide." } }, 201);
    }
    const legacy = await s.ok("GET", "/section-references");
    assert.equal(legacy.faqItems.filter((item: { title: string }) => item.title.startsWith("Sizing FAQ")).length, 21);
    const first = await s.ok("GET", "/section-references?kind=faqItems&q=Sizing");
    assert.equal(first.items.length, 20);
    const last = await s.ok("GET", `/section-references?kind=faqItems&q=Sizing&after=${first.next}`);
    assert.equal(last.items.length, 1);
    assert.equal(last.next, null);
  });

  test("the editor gets named relation choices and rejects invalid section settings", async () => {
    const choices = await s.ok("GET", "/section-references");
    assert.ok(choices.faqItems.some((i: { title: string }) => i.title === "Can I return an order?"));
    const hero = (await landing()).json.sections[0];
    const cases = [
      { type: "section_faq", fields: { heading: "FAQ", items: JSON.stringify([hero.gid]) } },
      { type: "section_testimonials", fields: { heading: "Reviews", quotes: "[]" } },
      { type: "section_image_with_text", fields: { heading: "Story", image: choices.files[0].gid, image_position: "above" } },
      { type: "section_product_grid", fields: { heading: "Items", products: JSON.stringify([choices.products[0].gid]), columns: "-1" } },
      { type: "section_featured_collection", fields: { heading: "Collection", collection: choices.products[0].gid } },
    ];
    for (const input of cases) {
      const result = await s.admin("POST", "/metaobjects", input);
      assert.equal(result.status, 400);
      assert.ok(result.json.userErrors?.length);
    }
    const empty = await s.ok("POST", "/pages", { handle: "empty-landing", title: "Empty landing", templateSuffix: "landing" }, 201);
    const before = await s.topics();
    const cleared = await s.ok("PUT", `/landing-pages/${empty.id}/sections`, { sections: [], expectedVersion: empty.version });
    assert.equal(cleared.version, empty.version);
    assert.deepEqual(await s.topics(), before);
    assert.ok((await s.ok("GET", "/landing-pages")).pages.some((p: { id: string }) => p.id === empty.id));
  });

  test("the demo landing page lists six sections in order", async () => {
    const { status, json } = await landing();
    assert.equal(status, 200);
    assert.deepEqual(json.sections.map((x: { type: string }) => x.type), [
      "section_hero", "section_product_grid", "section_collection_list", "section_rich_text", "section_image_with_text", "section_faq",
    ]);
  });

  test("the Storefront API serves the page and its sections as ordinary metaobject references", async () => {
    const r = await s.gql(`{ page(handle: "demo-landing") { title sections: metafield(namespace: "archway", key: "sections") { type references(first: 10) { nodes { ... on Metaobject { type handle fields { key value } } } } } } }`);
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    assert.equal(r.data.page.title, "Demo landing page");
    assert.equal(r.data.page.sections.type, "list.metaobject_reference");
    const nodes = r.data.page.sections.references.nodes;
    assert.deepEqual(nodes.map((n: { type: string }) => n.type), ["section_hero", "section_product_grid", "section_collection_list", "section_rich_text", "section_image_with_text", "section_faq"]);
    assert.equal(nodes[0].fields.find((f: { key: string }) => f.key === "heading").value, "Meet the collection");
    const byType = await s.gql(`{ metaobjects(type: "section_hero", first: 5) { nodes { handle } } }`);
    assert.deepEqual(byType.data.metaobjects.nodes.map((n: { handle: string }) => n.handle), ["demo-hero"]);
  });

  test("set sections: a reorder is kept, a repeat, a missing entry and a non-section are refused", async () => {
    const { json: before } = await landing();
    const gids: string[] = before.sections.map((x: { gid: string }) => x.gid);
    const reversed = [...gids].reverse();
    const ok = await s.admin("PUT", `/landing-pages/${page.id}/sections`, { expectedVersion: before.version, sections: reversed });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.deepEqual((await landing()).json.sections.map((x: { gid: string }) => x.gid), reversed);
    const v = ok.json.version ?? (await landing()).json.version;

    const faqItem = (await s.admin("GET", "/metaobjects?type=faq_item")).json.metaobjects[0];
    const asGid = (m: { legacyId: number }) => `gid://shopify/Metaobject/${m.legacyId}`;
    for (const [sections, fragment] of [
      [[gids[0], gids[0]], "twice"], [["gid://shopify/Metaobject/999999999"], "does not exist"], [[asGid(faqItem)], "not a section"], [["gid://shopify/Product/1"], "Metaobject gid"],
    ] as const) {
      const res = await s.admin("PUT", `/landing-pages/${page.id}/sections`, { expectedVersion: v, sections });
      assert.equal(res.status, 400, JSON.stringify(res.json));
      assert.match(res.json.error, new RegExp(fragment));
    }
    assert.equal((await s.admin("PUT", `/landing-pages/${page.id}/sections`, { expectedVersion: 1, sections: gids })).status, 409, "a stale version is a conflict");
    const restored = await s.admin("PUT", `/landing-pages/${page.id}/sections`, { expectedVersion: v, sections: gids });
    assert.equal(restored.status, 200);
    page.version = (await landing()).json.version;
  });

  test("unpublish hides the page from the Storefront API, publish brings it back, and a repeat writes nothing", async () => {
    const topicsBefore = (await s.topics()).length;
    const off = await s.admin("POST", `/pages/${page.id}/unpublish`, { expectedVersion: page.version });
    assert.equal(off.status, 200, JSON.stringify(off.json));
    assert.equal(off.json.status, "draft");
    assert.equal((await s.gql(`{ page(handle: "demo-landing") { title } }`)).data.page, null);
    assert.equal((await s.topics()).length, topicsBefore + 1);
    assert.equal((await s.topics()).at(-1), "pages/update");

    const again = await s.admin("POST", `/pages/${page.id}/unpublish`, { expectedVersion: off.json.version });
    assert.equal(again.status, 200);
    assert.equal(again.json.version, off.json.version);
    assert.equal((await s.topics()).length, topicsBefore + 1, "no event for a no-op");

    const stale = await s.admin("POST", `/pages/${page.id}/publish`, { expectedVersion: page.version });
    assert.equal(stale.status, 409);
    const on = await s.admin("POST", `/pages/${page.id}/publish`, { expectedVersion: off.json.version });
    assert.equal(on.status, 200);
    assert.equal((await s.gql(`{ page(handle: "demo-landing") { title } }`)).data.page.title, "Demo landing page");
    page.version = on.json.version;
  });

  test("unpublishing a section hides it from the page's references and queues metaobjects/update", async () => {
    const hero = (await landing()).json.sections[0];
    const before = (await s.topics()).length;
    const off = await s.admin("POST", `/sections/${hero.id}/unpublish`, { expectedVersion: (await s.admin("GET", "/metaobjects?type=section_hero")).json.metaobjects[0].version });
    assert.equal(off.status, 200, JSON.stringify(off.json));
    assert.equal((await s.topics()).slice(before).join(), "metaobjects/update");
    const r = await s.gql(`{ page(handle: "demo-landing") { sections: metafield(namespace: "archway", key: "sections") { references(first: 10) { nodes { ... on Metaobject { type } } } } } }`);
    assert.ok(!r.data.page.sections.references.nodes.some((n: { type: string }) => n.type === "section_hero"));
    const on = await s.admin("POST", `/sections/${hero.id}/publish`, { expectedVersion: off.json.version });
    assert.equal(on.status, 200);
    assert.equal(on.json.status, "published");
  });

  test("a FAQ item is not a section, and the content list shows pages and sections with their status", async () => {
    const faqItem = (await s.admin("GET", "/metaobjects?type=faq_item")).json.metaobjects[0];
    assert.equal((await s.admin("POST", `/sections/${faqItem.id}/publish`, { expectedVersion: faqItem.version })).status, 400);
    const list = (await s.admin("GET", "/content?kind=section&status=published")).json.items;
    assert.equal(list.length, 6);
    assert.equal((await s.admin("GET", "/content?kind=article")).status, 400);
  });

  test("an agent's unpublish (level 1) waits for a person and changes nothing; its set-sections (level 2) runs", async () => {
    const staff = await createKey(s.db, { orgId: s.orgId, kind: "person", role: "staff", display: "Staff" });
    const agent = (await createKey(s.db, { orgId: s.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
    const asAgent = (method: string, path: string, body: unknown) => s.app.request(`/admin/v1/orgs/${s.orgId}${path}`, {
      method, headers: { authorization: `Bearer ${agent}`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const res = await asAgent("POST", `/pages/${page.id}/unpublish`, { expectedVersion: page.version });
    assert.equal(res.status, 202);
    assert.equal((await s.gql(`{ page(handle: "demo-landing") { title } }`)).data.page.title, "Demo landing page");
    const cur = (await landing()).json;
    const hero = cur.sections.find((s: { type: string }) => s.type === "section_hero");
    const full = (await s.ok("GET", "/metaobjects?type=section_hero")).metaobjects[0];
    const draft = { capabilities: { publishable: { status: "DRAFT" } } };
    assert.equal((await asAgent("PATCH", `/metaobjects/${hero.id}`, { ...draft, expectedVersion: full.version })).status, 202);
    assert.equal((await asAgent("PUT", "/metaobjects", { ...draft, type: hero.type, handle: hero.handle })).status, 202);
    assert.equal((await s.ok("GET", "/metaobjects?type=section_hero")).metaobjects[0].status, "active");
    const run = await asAgent("PUT", `/landing-pages/${page.id}/sections`, { expectedVersion: cur.version, sections: cur.sections.map((x: { gid: string }) => x.gid) });
    assert.equal(run.status, 200);
    const gov = await s.t_pool_rows("select action, status from base.cm__gov_requests where org_id = $1 and (action like 'cm.content.%' or action = 'cm.landing_page.set_sections') order by created_at", [s.orgId]);
    assert.ok(gov.some((g) => g.action === "cm.content.unpublish" && g.status !== "executed"));
    assert.ok(gov.some((g) => g.action === "cm.landing_page.set_sections" && g.status === "executed"));
  });
});
