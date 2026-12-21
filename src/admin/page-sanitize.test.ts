// Page bodies are sanitized on write like product and collection descriptions, and every rich-text field refuses input past
// MAX_RICH_TEXT_CHARS instead of truncating it.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { MAX_RICH_TEXT_CHARS, sanitizeHtml } from "./sanitize.ts";

describe("page bodies are sanitized on write", () => {
  let s: MockShop;
  let restoreLog: () => void;
  before(async () => {
    restoreLog = setLogSink(() => {});
    s = await mockShop("pgsan");
  });
  after(async () => { await s.dropAll(); restoreLog(); });

  /** The stored body and summary, and the body the Storefront API serves. */
  const stored = async (handle: string) => {
    const [row] = await s.t_pool_rows("select body_html, body_summary from base.cm__pages where org_id = $1 and handle = $2", [s.orgId, handle]);
    const { data } = await s.gql(`{ page(handle: "${handle}") { body } }`);
    return { bodyHtml: row.body_html, bodySummary: row.body_summary, served: data.page?.body };
  };

  const LEGIT = `<h2>About us</h2><p>We <strong>make</strong> things, <em>slowly</em>.</p><ul><li>One</li><li>Two</li></ul><p><a href="/pages/contact" rel="noopener noreferrer">Contact</a></p>`;

  test("create: an event handler, an unterminated tag and a script are removed; a legitimate body is unchanged", async () => {
    await s.ok("POST", "/pages", { title: "Img", handle: "img", bodyHtml: `<p>hi</p><img src=x onerror=alert(1)><script>alert(2)</script>` }, 201);
    assert.deepEqual(await stored("img"), { bodyHtml: "<p>hi</p>", bodySummary: "hi", served: "<p>hi</p>" });

    await s.ok("POST", "/pages", { title: "Open", handle: "open", body: `<p>hi</p><img src=x onerror=alert(1) ` }, 201);
    assert.equal((await stored("open")).served, "<p>hi</p>&lt;img src=x onerror=alert(1) ");

    await s.ok("POST", "/pages", { title: "Legit", handle: "legit", bodyHtml: LEGIT }, 201);
    assert.equal((await stored("legit")).served, LEGIT);
  });

  test("update: the new body is sanitized and its summary follows the sanitized body", async () => {
    const page = await s.ok("POST", "/pages", { title: "Upd", handle: "upd", bodyHtml: "<p>first</p>" }, 201);
    await s.ok("PATCH", `/pages/${page.id}`, { expectedVersion: page.version, bodyHtml: `<p onclick="alert(1)">second<svg onload=alert(1)></svg></p><a href="javascript:alert(1)">x</a>` });
    assert.deepEqual(await stored("upd"), { bodyHtml: "<p>second</p><a>x</a>", bodySummary: "second x", served: "<p>second</p><a>x</a>" });
  });

  test("an update that does not send a body leaves the stored body alone", async () => {
    const page = await s.ok("POST", "/pages", { title: "Keep", handle: "keep", bodyHtml: LEGIT }, 201);
    await s.ok("PATCH", `/pages/${page.id}`, { expectedVersion: page.version, title: "Kept" });
    assert.equal((await stored("keep")).bodyHtml, LEGIT);
  });

  test(`a page body or description over ${MAX_RICH_TEXT_CHARS} characters is refused with its field, not truncated`, async () => {
    const tooLong = "<p>" + "x".repeat(MAX_RICH_TEXT_CHARS) + "</p>";
    for (const [path, field, body] of [
      ["/pages", "bodyHtml", { title: "Big", handle: "big", bodyHtml: tooLong }],
      ["/pages", "body", { title: "Big", handle: "big", body: tooLong }],
      ["/products", "descriptionHtml", { title: "Big", handle: "big", descriptionHtml: tooLong }],
      ["/collections", "descriptionHtml", { title: "Big", handle: "big", descriptionHtml: tooLong }],
    ] as const) {
      const { status, json } = await s.admin("POST", path, body);
      assert.equal(status, 400, `${path} ${field}`);
      assert.deepEqual(json.userErrors, [{ field: [field], message: `${field} must be at most ${MAX_RICH_TEXT_CHARS} characters`, code: "INVALID" }]);
    }
    const [{ n }] = await s.t_pool_rows("select count(*)::int as n from base.cm__pages where org_id = $1 and handle = 'big'", [s.orgId]);
    assert.equal(n, 0);

    const atLimit = "<p>" + "x".repeat(MAX_RICH_TEXT_CHARS - 7) + "</p>";
    await s.ok("POST", "/pages", { title: "Max", handle: "max", bodyHtml: atLimit }, 201);
    assert.equal((await stored("max")).bodyHtml, atLimit);
  });

  test("a plain-text product or collection description over the cap is refused with the same message", async () => {
    for (const path of ["/products", "/collections"]) {
      const { status, json } = await s.admin("POST", path, { title: "Plain", handle: "plain", description: "x".repeat(MAX_RICH_TEXT_CHARS + 1) });
      assert.equal(status, 400, path);
      assert.deepEqual(json.userErrors, [{ field: ["description"], message: `description must be at most ${MAX_RICH_TEXT_CHARS} characters`, code: "INVALID" }]);
    }
  });

  test("the cap is on the input: a 262,134-character body that sanitizing lengthens is saved, then re-saved unchanged, everywhere", async () => {
    const fill = (unit: string) => unit.repeat(Math.floor(262_134 / unit.length)).padEnd(262_134, "x");
    const blog = await s.ok("POST", "/blogs", { title: "Cap", handle: "cap" }, 201);
    for (const [name, input] of [["links", fill(`<a href=/p>x</a>`)], ["lt", fill("a < b ")]] as const) {
      assert.equal(input.length, 262_134);
      const product = await s.ok("POST", "/products", { title: `P ${name}`, handle: `cap-p-${name}`, descriptionHtml: input }, 201);
      const collection = await s.ok("POST", "/collections", { title: `C ${name}`, handle: `cap-c-${name}`, descriptionHtml: input }, 201);
      const page = await s.ok("POST", "/pages", { title: `Pg ${name}`, handle: `cap-pg-${name}`, bodyHtml: input }, 201);
      const article = await s.ok("POST", "/articles", { blogId: blog.id, title: `A ${name}`, handle: `cap-a-${name}`, body: input, summary: input }, 201);
      await s.ok("PUT", "/policies", { type: "PRIVACY_POLICY", body: input });
      const [{ n }] = await s.t_pool_rows("select length(body_html)::int as n from base.cm__pages where org_id = $1 and handle = $2", [s.orgId, `cap-pg-${name}`]);
      assert.ok(n > MAX_RICH_TEXT_CHARS, `the stored ${name} page body (${n}) is longer than the input cap`);
      await s.ok("PATCH", `/products/${product.id}`, { expectedVersion: product.version, descriptionHtml: input });
      await s.ok("PATCH", `/collections/${collection.id}`, { expectedVersion: collection.version, descriptionHtml: input });
      await s.ok("PATCH", `/pages/${page.id}`, { expectedVersion: page.version, bodyHtml: input });
      await s.ok("PATCH", `/articles/${article.id}`, { expectedVersion: article.version, body: input, summary: input });
      assert.equal((await s.ok("PUT", "/policies", { type: "PRIVACY_POLICY", body: input })).shopPolicy.body, sanitizeHtml(input, "page"));
    }
  });

  test("a policy body over the cap is refused with the shared message; a subscription policy keeps Shopify's 64 KB limit", async () => {
    const big = await s.admin("PUT", "/policies", { type: "REFUND_POLICY", body: "x".repeat(MAX_RICH_TEXT_CHARS + 1) });
    assert.equal(big.status, 400);
    assert.deepEqual(big.json.userErrors, [{ field: ["body"], message: `body must be at most ${MAX_RICH_TEXT_CHARS} characters`, code: "INVALID" }]);
    const sub = await s.admin("PUT", "/policies", { type: "SUBSCRIPTION_POLICY", body: "x".repeat(64 * 1024 + 1) });
    assert.deepEqual(sub.json.userErrors, [{ field: ["body"], message: "body must be at most 65536 bytes of UTF-8 for a subscription policy", code: "INVALID" }]);
  });

  test("a non-empty policy body with nothing left once sanitized is refused, and the stored policy is kept", async () => {
    await s.ok("PUT", "/policies", { type: "SHIPPING_POLICY", body: "<p>Ships in 2 days.</p>" });
    const { status, json } = await s.admin("PUT", "/policies", { type: "SHIPPING_POLICY", body: "<script>alert(1)</script>  " });
    assert.equal(status, 400);
    assert.deepEqual(json.userErrors, [{ field: ["body"], message: "body has no allowed content once sanitized; send an empty body to remove the policy", code: "INVALID" }]);
    const [{ body_html }] = await s.t_pool_rows("select body_html from base.cm__shop_policies where org_id = $1 and kind = 'shipping'", [s.orgId]);
    assert.equal(body_html, "<p>Ships in 2 days.</p>");
  });

  test("page bodies and policies keep the page profile's images, tables, heading ids and phone links", async () => {
    const body = `<h2 id="faq">FAQ</h2><table><tr><td rowspan="2">a</td></tr></table><img src="/files/a.png" alt="A"><a href="tel:555-0100" rel="noopener noreferrer">Call</a>`;
    await s.ok("POST", "/pages", { title: "Rich", handle: "rich", bodyHtml: body + `<img src="javascript:x"><h3 id="document">d</h3>` }, 201);
    assert.equal((await stored("rich")).served, body + "<h3>d</h3>");
    assert.equal((await s.ok("PUT", "/policies", { type: "TERMS_OF_SERVICE", body })).shopPolicy.body, body);
    const product = await s.ok("POST", "/products", { title: "Desc", handle: "desc", descriptionHtml: body }, 201);
    const [{ description_html }] = await s.t_pool_rows("select description_html from base.cm__products where org_id = $1 and id = $2", [s.orgId, product.id]);
    assert.equal(description_html, `<h2>FAQ</h2>a<a>Call</a>`);
  });
});
