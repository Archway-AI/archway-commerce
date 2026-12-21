import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { mockShop, type MockShop } from "../content/test-support.ts";
import { articles, blogs, pages } from "../db/schema.ts";
import { seedShop } from "../checkout/test-support.ts";

describe("editorial content on the Storefront API", () => {
  let s: MockShop;
  before(async () => {
    s = await mockShop("editorialsf");
    const orgId = s.orgId;
    const blogId = randomUUID();
    const publishedAt = new Date("2001-01-01T00:00:00Z");
    await s.db.insert(blogs).values({ orgId, id: blogId, legacyId: 61n, handle: "field-notes", title: "Field Notes" });
    await s.db.insert(articles).values([
      { orgId, id: randomUUID(), blogId, legacyId: 62n, title: "Summer notes", handle: "summer", publishedAt,
        authorName: "Li Yen", tags: ["Summer Days", "Field"], excerpt: "<p>A <b>short</b> note.</p>",
        imageUrl: "https://example.test/field.jpg", imageAlt: "The field", imageWidth: 800, imageHeight: 600,
        seoTitle: "Summer in the field", seoDescription: "A seasonal journal" },
      { orgId, id: randomUUID(), blogId, legacyId: 63n, title: "Winter notes", handle: "winter", tags: ["Field"], publishedAt },
      { orgId, id: randomUUID(), blogId, legacyId: 64n, title: "Draft notes", handle: "draft", tags: ["Summer Days"], publishedAt: null },
    ]);
    const other = await seedShop(s.db);
    const otherBlog = randomUUID();
    await s.db.insert(blogs).values({ orgId: other.orgId, id: otherBlog, legacyId: 61n, handle: "field-notes", title: "Another blog" });
    await s.db.insert(articles).values({ orgId: other.orgId, id: randomUUID(), blogId: otherBlog, legacyId: 62n,
      title: "Another shop", handle: "summer", tags: ["Summer Days"], publishedAt });
    await s.db.insert(pages).values({ orgId, id: randomUUID(), legacyId: 65n, handle: "hidden-itinerary", title: "Hidden itinerary", published: false });
  });
  after(async () => { await s?.dropAll(); });

  test("tag filters apply across blogs and in a single blog before pagination", async () => {
    const result = await s.gql(`query($tag: String!) {
      articles(first: 1, query: $tag) { nodes { title } pageInfo { hasNextPage } }
      blog(handle: "field-notes") {
        articles(first: 10, query: $tag) { nodes { title } }
        winter: articles(first: 10, query: "tag:field tag_not:'summer days'") { nodes { title } }
      }
    }`, { tag: 'tag:"summer days"' });
    assert.equal(result.errors, undefined);
    assert.deepEqual(result.data.articles, { nodes: [{ title: "Summer notes" }], pageInfo: { hasNextPage: false } });
    assert.deepEqual(result.data.blog.articles.nodes, [{ title: "Summer notes" }]);
    assert.deepEqual(result.data.blog.winter.nodes, [{ title: "Winter notes" }]);
  });

  test("page searches honor grouping, OR precedence and both negation modifiers", async () => {
    const handles = ["atlas-north", "atlas-south", "atlas-east"];
    await s.db.insert(pages).values(handles.map((handle, i) => ({
      orgId: s.orgId, id: randomUUID(), legacyId: BigInt(120 + i), handle, title: handle, published: true,
    })));
    const search = async (query: string) => {
      const result = await s.gql(`query($q: String!) {
        pages(first: 20, query: $q, sortKey: ID) { nodes { handle } }
      }`, { q: query });
      assert.equal(result.errors, undefined);
      return result.data.pages.nodes.map((node: { handle: string }) => node.handle);
    };
    const either = "handle:atlas-north OR handle:atlas-south";
    assert.deepEqual(await search(either), handles.slice(0, 2));
    assert.deepEqual(await search(`(${either})`), handles.slice(0, 2));
    assert.deepEqual(await search(`${either} -handle:atlas-north`), ["atlas-south"]);
    assert.deepEqual(await search(`(${either}) NOT handle:atlas-north`), ["atlas-south"]);
    assert.deepEqual(await search(`handle:atlas* NOT ((${either}))`), ["atlas-east"]);
    assert.deepEqual(await search(`handle:atlas* -(${either})`), ["atlas-east"]);
  });

  test("article and blog fields return stored editorial metadata", async () => {
    const r = await s.gql(`{ article(id:"gid://shopify/Article/62") {
      title tags excerpt excerptHtml authorV2 { name } seo { title description }
      image { url width height altText } onlineStoreUrl blog { title onlineStoreUrl }
    } }`);
    assert.equal(r.errors, undefined);
    const a = r.data.article;
    assert.deepEqual(a.seo, { title: "Summer in the field", description: "A seasonal journal" });
    assert.deepEqual(a.tags, ["Field", "Summer Days"]);
    assert.deepEqual(a.image, { url: "https://example.test/field.jpg", width: 800, height: 600, altText: "The field" });
    assert.deepEqual([a.excerpt, a.excerptHtml, a.authorV2.name], ["A short note.", "<p>A <b>short</b> note.</p>", "Li Yen"]);
    assert.equal(new URL(a.onlineStoreUrl).pathname, "/blogs/field-notes/summer");
    assert.equal(new URL(a.blog.onlineStoreUrl).pathname, "/blogs/field-notes");
  });

  test("search results carry tracking parameters and direct article lookups omit them", async () => {
    const r = await s.gql(`{ article(id: "gid://shopify/Article/62") { trackingParameters }
      search(first: 5, types: [ARTICLE], query: "Summer notes") { nodes { ... on Article { trackingParameters } } }
      predictiveSearch(types: [ARTICLE], query: "Summer notes") { articles { trackingParameters } }
    }`);
    assert.equal(r.errors, undefined);
    assert.equal(r.data.article.trackingParameters, null);
    const tracked = new URLSearchParams(r.data.search.nodes[0].trackingParameters);
    assert.equal(tracked.get("_pos"), "1");
    assert.ok(tracked.get("_sid"));
    assert.equal(tracked.get("_ss"), "r");
    assert.equal(new URLSearchParams(r.data.predictiveSearch.articles[0].trackingParameters).get("_psq"), "Summer notes");
  });

  test("relevance ranks matching titles above body-only matches, before cursor pagination", async () => {
    const orgId = s.orgId, weak = randomUUID(), strong = randomUUID();
    await s.db.insert(blogs).values([
      { orgId, id: weak, legacyId: 90n, title: "Journal", handle: "meridian-archive" },
      { orgId, id: strong, legacyId: 91n, title: "Meridian", handle: "expeditions" },
    ]);
    await s.db.insert(articles).values([
      { orgId, id: randomUUID(), blogId: strong, legacyId: 92n, title: "Chart", handle: "chart", contentHtml: "<p>Meridian</p>", publishedAt: new Date() },
      { orgId, id: randomUUID(), blogId: strong, legacyId: 93n, title: "Meridian", handle: "journey", publishedAt: new Date() },
    ]);
    const selection = `query($after:String) {
      blogs(first:2, query:"meridian", sortKey:RELEVANCE) { nodes { title } }
      articles(first:1, after:$after, query:"meridian", sortKey:RELEVANCE) { nodes { title } pageInfo { endCursor } }
      blog(handle:"expeditions") { authors { name } articles(first:2, query:"meridian", sortKey:RELEVANCE, reverse:true) { nodes { title } } }
      article(id:"gid://shopify/Article/93") { authorV2 { name } comments(first:1) { nodes { id } } }
    }`;
    const r = await s.gql(selection);
    assert.equal(r.errors, undefined);
    assert.deepEqual(r.data.blogs.nodes, [{ title: "Meridian" }, { title: "Journal" }]);
    assert.deepEqual(r.data.articles.nodes, [{ title: "Meridian" }]);
    assert.deepEqual(r.data.blog, { authors: [], articles: { nodes: [{ title: "Chart" }, { title: "Meridian" }] } });
    assert.deepEqual(r.data.article, { authorV2: null, comments: { nodes: [] } });
    const second = await s.gql(selection, { after: r.data.articles.pageInfo.endCursor });
    assert.deepEqual(second.data.articles.nodes, [{ title: "Chart" }]);
  });

  test("draft and scheduled blogs keep all their articles off the storefront", async () => {
    for (const [id, publishedAt] of [[70n, null], [72n, new Date("2199-01-01")]] as const) {
      const blogId = randomUUID(), handle = `seasonal-${id}`;
      await s.db.insert(blogs).values({ orgId: s.orgId, id: blogId, legacyId: id, handle, title: "Seasonal archive", publishedAt });
      await s.db.insert(articles).values({ orgId: s.orgId, id: randomUUID(), blogId, legacyId: id + 1n, title: "Seasonal archive", handle: "archive", publishedAt: new Date("2000-01-01") });
      await s.ok("POST", "/menus", { handle, title: "Footer", items: [
        { title: "Blog", type: "BLOG", resourceId: `gid://shopify/Blog/${id}` },
        { title: "Article", type: "ARTICLE", resourceId: `gid://shopify/Article/${id + 1n}` },
      ] }, 201);
      const r = await s.gql(`query($handle: String!, $article: ID!) {
        blog(handle: $handle) { id } node(id: $article) { id }
        blogs(first: 10, query: "title:'Seasonal archive'") { nodes { handle } }
        articles(first: 10, query: "blog_title:'Seasonal archive'") { nodes { title } }
        search(first: 10, types: [ARTICLE], query:"Seasonal archive") { nodes { ... on Article { handle } } }
        menu(handle:$handle) { items { url resourceId resource { __typename } } }
      }`, { handle, article: `gid://shopify/Article/${id + 1n}` });
      assert.equal(r.errors, undefined);
      assert.deepEqual(r.data, { blog: null, node: null, blogs: { nodes: [] }, articles: { nodes: [] }, search: { nodes: [] },
        menu: { items: Array(2).fill({ url: null, resourceId: null, resource: null }) } });
    }
  });

  test("draft pages are absent from both search and direct lookup", async () => {
    const r = await s.gql(`{ search(first: 5, types: [PAGE], query: "Hidden itinerary") { nodes { ... on Page { handle } } }
      page(handle:"hidden-itinerary") { handle } }`);
    assert.equal(r.errors, undefined);
    assert.deepEqual(r.data, { search: { nodes: [] }, page: null });
  });
});
