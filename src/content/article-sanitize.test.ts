// Article bodies and summaries are sanitized with the page profile on every write path (admin create and update, the importer,
// Content Studio, the seed), and the Storefront API sanitizes what it serves, so a row stored before that cannot serve a script.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { MAX_RICH_TEXT_CHARS, sanitizeHtml } from "../admin/sanitize.ts";
import { setLogSink } from "../ops/log.ts";
import { toArchwayArticle, toArchwayPage } from "./sections/studio.ts";
import { mockShop } from "./test-support.ts";
import type { MockShop } from "./test-support.ts";

/** The reviewer's hostile inputs (security review of PR #98), each with what an article stores. */
const HOSTILE: [string, string][] = [
  [`<p>hi</p><script>alert(1)</script>`, "<p>hi</p>"],
  [`<p>hi</p><img src=x onerror=alert(1)>`, "<p>hi</p>"],
  [`<p onclick="alert(1)">x<svg onload=alert(1)></svg></p>`, "<p>x</p>"],
  [`<a href="javascript:alert(1)">x</a>`, "<a>x</a>"],
  [`<a href="https://evil.test">click`, `<a href="https://evil.test/" rel="noopener noreferrer">click</a>`],
  [`<p>x</p></div><p>after</p>`, "<p>x</p><p>after</p>"],
  [`<iframe src="https://evil.test"></iframe><style>body{}</style><p>ok</p>`, "<p>ok</p>"],
  // A data: src is dropped; a protocol-relative one is read as https, as an absolute off-site image is allowed (S4-R1 P3-5).
  [`<img src="data:image/svg+xml,<svg onload=alert(1)>" alt=x><img src="//evil.test/a.png">`, `<img src="https://evil.test/a.png">`],
  [`<h2 id="__proto__">t</h2><h2 id="faq">u</h2>`, `<h2>t</h2><h2 id="faq">u</h2>`],
];

let s: MockShop;
let restoreLog: () => void;
let blogId: string;
before(async () => {
  restoreLog = setLogSink(() => {});
  s = await mockShop("artsan");
  blogId = (await s.ok("POST", "/blogs", { title: "Sanitize news", handle: "sanitize-news" }, 201)).id;
});
after(async () => { await s.dropAll(); restoreLog(); });

/** What the database holds for an article, and what the Storefront API serves for it. */
const stored = async (handle: string) => {
  const [row] = await s.t_pool_rows("select content_html, excerpt from base.cm__articles where org_id = $1 and handle = $2", [s.orgId, handle]);
  const { data } = await s.gql(`{ blog(handle: "sanitize-news") { articleByHandle(handle: "${handle}") { contentHtml excerptHtml } } }`);
  return { contentHtml: row.content_html, excerpt: row.excerpt, served: data.blog.articleByHandle };
};

