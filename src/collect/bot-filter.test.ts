// POST /api/collect drops a crawler's, monitor's or scraper's beacon (202, `filtered`, nothing stored) and keeps every shopper's and every test
// harness's. The event's own agent (the pixel's navigator) decides; the request's only when the event names none, so a forwarding server is not
// judged by its own agent (ANALYTICS-SESSIONS1).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";

const TOKEN = "prototype-not-a-secret";
const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const GOOGLEBOT = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";

describe("collector bot filter", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("botfilter"); });
  after(async () => { await s.dropAll(); });

  const post = (events: unknown[], headers: Record<string, string> = {}) =>
    s.app.request("/api/collect", { method: "POST", headers: { "content-type": "text/plain", "X-Shopify-Storefront-Access-Token": TOKEN, ...headers }, body: JSON.stringify({ consent: { analytics: true }, events }) });
  const ev = (id: string, context: Record<string, unknown> = {}) => ({ event_id: id, name: "page_viewed", timestamp: new Date().toISOString(), clientId: "c-bot", sessionId: `s-${id}`, context, data: {} });
  const stored = async (id: string) => (await s.t_pool_rows("select event_id from base.cm__events where org_id = $1 and event_id = $2", [s.orgId, id])).length;

  test("a crawler named by the pixel's navigator is dropped; the shopper beside it in the same batch is kept", async () => {
    const res = await post([ev("bf-bot-nav-1", { navigator: { userAgent: GOOGLEBOT } }), ev("bf-human-nav-1", { navigator: { userAgent: CHROME } })]);
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { accepted: 1, duplicates: 0, rejected: [], filtered: 1 });
    assert.equal(await stored("bf-bot-nav-1"), 0);
    assert.equal(await stored("bf-human-nav-1"), 1);
  });

  test("an event that names no agent is judged by the request's: curl is dropped, an empty agent is kept", async () => {
    assert.deepEqual(await (await post([ev("bf-req-curl-1")], { "user-agent": "curl/8.7.1" })).json(), { accepted: 0, duplicates: 0, rejected: [], filtered: 1 });
    assert.equal(await stored("bf-req-curl-1"), 0);
    assert.deepEqual(await (await post([ev("bf-req-empty-1")], { "user-agent": "" })).json(), { accepted: 1, duplicates: 0, rejected: [] });
  });

  test("a server forwarding a shopper's batch is not judged by its own agent", async () => {
    const res = await post([ev("bf-forwarded-1", { navigator: { userAgent: CHROME } })], { "user-agent": "python-requests/2.32.3" });
    assert.deepEqual(await res.json(), { accepted: 1, duplicates: 0, rejected: [] });
  });

  test("test harness agents are never bots: \"t\", undici, node, Mozilla/5.0 and none at all", async () => {
    let n = 0;
    for (const ua of ["t", "undici", "node", "Mozilla/5.0"]) {
      assert.deepEqual(await (await post([ev(`bf-harness-nav-${++n}`, { navigator: { userAgent: ua } })])).json(), { accepted: 1, duplicates: 0, rejected: [] }, ua);
      assert.deepEqual(await (await post([ev(`bf-harness-req-${++n}`)], { "user-agent": ua })).json(), { accepted: 1, duplicates: 0, rejected: [] }, ua);
    }
    assert.deepEqual(await (await post([ev("bf-harness-none-1")])).json(), { accepted: 1, duplicates: 0, rejected: [] });
  });
});
