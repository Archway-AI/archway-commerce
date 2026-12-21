// POST /api/collect, the append-only events table and the traffic metrics, through the real app and the real pixel.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createPixel, createConsent } from "../../packages/pixel/src/index.ts";
import type { PixelContext, WireBatch } from "../../packages/pixel/src/index.ts";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { redact } from "./validate.ts";
import { FLOORS } from "./metrics.ts";

const TOKEN = "prototype-not-a-secret";
const ctx: PixelContext = { document: { location: { href: "https://s.test/", pathname: "/", search: "" }, referrer: "", title: "S" }, navigator: { language: "en", userAgent: "t" } };
const money = { amount: 10, currencyCode: "USD" };
const variant = { id: "v", title: "V", price: money, product: { id: "p", title: "P" } };

describe("collector", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("collect"); });
  after(async () => { await s.dropAll(); });

  const post = (body: unknown, headers: Record<string, string> = { "X-Shopify-Storefront-Access-Token": TOKEN }, raw = false) =>
    s.app.request("/api/collect", { method: "POST", headers: { "content-type": "text/plain", ...headers }, body: raw ? (body as string) : JSON.stringify(body) });
  const ev = (n: number, over: Record<string, unknown> = {}) => ({ event_id: `evt-${n}-${Math.random().toString(36).slice(2, 10)}`, name: "page_viewed", timestamp: new Date().toISOString(), clientId: "c1", sessionId: "s1", context: ctx, data: {}, ...over });
  const batch = (events: unknown[], over: Record<string, unknown> = {}) => ({ sentAt: new Date().toISOString(), consent: { analytics: true }, events, ...over });
  const count = async (where = "true") => Number((await s.one<{ n: string }>(`select count(*) n from base.cm__events where org_id = $1 and ${where}`, [s.orgId])).n);

  test("a batch from the real pixel is accepted and stored; the browser sees the CORS headers; a beacon's text/plain body works", async () => {
    const sent: WireBatch[] = [];
    const pixel = createPixel({
      endpoint: "/api/collect", token: TOKEN, consent: createConsent("granted"), context: () => ctx, flushMs: 0,
      transport: async (_u, body) => { sent.push(JSON.parse(body)); return true; },
    });
    pixel.analytics.publish("page_viewed", {});
    pixel.analytics.publish("product_viewed", { productVariant: variant });
    await pixel.flush();
    const res = await post(sent[0], { origin: "https://shop.example.com" }); // token in the body, as a beacon sends it
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { accepted: 2, duplicates: 0, rejected: [] });
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    const rows = await s.t_pool_rows("select name, source, client_id, session_id from base.cm__events where org_id = $1 and client_id = $2 order by name", [s.orgId, pixel.clientId]);
    assert.deepEqual(rows.map((r) => [r.name, r.source]), [["page_viewed", "browser"], ["product_viewed", "browser"]]);
    assert.equal(sent[0].events.length, 2);
  });

  test("the collector cleans URLs again: an older client's query secrets and fragments are never stored, click ids only with marketing consent (M14)", async () => {
    const context = { document: { location: { href: "https://s.test/p?token=SECRET&utm_campaign=c1&gclid=G9#frag", pathname: "/p", search: "?token=SECRET&utm_campaign=c1&gclid=G9", hash: "#frag" }, referrer: "https://x.test/a?email=a%40b.co&fbclid=F9" } };
    const store = async (consent: Record<string, unknown>, id: string) => {
      const e = ev(1, { event_id: id, context, data: { url: "https://s.test/products/a?variant=1&reset=SECRET" } });
      assert.equal((await post({ ...batch([e]), consent })).status, 202);
      return (await s.t_pool_rows("select context, data from base.cm__events where org_id = $1 and event_id = $2", [s.orgId, id]))[0];
    };
    const plain = await store({ analytics: true }, "m14-plain-event");
    const text = JSON.stringify(plain);
    for (const secret of ["SECRET", "frag", "a%40b.co", "gclid", "fbclid"]) assert.equal(text.includes(secret), false, secret);
    assert.equal(plain.context.document.location.href, "https://s.test/p?utm_campaign=c1");
    assert.equal(plain.data.url, "https://s.test/products/a");
    const marketing = await store({ analytics: true, marketing: true }, "m14-marketing-event");
    assert.equal(marketing.context.document.location.href, "https://s.test/p?utm_campaign=c1&gclid=G9");
    assert.equal(marketing.context.document.referrer, "https://x.test/a?fbclid=F9");
    assert.equal(JSON.stringify(marketing).includes("SECRET"), false);
    const loose = await store({ analytics: true, marketing: "yes" }, "m14-loose-event");
    assert.equal(JSON.stringify(loose).includes("gclid"), false, "only a boolean true is marketing consent");
  });

  test("the first valid client ID becomes a first-party cookie and the edge country fills an absent region", async () => {
    const event = ev(1, { clientId: "pixel_id-123", context: { archway: {} } });
    const res = await post(batch([ev(0, { clientId: "x".repeat(129) }), event], { token: TOKEN }), {
      cookie: "archway_cid=legacy; _archway_cid_server=1", "x-forwarded-proto": "HTTPS , http", "x-vercel-ip-country": "invalid", "cf-ipcountry": "CA",
    });
    assert.equal(res.status, 202);
    const attrs = "Path=/; Max-Age=31536000; SameSite=Lax; Secure";
    assert.deepEqual(res.headers.getSetCookie(), [`_archway_cid=pixel_id-123; ${attrs}`, `_archway_cid_server=1; ${attrs}`]);
    const [row] = await s.t_pool_rows("select context from base.cm__events where org_id=$1 and event_id=$2", [s.orgId, event.event_id]);
    assert.equal(row.context.archway.consent.region, "CA");
  });

  test("only accepted batches without a canonical cookie receive an ID", async () => {
    const send = (cookie: string, event = ev(1)) => post(batch([event], { token: TOKEN }), { cookie });
    assert.deepEqual((await send("a=1; _archway_cid=existing")).headers.getSetCookie(), []);
    assert.deepEqual((await send("", ev(1, { name: "unknown" }))).headers.getSetCookie(), []);
    assert.deepEqual((await post(batch([ev(1)], { consent: { analytics: false } }))).headers.getSetCookie(), []);
    const cookies = (await send("")).headers.getSetCookie();
    assert.match(cookies[0], /^_archway_cid=[0-9a-f-]{36}; Path=\/; Max-Age=31536000; SameSite=Lax$/);
    assert.equal(cookies[1], "_archway_cid_server=1; Path=/; Max-Age=31536000; SameSite=Lax");
  });

  test("a retried batch writes nothing new", async () => {
    const b = batch([ev(1), ev(2)]);
    assert.deepEqual(await (await post(b)).json(), { accepted: 2, duplicates: 0, rejected: [] });
    const before = await count();
    assert.deepEqual(await (await post(b)).json(), { accepted: 0, duplicates: 2, rejected: [] });
    assert.equal(await count(), before);
  });

  test("a bad event is rejected alone with its index; the rest of the batch is kept", async () => {
    const res = await post(batch([ev(3), ev(4, { name: "made_up" }), ev(5, { event_id: "x" }), ev(6, { timestamp: "nope" }), ev(7, { timestamp: new Date(Date.now() + 3_600_000).toISOString() }), ev(8, { timestamp: new Date(Date.now() - 30 * 86_400_000).toISOString() }), "text"]));
    const body = await res.json();
    assert.equal(res.status, 202);
    assert.equal(body.accepted, 1);
    assert.deepEqual(body.rejected.map((r: { index: number }) => r.index), [1, 2, 3, 4, 5, 6]);
  });

  test("no consent, no token, a wrong token, an empty batch, too many events and a broken body are refused whole and store nothing", async () => {
    const before = await count();
    assert.equal((await post(batch([ev(10)], { consent: { analytics: false } }))).status, 403);
    assert.equal((await post({ events: [ev(11)] })).status, 403);
    assert.equal((await post(batch([ev(12)]), {})).status, 401);
    assert.equal((await post(batch([ev(13)]), { "X-Shopify-Storefront-Access-Token": "wrong" })).status, 401);
    assert.equal((await post(batch([]))).status, 400);
    assert.equal((await post(batch(Array.from({ length: 101 }, (_, i) => ev(100 + i))))).status, 413);
    assert.equal((await post("{not json", undefined, true)).status, 400);
    assert.equal((await post("[]")).status, 400);
    assert.equal((await post("x".repeat(600 * 1024), undefined, true)).status, 413);
    assert.equal(await count(), before);
  });

  test("personal data is dropped before storing: contact and address fields never reach the table", async () => {
    const checkout = { currencyCode: "USD", email: "who@example.com", phone: "+1555", shippingAddress: { firstName: "Ada", address1: "1 Main", city: "Oslo", country: "NO", zip: "0150" }, lineItems: [{ quantity: 1, title: "T" }], order: { id: "7", customer: { id: "c9" } } };
    assert.equal((await post(batch([ev(20, { name: "checkout_contact_info_submitted", data: { checkout } })]))).status, 202);
    const [row] = await s.t_pool_rows("select data from base.cm__events where org_id = $1 and name = 'checkout_contact_info_submitted'", [s.orgId]);
    const text = JSON.stringify(row.data);
    for (const leak of ["who@example.com", "+1555", "Ada", "1 Main", "0150", "c9"]) assert.ok(!text.includes(leak), leak);
    assert.equal(row.data.checkout.shippingAddress.city, "Oslo");
    assert.equal(row.data.checkout.currencyCode, "USD");
    assert.deepEqual(redact({ a: [{ Email: "x", ok: 1 }] }), { a: [{ ok: 1 }] });
  });

  test("the events table is append-only: update, delete and truncate are refused by the database", async () => {
    for (const sql of ["update base.cm__events set name = 'x'", "delete from base.cm__events", "truncate base.cm__events"]) {
      await assert.rejects(s.pool.query(sql), (e: { code?: string; message: string }) => e.code === "23001" && /append-only/.test(e.message), sql);
    }
  });

  test("a privacy erasure (and only that) may delete an event or unlink its browser; it may not change what the event says; truncate stays refused", async () => {
    const refused = (e: { code?: string; message: string }) => e.code === "23001" && /append-only/.test(e.message);
    const inErasure = async (statement: string) => {
      const client = await s.pool.connect();
      try {
        await client.query("begin");
        await client.query("select set_config('cm.privacy_erasure', 'on', true)");
        await client.query(statement);
      } finally { await client.query("rollback").catch(() => {}); client.release(); }
    };
    await post(batch([ev(901, { clientId: "erase-me" })]));
    await inErasure("update base.cm__events set client_id = null, session_id = null, context = '{}' where client_id = 'erase-me'");
    await inErasure("delete from base.cm__events where client_id = 'erase-me'");
    await assert.rejects(inErasure("update base.cm__events set name = 'x' where client_id = 'erase-me'"), refused);
    await assert.rejects(inErasure("update base.cm__events set data = '{\"a\":1}' where client_id = 'erase-me'"), refused);
    await assert.rejects(inErasure("truncate base.cm__events"), refused);
    await assert.rejects(s.pool.query("delete from base.cm__events where client_id = 'erase-me'"), refused);
  });

  describe("metrics", () => {
    let shop2: MockShop;
    before(async () => { shop2 = await mockShop("metrics"); });
    after(async () => { await shop2.dropAll(); });

    const insert = async (rows: { name: string; event: string; client: string; session: string; at: string; source?: string }[]) => {
      for (const r of rows) {
        await shop2.pool.query(
          "insert into base.cm__events (org_id, id, event_id, name, source, client_id, session_id, occurred_at) values ($1, gen_random_uuid(), $2, $3, $4, $5, $6, $7)",
          [shop2.orgId, r.event, r.name, r.source ?? "browser", r.client, r.session, r.at]);
      }
    };
    const metrics = async (q = "") => Object.fromEntries((await shop2.ok("GET", `/metrics?from=2026-03-01T00:00:00Z&to=2026-03-03T00:00:00Z${q}`)).metrics.map((m: { metric: string }) => [m.metric, m]));

    test("counts are of event ids, sessions and visitors are per day, and a purchase seen by browser and server counts once", async () => {
      await insert([
        { name: "page_viewed", event: "pv-1", client: "a", session: "s1", at: "2026-03-01T10:00:00Z" },
        { name: "page_viewed", event: "pv-2", client: "a", session: "s1", at: "2026-03-01T10:05:00Z" },
        { name: "page_viewed", event: "pv-3", client: "a", session: "s2", at: "2026-03-02T10:00:00Z" }, // same visitor, next day: a new visitor-day
        { name: "page_viewed", event: "pv-4", client: "b", session: "s3", at: "2026-03-02T11:00:00Z" },
        { name: "product_added_to_cart", event: "ac-1", client: "a", session: "s1", at: "2026-03-01T10:06:00Z" },
        { name: "checkout_started", event: "cs-1", client: "a", session: "s1", at: "2026-03-01T10:07:00Z" },
        { name: "checkout_completed", event: "purchase_77", client: "a", session: "s1", at: "2026-03-01T10:09:00Z" },
        { name: "purchase", event: "purchase_77", client: "a", session: "s1", at: "2026-03-01T10:09:30Z", source: "server" },
        { name: "page_viewed", event: "pv-old", client: "z", session: "z1", at: "2026-02-01T00:00:00Z" }, // outside the window
      ]);
      const m = await metrics();
      assert.equal(m["site_traffic/page_views"].value, 4);
      assert.equal(m["site_traffic/sessions"].value, 3);
      assert.equal(m["site_traffic/unique_visitors"].value, 3);
      assert.equal(m["site_traffic/add_to_carts"].value, 1);
      assert.equal(m["site_traffic/checkouts_started"].value, 1);
      assert.equal(m["site_traffic/checkouts_completed"].value, 1);
      assert.equal(m["site_traffic/checkout_completion_rate"].value, 1);
      assert.equal(m["site_traffic/checkout_completion_rate"].lowSample, true, `below ${FLOORS.checkoutStarts} checkout starts`);
      assert.equal(m["site_traffic/add_to_cart_rate"].value, 1 / 3);
      assert.equal(m["site_traffic/conversion_rate"], undefined, "no default traffic basis");
    });

    test("conversion rate needs a basis; each basis counts what the semantic layer says it counts", async () => {
      const literal = (await metrics("&trafficBasis=purchase-session-days"))["site_traffic/conversion_rate"];
      const completed = (await metrics("&trafficBasis=completed-purchase-session-days"))["site_traffic/conversion_rate"];
      assert.deepEqual([literal.numerator, literal.denominator, literal.lowSample], [1, 3, true]); // the server's literal purchase event
      assert.deepEqual([completed.numerator, completed.denominator], [1, 3]); // purchase or checkout_completed, one session-day
      assert.equal((await shop2.admin("GET", "/metrics?trafficBasis=nope")).status, 400);
      assert.equal((await shop2.admin("GET", "/metrics?from=2026-03-03&to=2026-03-01")).status, 400);
    });

    test("a zero denominator has no value", async () => {
      const empty = await shop2.admin("GET", "/metrics?from=2020-01-01T00:00:00Z&to=2020-01-02T00:00:00Z&trafficBasis=purchase-session-days");
      const rate = empty.json.metrics.find((x: { metric: string }) => x.metric === "site_traffic/conversion_rate");
      assert.deepEqual([rate.value, rate.state], [null, "zero-denominator"]);
    });
  });
});