describe("article bodies and summaries are sanitized on every write path", () => {
  test("admin create and update: each hostile body and summary is stored and served sanitized", async () => {
    for (const [i, [input, expected]] of HOSTILE.entries()) {
      const made = await s.ok("POST", "/articles", { blogId, title: `Hostile ${i}`, handle: `hostile-${i}`, body: input, summary: input, isPublished: true }, 201);
      const row = await stored(`hostile-${i}`);
      assert.deepEqual([row.contentHtml, row.excerpt], [expected, expected], input);
      assert.equal(row.served.contentHtml, expected, input);
      await s.ok("PATCH", `/articles/${made.id}`, { expectedVersion: made.version, body: `<p>v2</p>${input}`, summary: `${input}<b>s` });
      const updated = await stored(`hostile-${i}`);
      assert.equal(updated.contentHtml, sanitizeHtml(`<p>v2</p>${input}`, "page"));
      assert.equal(updated.excerpt, sanitizeHtml(`${input}<b>s`, "page"));
      assert.ok(!/script|onerror|onclick|javascript:|<iframe|<svg/i.test(JSON.stringify(updated)), JSON.stringify(updated));
    }
  });

  test("a legitimate page-profile body is stored unchanged", async () => {
    const body = `<h2 id="sizes">Sizes</h2><table><tr><th scope="col">S</th><td colspan="2">36</td></tr></table><p><img src="https://cdn.test/a.png" alt="A" width="10" height="20" loading="lazy"> <a href="tel:+1 555 0100" rel="noopener noreferrer">Call</a> H<sub>2</sub>O</p>`;
    await s.ok("POST", "/articles", { blogId, title: "Legit", handle: "legit", body, summary: "Plain words", isPublished: true }, 201);
    const row = await stored("legit");
    assert.deepEqual([row.contentHtml, row.excerpt, row.served], [body, "Plain words", { contentHtml: body, excerptHtml: "<p>Plain words</p>" }]);
  });

  test("the importer stores an article body and summary sanitized, and a re-import of the same record changes nothing", async () => {
    const input = { kind: "article", ref: "imported", sourceId: "gid://shopify/Article/9100",
      data: { blogRef: "sanitize-news", handle: "imported", title: "Imported", body: `<p>Text</p><img src=x onerror=alert(1)><script>alert(2)</script>`, summary: `<a href="https://evil.test">s` } };
    assert.equal((await s.ok("POST", "/imports/records", input)).action, "create");
    const row = await stored("imported");
    assert.deepEqual([row.contentHtml, row.excerpt], ["<p>Text</p>", `<a href="https://evil.test/" rel="noopener noreferrer">s</a>`]);
    assert.equal((await s.ok("POST", "/imports/records", input)).action, "unchanged");
  });

  test("Content Studio: a renderer's HTML is sanitized before it becomes a page or an article", () => {
    const post = { slug: "p", title: "P", date: "2026-01-01", body: "x", description: `<img src=x onerror=alert(1)>Sum` };
    const raw = () => `<p>ok</p><script>alert(1)</script><a href="https://evil.test">x`;
    const article = toArchwayArticle(post, raw);
    assert.equal(article.contentHtml, `<p>ok</p><a href="https://evil.test/" rel="noopener noreferrer">x</a>`);
    assert.equal(article.excerpt, "Sum");
    assert.equal(toArchwayPage(post, raw).bodyHtml, article.contentHtml);
  });

  test("the seed stores each mock-shop page body, policy body and article body and summary as the sanitizer leaves them", async () => {
    const rows = [
      ...await s.t_pool_rows("select 'article ' || handle as what, content_html as html from base.cm__articles where org_id = $1 and handle not like 'hostile-%' and handle not in ('legit', 'imported')", [s.orgId]),
      ...await s.t_pool_rows("select 'excerpt ' || handle as what, excerpt as html from base.cm__articles where org_id = $1 and handle not like 'hostile-%' and handle not in ('legit', 'imported')", [s.orgId]),
      ...await s.t_pool_rows("select 'page ' || handle as what, body_html as html from base.cm__pages where org_id = $1", [s.orgId]),
      ...await s.t_pool_rows("select 'policy ' || kind as what, body_html as html from base.cm__shop_policies where org_id = $1", [s.orgId]),
    ];
    for (const kind of ["article", "excerpt", "page", "policy"]) assert.ok(rows.some((r) => r.what.startsWith(kind)), kind);
    for (const { what, html } of rows) assert.equal(sanitizeHtml(html, "page"), html, what);
  });

  test("a row stored unsanitized before this change is served sanitized by the Storefront API (read-time guard)", async () => {
    await s.ok("POST", "/articles", { blogId, title: "Legacy", handle: "legacy", body: "<p>x</p>", summary: "s", isPublished: true }, 201);
    await s.t_pool_rows("update base.cm__articles set content_html = $3, excerpt = $4 where org_id = $1 and handle = $2",
      [s.orgId, "legacy", `<p>old</p><script>alert(1)</script><img src=x onerror=alert(2)><a href="https://evil.test">x`, `<b onclick=alert(3)>sum</b><script>x</script>`]);
    assert.deepEqual((await stored("legacy")).served, {
      contentHtml: `<p>old</p><a href="https://evil.test/" rel="noopener noreferrer">x</a>`,
      excerptHtml: "<b>sum</b>",
    });
  });

  test(`a body or summary over ${MAX_RICH_TEXT_CHARS} characters is refused with the shared message`, async () => {
    for (const field of ["body", "summary"]) {
      const { status, json } = await s.admin("POST", "/articles", { blogId, title: "Big", handle: "big", [field]: "x".repeat(MAX_RICH_TEXT_CHARS + 1) });
      assert.equal(status, 400, field);
      assert.deepEqual(json.userErrors, [{ field: [field], message: `${field} must be at most ${MAX_RICH_TEXT_CHARS} characters`, code: "INVALID" }]);
    }
  });
});
