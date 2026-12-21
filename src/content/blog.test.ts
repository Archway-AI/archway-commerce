// Blogs, articles and shop policies are governed writes (cm.blog.create, cm.article.create, cm.policy.set) and the Storefront API reads them back.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { ACTIONS } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { mockShop } from "./test-support.ts";
import type { MockShop } from "./test-support.ts";

describe("blogs, articles and policies", () => {
  test("each is a registered action with an executor; a policy needs a person, content does not", () => {
    const executors = buildExecutors({});
    for (const name of ["cm.blog.create", "cm.article.create", "cm.policy.set"] as const) {
      assert.equal(ACTIONS[name].movesMoney, false, name);
      assert.equal(typeof executors[name], "function", name);
    }
    assert.equal(DEFAULT_RULES["cm.blog.create"].level, 2);
    assert.equal(DEFAULT_RULES["cm.article.create"].level, 2);
    assert.equal(DEFAULT_RULES["cm.policy.set"].level, 1);
  });

  describe("through the real app", () => {
    let s: MockShop;
    before(async () => { s = await mockShop("blog"); });
    after(async () => { await s.dropAll(); });

    test("a blog and an article are created and read back through the Storefront API", async () => {
      const blog = await s.ok("POST", "/blogs", { title: "Journal", handle: "pilot-journal" }, 201);
      const article = await s.ok("POST", "/articles", {
        blogId: blog.id, title: "Hello", handle: "hello", body: "<p>First post.</p>", summary: "First", author: { name: "Ada" },
        image: { url: "https://example.com/a.jpg", altText: "A" }, publishDate: "2026-12-01T10:00:00Z",
      }, 201);
      assert.ok(article.id);
      const { data } = await s.gql(`{ blog(handle: "pilot-journal") { title articleByHandle(handle: "hello") { title contentHtml excerpt authorV2 { name } publishedAt image { url altText } } } }`);
      assert.equal(data.blog.title, "Journal");
      assert.equal(data.blog.articleByHandle.title, "Hello");
      assert.equal(data.blog.articleByHandle.authorV2.name, "Ada");
      assert.equal(data.blog.articleByHandle.contentHtml, "<p>First post.</p>");
      assert.equal(data.blog.articleByHandle.publishedAt, "2026-12-01T10:00:00Z");
    });

    test("an article in a blog that is not there, or with a bad date, is refused", async () => {
      const gone = await s.admin("POST", "/articles", { blogId: "00000000-0000-4000-8000-0000000000aa", title: "X" });
      assert.equal(gone.status, 404);
      const bad = await s.admin("POST", "/articles", { blogId: "00000000-0000-4000-8000-0000000000aa", title: "X", publishDate: "nope" });
      assert.equal(bad.status, 400);
    });

    test("an editor schedules, revises, publishes and deletes an article with redirects", async () => {
      const blog = await s.ok("POST", "/blogs", { title: "Recipes" }, 201);
      const article = await s.ok("POST", "/articles", { blogId: blog.id, title: "Jam", tags: ["fruit"], isPublished: false }, 201);
      const path = `/articles/${article.id}`;
      const scheduled = await s.ok("PATCH", path, {
        expectedVersion: 1, handle: "berry-jam", redirectNewHandle: true, tags: ["seasonal", "fruit"], publishDate: "2099-01-02T00:00:00Z",
        author: { name: "Lin" }, body: "<p>Berries</p>", summary: "Preserves", image: { url: "https://example.test/jam.png", altText: "Jam" },
        seo: { title: "Recipe", description: "Winter jam" },
      });
      const detail = await s.ok("GET", path);
      assert.equal(detail.isPublished, false);
      assert.equal(detail.publishedAt, "2099-01-02T00:00:00.000Z");
      assert.deepEqual([detail.tags, detail.author.name, detail.summary, detail.body, detail.seo.description, detail.image.altText],
        [["seasonal", "fruit"], "Lin", "Preserves", "<p>Berries</p>", "Winter jam", "Jam"]);
      assert.equal((await s.admin("PATCH", path, { expectedVersion: 1, title: "Stale" })).status, 409);
      const bad = await s.admin("PATCH", path, { expectedVersion: scheduled.version, tags: [5] });
      assert.deepEqual(bad.json.userErrors[0].field, ["tags", "0"]);
      const live = await s.ok("POST", path + "/publish", { expectedVersion: scheduled.version });
      assert.equal((await s.ok("GET", path)).isPublished, true);
      const draft = await s.ok("POST", path + "/unpublish", { expectedVersion: live.version });
      assert.equal((await s.ok("GET", path)).publishedAt, null);
      await s.ok("DELETE", path, { expectedVersion: draft.version, redirectTo: "/blogs/recipes" });
      assert.equal((await s.admin("GET", path)).status, 404);
      const redirects = (await s.ok("GET", "/redirects")).redirects;
      assert.ok(redirects.some((r: {path: string; target: string}) => r.path === "/blogs/recipes/jam" && r.target === "/blogs/recipes/berry-jam"));
      assert.ok(redirects.some((r: {path: string; target: string}) => r.path === "/blogs/recipes/berry-jam" && r.target === "/blogs/recipes"));
      for (const topic of ["articles/update", "articles/delete", "redirects/create"]) assert.ok((await s.topics()).includes(topic), topic);
    });

    test("deleting a blog removes its articles and queues their delete events", async () => {
      const blog = await s.ok("POST", "/blogs", { title: "Weekly" }, 201);
      const art = await s.ok("POST", "/articles", { blogId: blog.id, title: "News" }, 201);
      const path = `/blogs/${blog.id}`;
      const renamed = await s.ok("PATCH", path, { expectedVersion: 1, handle: "dispatch", redirectNewHandle: true, redirectArticles: true });
      const draft = await s.ok("POST", path + "/unpublish", { expectedVersion: renamed.version });
      assert.equal((await s.ok("GET", path)).isPublished, false);
      const live = await s.ok("POST", path + "/publish", { expectedVersion: draft.version });
      const prior = (await s.topics()).filter((topic) => topic === "articles/delete").length;
      await s.ok("DELETE", path, { expectedVersion: live.version });
      assert.equal((await s.admin("GET", `/articles/${art.id}`)).status, 404);
      assert.equal((await s.topics()).filter((topic) => topic === "articles/delete").length, prior + 1);
      const redirects = (await s.ok("GET", "/redirects")).redirects;
      assert.ok(redirects.some((r: {path: string; target: string}) => r.path === "/blogs/weekly/news" && r.target === "/blogs/dispatch/news"));
    });

    test("a merchant creates a draft page, edits its body and template, publishes, and deletes it", async () => {
      const page = await s.ok("POST", "/pages", { title: "Size guide", body: "<p>Sizes</p>", templateSuffix: "guide", isPublished: false }, 201);
      const path = `/pages/${page.id}`;
      const draft = await s.ok("GET", path);
      assert.deepEqual([draft.handle, draft.body, draft.templateSuffix, draft.isPublished], ["size-guide", "<p>Sizes</p>", "guide", false]);
      const changed = await s.ok("PATCH", path, { expectedVersion: 1, body: "Metric", seo: { title: "Guide" }, templateSuffix: null });
      const live = await s.ok("POST", path + "/publish", { expectedVersion: changed.version });
      const detail = await s.ok("GET", path);
      assert.deepEqual([detail.body, detail.templateSuffix, detail.isPublished, detail.seo.title], ["Metric", null, true, "Guide"]);
      await s.ok("DELETE", path, { expectedVersion: live.version });
      assert.equal((await s.admin("GET", path)).status, 404);
      assert.ok((await s.topics()).includes("pages/delete"));
    });

    test("a policy is set, replaced, and a second identical set changes nothing", async () => {
      const first = await s.ok("PUT", "/policies", { type: "REFUND_POLICY", body: "<p>30 days.</p>" });
      assert.equal(first.unchanged, false);
      const before = await s.t_pool_rows("select count(*)::int as n from base.cm__outbox where org_id = $1 and topic = 'shop/update'", [s.orgId]);
      const again = await s.ok("PUT", "/policies", { type: "REFUND_POLICY", body: "<p>30 days.</p>" });
      assert.equal(again.unchanged, true);
      const after = await s.t_pool_rows("select count(*)::int as n from base.cm__outbox where org_id = $1 and topic = 'shop/update'", [s.orgId]);
      assert.equal(after[0].n, before[0].n);
      await s.ok("PUT", "/policies", { type: "REFUND_POLICY", body: "<p>60 days.</p>" });
      const { data } = await s.gql(`{ shop { refundPolicy { body title } } }`);
      assert.equal(data.shop.refundPolicy.body, "<p>60 days.</p>");
      const bad = await s.admin("PUT", "/policies", { type: "NOPE", body: "x" });
      assert.equal(bad.status, 400);
    });

    test("a blog, a page and a collection are found by handle, and a handle that is not there answers null", async () => {
      const blog = await s.ok("POST", "/blogs", { title: "Lookup", handle: "lookup-blog" }, 201);
      await s.ok("POST", "/articles", { blogId: blog.id, title: "One", handle: "one", body: "<p>x</p>" }, 201);
      const found = await s.ok("GET", "/blogs?handle=lookup-blog");
      assert.deepEqual([found.blog.id, found.blog.handle, found.blog.articles.map((a: { handle: string }) => a.handle)], [blog.id, "lookup-blog", ["one"]]);
      assert.match(found.blog.gid, /^gid:\/\/shopify\/Blog\/\d+$/);
      assert.equal((await s.ok("GET", "/blogs?handle=Lookup-Blog")).blog.id, blog.id, "the handle is compared in lower case");
      for (const path of ["blogs", "pages", "collections"]) assert.equal((await s.ok("GET", `/${path}?handle=no-such-handle`))[path.slice(0, -1)], null, path);
      const page = await s.ok("POST", "/pages", { title: "Lookup page", handle: "lookup-page", bodyHtml: "<p>y</p>" }, 201);
      assert.equal((await s.ok("GET", "/pages?handle=lookup-page")).page.id, page.id);
      const collection = await s.ok("POST", "/collections", { title: "Lookup collection", handle: "lookup-collection" }, 201);
      const byHandle = (await s.ok("GET", "/collections?handle=lookup-collection")).collection;
      assert.deepEqual([byHandle.id, byHandle.version, byHandle.ruleSet], [collection.id, collection.version, null]);
      const noHandle = await s.admin("GET", "/blogs");
      assert.equal(noHandle.status, 200);
      assert.ok(noHandle.json.blogs.some((row: { id: string }) => row.id === blog.id));
    });
  });
});
