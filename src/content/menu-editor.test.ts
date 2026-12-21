import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";

describe("menu editor references", () => {
  let world: OrderWorld;
  before(async () => { world = await orderWorld("menurefs"); });
  after(async () => { await world.done(); });

  test("a draft page has a writable link in Admin, and deleting the page leaves a broken link", async () => {
    const page = await world.ok("POST", "/pages", { title: "Upcoming guide", isPublished: false }, 201);
    const target = `gid://shopify/Page/${page.legacyId}`;
    const menu = await world.ok("POST", "/menus", {
      handle: "guides", title: "Guides", items: [{ type: "PAGE", title: "Guide", resourceId: target }],
    }, 201);
    const detail = () => world.ok("GET", `/menus/${menu.id}`, undefined);
    const original = await detail();
    assert.equal(original.version, menu.version);
    assert.equal(original.items[0].resourceGid, target);
    assert.equal(original.items[0].resourceTitle, "Upcoming guide");
    assert.equal(original.items[0].resourceId, page.id);
    await world.ok("DELETE", `/pages/${page.id}`, { expectedVersion: page.version });
    const { items: [broken] } = await detail();
    assert.equal(broken.resourceGid, null);
    assert.equal(broken.resourceTitle, null);
    assert.equal(broken.title, "Guide");
  });

  test("pages, blogs, articles and policies can be found by title in the reference picker", async () => {
    const page = await world.ok("POST", "/pages", { title: "Contact options" }, 201);
    const blog = await world.ok("POST", "/blogs", { title: "Contact news" }, 201);
    const article = await world.ok("POST", "/articles", { blogId: blog.id, title: "Contact us", author: { name: "Editor" } }, 201);
    const policy = await world.ok("PUT", "/policies", { type: "CONTACT_INFORMATION", body: "Write to us" });
    for (const [kind, title, gid] of [
      ["pages", "Contact options", `gid://shopify/Page/${page.legacyId}`],
      ["blogs", "Contact news", `gid://shopify/Blog/${blog.legacyId}`],
      ["articles", "Contact us", `gid://shopify/Article/${article.legacyId}`],
      ["policies", "Contact information", policy.shopPolicy.id],
    ]) {
      const results = await world.ok("GET", `/section-references?kind=${kind}&q=contact`, undefined);
      assert.deepEqual(results.items, [{ gid, title }]);
    }
  });
});
