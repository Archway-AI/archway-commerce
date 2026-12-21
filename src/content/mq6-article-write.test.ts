// Article updates and deletes each have one registration, policy entry, manifest entry and executor.
// Updates must name at least one field and use only known fields.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { articles, urlRedirects as redirects } from "../db/schema.ts";
import { ACTIONS } from "../governance/actions.ts";
import { DEFAULT_RULES as POLICY } from "../governance/policy.ts";
import { ACTION_ENTRIES as MANIFEST } from "../events/manifest.ts";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

let w: OrderWorld;
before(async () => { w = await orderWorld("mq6art"); });
after(async () => { await w.done(); });

describe("one article update and delete", () => {
  test("each action has one entry in every registry, and the topics name it", () => {
    for (const action of ["cm.article.update", "cm.article.delete"] as const) {
      assert.ok(action in ACTIONS && action in POLICY && action in MANIFEST, action);
      assert.deepEqual([MANIFEST[action].method, MANIFEST[action].path], action === "cm.article.update" ? ["PATCH", "/articles/{articleId}"] : ["DELETE", "/articles/{articleId}"]);
    }
    assert.deepEqual([POLICY["cm.article.update"].level, POLICY["cm.article.delete"].level], [2, 1]);
    assert.ok(EVENT_CATALOGUE["articles/update"].emittedBy.includes("cm.article.update") && EVENT_CATALOGUE["articles/update"].emittedBy.includes("cm.import.upsert_record"));
    assert.ok(EVENT_CATALOGUE["articles/delete"].emittedBy.includes("cm.article.delete"));
  });

  test("an article update redirects the old URL after a rename, unpublishes, and refuses unknown or empty updates; a delete can redirect", async () => {
    const blog = await w.ok("POST", "/blogs", { title: "News" }, 201);
    const made = await w.ok("POST", "/articles", { blogId: blog.id, title: "Hello", body: "<p>one</p>", summary: "s", author: { name: "Ann" }, isPublished: true }, 201);
    const row = async () => (await w.t.db.select().from(articles).where(eq(articles.id, made.id)))[0];
    const updated = await w.ok("PATCH", `/articles/${made.id}`, { expectedVersion: 1, handle: "hello-again", summary: "s2", seo: { title: "SEO" }, redirectNewHandle: true });
    assert.equal(updated.version, 2);
    const moved = await w.t.db.select().from(redirects).where(and(eq(redirects.orgId, w.shop.orgId), eq(redirects.path, "/blogs/news/hello")));
    assert.deepEqual(moved.map((r) => r.target), ["/blogs/news/hello-again"]);
    assert.deepEqual([(await row()).excerpt, (await row()).seoTitle, (await row()).contentHtml], ["s2", "SEO", "<p>one</p>"]);
    await w.ok("PATCH", `/articles/${made.id}`, { expectedVersion: 2, isPublished: false });
    assert.equal((await row()).publishedAt, null);
    for (const body of [{ expectedVersion: 3, nope: 1 }, { expectedVersion: 3 }]) assert.equal((await w.admin("PATCH", `/articles/${made.id}`, body)).status, 400, JSON.stringify(body));
    await w.ok("DELETE", `/articles/${made.id}`, { expectedVersion: 3, redirectTo: "/blogs/news" });
    assert.equal((await w.t.db.select().from(articles).where(eq(articles.id, made.id))).length, 0);
    const gone = await w.t.db.select().from(redirects).where(and(eq(redirects.orgId, w.shop.orgId), eq(redirects.path, "/blogs/news/hello-again")));
    assert.deepEqual(gone.map((r) => r.target), ["/blogs/news"]);
  });
});
