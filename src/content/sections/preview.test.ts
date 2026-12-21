import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { mockShop } from "../test-support.ts";
import { seedSections } from "./seed.ts";

test("a draft landing preview is scoped to the page and shop, expires, and stays out of the ledger", async () => {
  const s = await mockShop("preview");
  try {
    await seedSections(s.db, s.orgId);
    const page = (await s.ok("GET", "/pages?handle=demo-landing")).page;
    const landing = await s.ok("GET", `/landing-pages/${page.id}`);
    await s.ok("POST", `/pages/${page.id}/unpublish`, { expectedVersion: landing.version });
    const section = (await s.ok("GET", "/metaobjects?type=section_hero")).metaobjects[0];
    await s.ok("POST", `/sections/${section.id}/unpublish`, { expectedVersion: section.version });

    const grant = await s.admin("POST", "/content/preview", { kind: "page", id: page.id });
    assert.equal(grant.status, 201);
    const { token, path } = grant.json;
    assert.ok(typeof token === "string");
    const response = await s.app.request(path);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    const content = await response.json();
    assert.equal(content.title, page.title);
    assert.equal(content.sections[0].fields.heading, "Meet the collection");
    assert.equal((await s.gql('{page(handle:"demo-landing"){title}}')).data.page, null);
    assert.equal((await s.app.request(path.replace(s.orgId, randomUUID()))).status, 404);
    const blog = await s.ok("POST", "/blogs", { title: "Private blog", isPublished: false }, 201);
    const article = await s.ok("POST", "/articles", { title: "Private post", blogId: blog.id, body: "Private body", isPublished: false }, 201);
    const draft = await s.admin("POST", "/content/preview", { kind: "article", id: article.id });
    assert.equal(draft.status, 201);
    const articlePreview = await (await s.app.request(draft.json.path)).json();
    assert.deepEqual([articlePreview.kind, articlePreview.body], ["article", "Private body"]);
    const blogGrant = await s.ok("POST", "/content/preview", { kind: "blog", id: blog.id }, 201);
    assert.deepEqual((await (await s.app.request(blogGrant.path)).json()).articles, []);
    const sectionGrant = await s.ok("POST", "/content/preview", { kind: "section", id: section.id }, 201);
    assert.equal((await (await s.app.request(sectionGrant.path)).json()).fields.heading, "Meet the collection");
    const stored = await s.one("select outcome from base.cm__gov_requests where org_id=$1 and action='cm.content.preview'", [s.orgId]);
    assert.ok(!JSON.stringify(stored).includes(token));
    assert.ok((await s.topics()).includes("content/preview"));
    await s.pool.query("update base.cm__content_previews set expires_at = now() where org_id=$1", [s.orgId]);
    assert.equal((await s.app.request(path)).status, 404);
  } finally { await s.dropAll(); }
});
