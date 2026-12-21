// Serving rich text costs one sanitize per stored row per request, not one per field alias: aliases of a scalar are free in the
// query budget (src/http/query-budget.ts), so a per-alias sanitize let one request block the event loop for seconds (S4-R1 P1).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { setLogSink } from "../ops/log.ts";
import { sanitizeHtml } from "../admin/sanitize.ts";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";

const ARTICLES = 20;
const ALIASES = 1500;
// Over articles the answer is ARTICLES x aliases x 3.4 KB served: 1500 aliases made 100 MB, which MAX_RESPONSE_BYTES (src/http/query-budget.ts) now
// refuses whole. 200 aliases answer 14 MB; a sanitize per alias then costs about 20 times a title's CPU, against about 2 times with one per row.
const ARTICLE_ALIASES = 200;
const BODY = `<h2 id="x">Heading</h2>` + `<p>Some <strong>text</strong> and <a href="/pages/a">a link</a> in a paragraph.</p>`.repeat(30); // about 2.6 KB
const STORED = sanitizeHtml(BODY, "page");

let s: MockShop;
let restoreLog: () => void;
before(async () => {
  restoreLog = setLogSink(() => {});
  s = await mockShop("richserve");
  const blog = await s.ok("POST", "/blogs", { title: "Aliases", handle: "aliases" }, 201);
  for (let i = 0; i < ARTICLES; i++) await s.ok("POST", "/articles", { blogId: blog.id, title: `A${i}`, handle: `a${i}`, body: BODY, summary: BODY, isPublished: true }, 201);
  await s.ok("POST", "/pages", { title: "Aliased", handle: "aliased", bodyHtml: BODY }, 201);
  await s.ok("PUT", "/policies", { type: "REFUND_POLICY", body: BODY });
});
after(async () => { await s.dropAll(); restoreLog(); });

/** Main-thread CPU milliseconds of one Storefront request (CPU time, so other processes on the machine do not count). */
async function cpu(query: string) {
  const start = process.threadCpuUsage();
  const result = await s.gql(query);
  const used = process.threadCpuUsage(start);
  assert.equal(result.errors, undefined, JSON.stringify(result.errors)?.slice(0, 300));
  return { ms: (used.user + used.system) / 1000, data: result.data };
}
const aliases = (field: string, n: number) => Array.from({ length: n }, (_, i) => `f${i}: ${field}`).join(" ");

describe("rich text is sanitized once per row per request when served", () => {
  test(`${ARTICLE_ALIASES} aliases of contentHtml and excerptHtml over ${ARTICLES} articles cost about what the same aliases of a stored string do`, async () => {
    const titles = await cpu(`{ blog(handle: "aliases") { articles(first: 250) { nodes { ${aliases("title", ARTICLE_ALIASES)} } } } }`);
    const bodies = await cpu(`{ blog(handle: "aliases") { articles(first: 250) { nodes { ${aliases("contentHtml", ARTICLE_ALIASES)} } } } }`);
    const excerpts = await cpu(`{ blog(handle: "aliases") { articles(first: 250) { nodes { ${aliases("excerptHtml", ARTICLE_ALIASES)} } } } }`);
    console.log(`cpu ms: title ${titles.ms.toFixed(0)}, contentHtml ${bodies.ms.toFixed(0)}, excerptHtml ${excerpts.ms.toFixed(0)}`);
    assert.equal(bodies.data.blog.articles.nodes.length, ARTICLES);
    assert.equal(bodies.data.blog.articles.nodes[0][`f${ARTICLE_ALIASES - 1}`], STORED);
    // A body is ~2.6 KB against a ~3-character title, so serializing alone costs more; a sanitize per alias cost ~50x more again.
    for (const [name, r] of [["contentHtml", bodies], ["excerptHtml", excerpts]] as const) {
      assert.ok(r.ms < 8 * Math.max(titles.ms, 25), `${name}: ${r.ms.toFixed(0)} ms CPU against ${titles.ms.toFixed(0)} ms for title`);
    }
  });

  test(`${ALIASES} aliases of a page body and of a policy body cost about what the same aliases of a title do`, async () => {
    for (const [where, read] of [["page(handle: \"aliased\")", (d: any) => d.page], ["shop { refundPolicy", (d: any) => d.shop.refundPolicy]] as const) {
      const close = where.startsWith("shop") ? "} }" : "}";
      const titles = await cpu(`{ ${where} { ${aliases("title", ALIASES)} ${close} }`);
      const bodies = await cpu(`{ ${where} { ${aliases("body", ALIASES)} ${close} }`);
      console.log(`cpu ms: ${where} title ${titles.ms.toFixed(0)}, body ${bodies.ms.toFixed(0)}`);
      assert.equal(read(bodies.data).f1499, STORED);
      assert.ok(bodies.ms < 40 * Math.max(titles.ms, 25), `${where}: ${bodies.ms.toFixed(0)} ms CPU against ${titles.ms.toFixed(0)} ms for title`);
    }
  });

  test("a legacy row stored unsanitized is served sanitized: articles, pages and policies", async () => {
    const legacy = `<p>old</p><script>alert(1)</script><img src=x onerror=alert(2)>`;
    await s.t_pool_rows("update base.cm__articles set content_html = $2, excerpt = $2 where org_id = $1 and handle = 'a0'", [s.orgId, legacy]);
    await s.t_pool_rows("update base.cm__pages set body_html = $2 where org_id = $1 and handle = 'aliased'", [s.orgId, legacy]);
    await s.t_pool_rows("update base.cm__shop_policies set body_html = $2 where org_id = $1 and kind = 'refund'", [s.orgId, legacy]);
    const { data } = await s.gql(`{ blog(handle: "aliases") { articleByHandle(handle: "a0") { contentHtml x: contentHtml excerptHtml } }
      page(handle: "aliased") { body y: body } shop { refundPolicy { body z: body } } }`);
    assert.deepEqual(data, {
      blog: { articleByHandle: { contentHtml: "<p>old</p>", x: "<p>old</p>", excerptHtml: "<p>old</p>" } },
      page: { body: "<p>old</p>", y: "<p>old</p>" }, shop: { refundPolicy: { body: "<p>old</p>", z: "<p>old</p>" } },
    });
  });
});
