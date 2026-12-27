import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { setMetafields } from "../content/data.ts";
import { withTx } from "../db/client.ts";
import { govRequests, metafields, pages } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, world, type Json, type World } from "../subscriptions/test-support.ts";

const errors = "userErrors { code message field }";
const page = "id title body bodySummary handle templateSuffix isPublished publishedAt defaultCursor";
const blog = "id title handle tags articlesCount { count precision }";
const article = "id title handle body summary author { name } image { url altText } tags blog { id title } isPublished publishedAt defaultCursor";
const createPage = `mutation($input: PageCreateInput!) { pageCreate(page:$input) { page { ${page} } ${errors} } }`;
const editPage = `mutation($id: ID!, $input: PageUpdateInput!) { pageUpdate(id:$id,page:$input) { page { ${page} } ${errors} } }`;
const createBlog = `mutation($input: BlogCreateInput!) { blogCreate(blog:$input) { blog { ${blog} } ${errors} } }`;
const createArticle = `mutation($input: ArticleCreateInput!) { articleCreate(article:$input) { article { ${article} } ${errors} } }`;
const editArticle = `mutation($id: ID!, $input: ArticleUpdateInput!) { articleUpdate(id:$id,article:$input) { article { ${article} } ${errors} } }`;

describe("Admin editorial content", () => {
  let w: World;
  let restore: () => void;
  before(async () => {
    restore = setLogSink(() => {});
    w = await world("agqleditorial", { adminBucketSize: 10000 });
  });
  after(async () => {
    restore();
    await w.t.drop();
  });

  async function post(query: string, variables: Json = {}, token = ADMIN_TOKEN, key?: string) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, ...(key ? { "idempotency-key": key } : {}) },
      body: JSON.stringify({ query, variables }),
    });
    const body = await response.json() as Json;
    assert.equal(response.status, 200, JSON.stringify(body.errors));
    return body;
  }
  async function gql(query: string, variables: Json = {}, token = ADMIN_TOKEN, key?: string) {
    const body = await post(query, variables, token, key);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  }

  test("a draft page stays private, publishes through governance and survives an update or delete retry", async () => {
    const input = { title: "Our mission", body: "<p>Explore</p><script>bad()</script>", templateSuffix: "about", isPublished: false };
    const made = (await gql(createPage, { input })).pageCreate;
    assert.deepEqual(made.userErrors, []);
    const { id, handle } = made.page;
    assert.equal(made.page.isPublished, false);
    assert.equal(made.page.templateSuffix, "about");
    assert.equal(made.page.body, "<p>Explore</p>");
    assert.equal(made.page.bodySummary, "Explore");
    const storefront = async () => (await w.storefront("query($handle:String!) { page(handle:$handle){ id title } }", { handle })).json.data.page;
    assert.equal(await storefront(), null);
    const edit = { id, input: { title: "Our story", isPublished: true } };
    const saved = (await gql(editPage, edit, ADMIN_TOKEN, "publish-story")).pageUpdate;
    assert.deepEqual(saved.userErrors, []);
    assert.deepEqual((await gql(editPage, edit, ADMIN_TOKEN, "publish-story")).pageUpdate, saved);
    assert.equal(saved.page.isPublished, true);
    assert.deepEqual(await storefront(), { id, title: "Our story" });
    const [request] = await w.t.db.select().from(govRequests).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.idempotencyKey, "publish-story")));
    assert.equal(request.action, "cm.content.publish");
    const [row] = await w.t.db.select().from(pages).where(and(eq(pages.orgId, w.shop.orgId), eq(pages.handle, handle)));
    assert.equal(row.version, 2);
    const read = await gql(`query($id:ID!){
      page(id:$id) { ${page} translations(locale:"fr") { key } }
      node(id:$id) { ...on Page { ${page} } }
      pages(first:2, query:"published_status:visible title:story", sortKey:PUBLISHED_AT) { nodes { id } }
      pagesCount(limit:0) { count precision }
    }`, { id });
    assert.deepEqual(read.page, { ...saved.page, translations: [] });
    assert.deepEqual(read.node, saved.page);
    assert.deepEqual(read.pages.nodes, [{ id }]);
    assert.deepEqual(read.pagesCount, { count: 0, precision: "AT_LEAST" });
    const remove = `mutation($id:ID!) { pageDelete(id:$id) { deletedPageId ${errors} } }`;
    for (let i = 0; i < 2; i++) {
      assert.deepEqual((await gql(remove, { id }, ADMIN_TOKEN, "delete-story")).pageDelete, { deletedPageId: id, userErrors: [] });
    }
    assert.equal(await storefront(), null);
  });

  test("blog articles use scoped search, stable cursors, publication, tags and authors across moves", async () => {
    const original = (await gql(createBlog, { input: { title: "Field notes" } })).blogCreate;
    assert.deepEqual(original.userErrors, []);
    const blogId = original.blog.id;
    const moved = (await gql(createBlog, { input: { title: "Updates" } })).blogCreate.blog;
    const input = { blogId, title: "First story", body: "<p>Notes</p>", author: { name: "Jen" }, tags: ["notes", "arc"],
      image: { url: "https://example.org/a.jpg", altText: "A mountain" }, summary: "<p>Summary</p>", isPublished: false };
    const first = (await gql(createArticle, { input })).articleCreate;
    assert.deepEqual(first.userErrors, []);
    const id = first.article.id;
    assert.equal(first.article.isPublished, false);
    assert.deepEqual(first.article.image, input.image);
    assert.equal(first.article.summary, input.summary);
    const second = (await gql(createArticle, { input: {
      blogId, title: "Second story", author: { name: "Ann" }, tags: ["notes"], publishDate: "2099-01-01T00:00:00Z",
    } })).articleCreate.article;
    assert.equal(second.isPublished, false);
    assert.equal(second.publishedAt, "2099-01-01T00:00:00Z");
    const read = await gql(`query($blog:ID!, $id:ID!, $after:String!, $query:String!) {
      article(id:$id) { ${article} }
      nodes(ids:[$blog,$id]) { ...on Article { title } ...on Blog { title } }
      blog(id:$blog) { ${blog} articles(first:1,after:$after) { nodes { id } } }
      blogs(first:1,sortKey:TITLE,query:"handle:field*") { nodes { id } }
      blogsCount(query:"title:Field") { count precision }
      articles(first:2,sortKey:BLOG_TITLE,query:$query) { nodes { id } }
      scheduled: articles(first:2,query:"published_status:scheduled tag_not:arc") { nodes { id } }
      articleTags(limit:1, sort:POPULAR)
      articleAuthors(first:2) { nodes { name } }
    }`, { blog: blogId, id, after: first.article.defaultCursor, query: `blog_id:${blogId.split("/").pop()} blog_title:Field tag:arc author:Jen` });
    assert.deepEqual(read.article, first.article);
    assert.deepEqual(read.nodes, [{ title: "Field notes" }, { title: "First story" }]);
    assert.deepEqual(read.blog.tags, ["arc", "notes"]);
    assert.deepEqual(read.blog.articlesCount, { count: 2, precision: "EXACT" });
    assert.deepEqual(read.blog.articles.nodes, [{ id: second.id }]);
    assert.deepEqual(read.blogs.nodes, [{ id: blogId }]);
    assert.deepEqual(read.blogsCount, { count: 1, precision: "EXACT" });
    assert.deepEqual(read.articles.nodes, [{ id }]);
    assert.deepEqual(read.scheduled.nodes, [{ id: second.id }]);
    assert.deepEqual(read.articleTags, ["notes"]);
    assert.deepEqual(read.articleAuthors.nodes, [{ name: "Ann" }, { name: "Jen" }]);
    const update = (await gql(editArticle, { id, input: { blogId: moved.id, isPublished: true, image: null, redirectNewHandle: true } })).articleUpdate;
    assert.deepEqual(update.userErrors, []);
    assert.equal(update.article.blog.id, moved.id);
    assert.equal(update.article.image, null);
    assert.equal(update.article.isPublished, true);
    const rename = await gql(`mutation($id:ID!) {
      blogUpdate(id:$id,blog:{title:"Dispatch", handle:"dispatch",redirectArticles:true}) { blog { title handle tags } ${errors} }
    }`, { id: moved.id });
    assert.deepEqual(rename.blogUpdate, { blog: { title: "Dispatch", handle: "dispatch", tags: ["arc", "notes"] }, userErrors: [] });
    const removed = await gql(`mutation($a:ID!, $b:ID!) {
      articleDelete(id:$a) { deletedArticleId ${errors} }
      blogDelete(id:$b) { deletedBlogId ${errors} }
    }`, { a: id, b: blogId });
    assert.deepEqual(removed.articleDelete, { deletedArticleId: id, userErrors: [] });
    assert.deepEqual(removed.blogDelete, { deletedBlogId: blogId, userErrors: [] });
    assert.deepEqual((await gql("query($ids:[ID!]!) { nodes(ids:$ids){ id } }", { ids: [id, second.id, blogId] })).nodes, [null, null, null]);
  });

  test("read and write scopes, private namespaces and approval policies hold across direct and nested paths", async () => {
    const orgId = w.shop.orgId;
    const owner = await createKey(w.t.db, { orgId, kind: "person", role: "owner", display: "Install" });
    const install = (title: string, scopes: string[]) => withTx(w.t.db, async (tx) => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      const result = await installApp(tx, orgId, app.id, scopes, { display: "Install", keyId: owner.id }, { merge: false });
      return result.token!.token;
    });
    const products = await install("Products", ["read_products"]);
    const reader = await install("Content reader", ["read_content"]);
    const writer = await install("Page editor", ["write_online_store_pages"]);
    const input = { title: "Scope example", body: "<p>Hi</p>" };
    assert.equal((await post(createPage, { input }, reader)).errors[0].extensions.code, "ACCESS_DENIED");
    const made = (await gql(createPage, { input }, writer)).pageCreate;
    assert.deepEqual(made.userErrors, []);
    const { id, handle } = made.page;
    for (const query of ["{ pagesCount { count } }", "{ blogsCount { count } }", "{ articleTags(limit:1) }",
      "{ articleAuthors(first:1){ nodes { name } } }", `{ node(id:"${id}") { id } }`, `{ page(id:"${id}") { title } }`]) {
      assert.equal((await post(query, {}, products)).errors[0].extensions.code, "ACCESS_DENIED", query);
    }
    const [stored] = await w.t.db.select().from(pages).where(and(eq(pages.orgId, orgId), eq(pages.handle, handle)));
    const caption = {
      ownerType: "PAGE", ownerId: stored.id, namespace: "editorial", key: "caption", type: "single_line_text_field", value: "Editor copy",
    } as const;
    const privateCaption = { ...caption, namespace: "app--456", value: "App copy" };
    const mixed = await w.admin("/metafields", { metafields: [caption, privateCaption] }, "PUT");
    assert.equal(mixed.status, 403, await mixed.text());
    const partial = await w.t.db.select().from(metafields).where(and(eq(metafields.orgId, orgId), eq(metafields.ownerId, stored.id)));
    assert.deepEqual(partial, []);
    await withTx(w.t.db, (tx) => setMetafields(tx, orgId, [privateCaption]));
    const meta = await w.admin("/metafields", { metafields: [caption] }, "PUT");
    assert.equal(meta.status, 200, await meta.text());
    const read = await gql(`query($id: ID!) { page(id:$id) {
      title metafield(namespace:"editorial", key:"caption") { value ownerType }
      private:metafield(namespace:"app--456", key:"caption") { value }
      metafields(first:10) { nodes { namespace } }
      keyed:metafields(first:1, keys:["editorial.caption"]) { nodes { key } }
    } }`, { id }, reader);
    assert.deepEqual(read.page, {
      title: input.title, metafield: { value: "Editor copy", ownerType: "PAGE" }, private: null,
      metafields: { nodes: [{ namespace: "editorial" }] }, keyed: { nodes: [{ key: "caption" }] },
    });
    const pending = await gql(editPage, { id, input: { isPublished: false } }, writer);
    assert.equal(pending.pageUpdate.userErrors[0].code, "PENDING_APPROVAL");
    const reschedule = await gql(editPage, { id, input: { publishDate: "2099-01-01T00:00:00Z" } }, writer);
    assert.equal(reschedule.pageUpdate.userErrors[0].code, "INVALID_PUBLISH_DATE");
    assert.equal((await gql("query($id:ID!){page(id:$id){isPublished}}", { id }, reader)).page.isPublished, true);
    const deletion = await gql(`mutation($id:ID!){pageDelete(id:$id){deletedPageId ${errors}}}`, { id }, writer);
    assert.equal(deletion.pageDelete.userErrors[0].code, "PENDING_APPROVAL");
  });

  test("cross-shop ids, unsupported writes and invalid publication dates leave content unchanged", async () => {
    const other = await seedShop(w.t.db);
    const outsider = (await createKey(w.t.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other shop" })).key;
    const title = "A private archive";
    const { id } = (await gql(createBlog, { input: { title } })).blogCreate.blog;
    const input = { title: "Sample", author: { name: "Sam" }, blogId: id };
    const foreign = await gql("query($id:ID!){blog(id:$id){title} articleTags(limit:1) blogsCount{count}}", { id }, outsider);
    assert.deepEqual(foreign, { blog: null, articleTags: [], blogsCount: { count: 0 } });
    const refused = await gql(createArticle, { input }, outsider);
    assert.equal(refused.articleCreate.userErrors[0].code, "NOT_FOUND");
    const update = `mutation($id:ID!){ blogUpdate(id:$id,blog:{title:"Changed"}) { blog { title } ${errors} } }`;
    assert.equal((await gql(update, { id }, outsider)).blogUpdate.userErrors[0].code, "NOT_FOUND");
    const missing = await gql(createArticle, { input: { ...input, blogId: null } });
    assert.equal(missing.articleCreate.userErrors[0].code, "BLOG_REFERENCE_REQUIRED");
    const invalid = await gql(createArticle, { input: { ...input, publishDate: "future" } });
    assert.equal(invalid.articleCreate.userErrors[0].code, "INVALID_PUBLISH_DATE");
    const unsupported = await gql(`mutation($input:ArticleCreateInput!){
      articleCreate(article:$input,blog:{title:"Other"}) { article { id } ${errors} }
    }`, { input });
    assert.equal(unsupported.articleCreate.userErrors[0].code, "AMBIGUOUS_BLOG");
    const read = await gql("query($id:ID!){blog(id:$id){title articlesCount{count}}}", { id });
    assert.deepEqual(read.blog, { title, articlesCount: { count: 0 } });
  });
});
