// Named checkout links: the governed Admin CRUD, and /buy/<slug> through the real app. A GET claims one use atomically and gives it back when no cart
// can be made; HEAD only reads, so a link preview never spends a creator's single use. Another shop can neither see nor redeem a link, also as the
// restricted (NOBYPASSRLS) app role.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, mock, test } from "node:test";
import { sql } from "drizzle-orm";
import pg from "pg";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { withTx } from "../db/client.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createKey } from "../governance/keys.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { logger } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { claimLink, createLink, deleteLink, linkState, listLinks, parseLinkSpec, readLink, releaseLink, updateLink } from "./links.ts";
import { seedShop } from "./test-support.ts";

type Json = any;

describe("named checkout links", () => {
  let s: MockShop;
  let variantId: string;
  let soldOutId: string;
  let seq = 0;
  const slug = (p: string) => `${p}-${++seq}`;
  before(async () => {
    s = await mockShop("cl1");
    const inStock = await s.t_pool_rows(`select v.legacy_id::text id from base.cm__variants v join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id
      where p.status = 'active' and v.inventory_tracked and (select coalesce(sum(on_hand - committed - reserved), 0) from base.cm__inventory_levels l where l.variant_id = v.id) > 5
      order by v.legacy_id limit 2`);
    variantId = inStock[0].id;
    // The second is sold out: no stock, and the shop does not sell past zero.
    soldOutId = inStock[1].id;
    await s.t_pool_rows("update base.cm__variants set inventory_policy = 'deny' where legacy_id = $1::bigint", [soldOutId]);
    await s.t_pool_rows("update base.cm__inventory_levels set on_hand = committed + reserved where variant_id = (select id from base.cm__variants where legacy_id = $1::bigint)", [soldOutId]);
    await s.ok("POST", "/discounts", { code: "CREATORFREE", kind: "percentage", percentOff: 100 }, 201);
  });
  after(async () => { await s.dropAll(); });

  const get = (path: string, init: RequestInit = {}) => s.app.request(path, { redirect: "manual", ...init });
  const uses = async (id: string) => Number((await s.one("select uses_count from base.cm__checkout_links where id = $1", [id])).uses_count);
  const carts = async () => Number((await s.one("select count(*) n from base.cm__carts")).n);
  const cartLines = async () => Number((await s.one("select count(*) n from base.cm__cart_lines")).n);
  const cartOf = async (location: string) => {
    const m = /\/checkouts\/cn\/([\w-]+)\?key=([\w-]+)$/.exec(location);
    assert.ok(m, location);
    const cart = await s.one("select id, note, attributes, buyer_email, buyer_country, discount_codes from base.cm__carts where token = $1", [m![1]]);
    const lines = await s.t_pool_rows("select v.legacy_id::text variant, l.quantity from base.cm__cart_lines l join base.cm__variants v on v.org_id = l.org_id and v.id = l.variant_id where l.cart_id = $1", [cart.id]);
    return { cart, lines };
  };
  const make = (body: Record<string, unknown>) => s.ok("POST", "/checkout-links", { title: "Link", lines: [{ variantLegacyId: variantId, quantity: 1 }], ...body }, 201);

  describe("Admin CRUD", () => {
    test("create, read, list with filters, update with optimistic locking, delete", async () => {
      const spring = await make({ slug: slug("spring"), title: "Spring drop", lines: [{ variantLegacyId: variantId, quantity: 2 }], discountCode: "SPRING10", tags: ["campaign", "spring", "campaign"], attributes: [{ key: "utm_source", value: "mail" }] });
      assert.equal(spring.version, 1);
      assert.equal(spring.url, `/buy/${spring.slug}`);
      assert.deepEqual(spring.lines, [{ variantLegacyId: variantId, quantity: 2 }]);
      assert.deepEqual(spring.tags, ["campaign", "spring"]);
      assert.deepEqual([spring.enabled, spring.maxUses, spring.usesCount, spring.expiresAt], [true, null, 0, null]);
      const paused = await make({ slug: slug("paused"), enabled: false });

      assert.deepEqual(await s.ok("GET", `/checkout-links/${spring.id}`), spring);
      const all = await s.ok("GET", "/checkout-links?limit=100");
      assert.ok(all.checkoutLinks.findIndex((l: Json) => l.id === paused.id) < all.checkoutLinks.findIndex((l: Json) => l.id === spring.id), "newest first");
      const on = (await s.ok("GET", "/checkout-links?enabled=true&limit=100")).checkoutLinks.map((l: Json) => l.id);
      const off = (await s.ok("GET", "/checkout-links?enabled=false&limit=100")).checkoutLinks.map((l: Json) => l.id);
      assert.ok(on.includes(spring.id) && !on.includes(paused.id));
      assert.ok(off.includes(paused.id) && !off.includes(spring.id));
      assert.deepEqual((await s.ok("GET", `/checkout-links?slug=${spring.slug}`)).checkoutLinks.map((l: Json) => l.id), [spring.id]);
      const first = await s.ok("GET", "/checkout-links?limit=1");
      assert.equal(first.pageInfo.hasNextPage, true);
      const second = await s.ok("GET", `/checkout-links?limit=1&cursor=${first.pageInfo.nextCursor}`);
      assert.notEqual(second.checkoutLinks[0].id, first.checkoutLinks[0].id);
      assert.equal((await s.admin("GET", "/checkout-links?enabled=maybe")).status, 400);

      const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
      const changed = await s.ok("PATCH", `/checkout-links/${spring.id}`, { expectedVersion: 1, enabled: false, maxUses: 5, expiresAt, discountCode: "SPRING20" });
      assert.deepEqual([changed.version, changed.enabled, changed.maxUses, changed.expiresAt, changed.discountCode, changed.title], [2, false, 5, expiresAt, "SPRING20", "Spring drop"]);
      const stale = await s.admin("PATCH", `/checkout-links/${spring.id}`, { expectedVersion: 1, enabled: true });
      assert.equal(stale.status, 409, JSON.stringify(stale.json));
      assert.equal((await s.admin("PATCH", `/checkout-links/${spring.id}`, { enabled: true })).status, 400, "expectedVersion is required");

      const deleted = await s.ok("DELETE", `/checkout-links/${spring.id}`);
      assert.deepEqual(deleted, { id: spring.id, deleted: true });
      assert.equal((await s.admin("GET", `/checkout-links/${spring.id}`)).status, 404);
      assert.equal((await s.admin("DELETE", `/checkout-links/${spring.id}`)).status, 404);
      assert.equal((await s.admin("PATCH", `/checkout-links/${spring.id}`, { expectedVersion: 2, enabled: true })).status, 404);
    });

    test("a slug is unique per shop, also when renamed", async () => {
      const a = await make({ slug: slug("dup") });
      const b = await make({ slug: slug("dup") });
      const again = await s.admin("POST", "/checkout-links", { slug: a.slug, title: "Again", lines: [{ variantLegacyId: variantId, quantity: 1 }] });
      assert.equal(again.status, 409, JSON.stringify(again.json));
      const rename = await s.admin("PATCH", `/checkout-links/${b.id}`, { expectedVersion: 1, slug: a.slug });
      assert.equal(rename.status, 409, JSON.stringify(rename.json));
    });

    test("maxUses cannot fall below the uses already made", async () => {
      const link = await make({ slug: slug("used") });
      assert.equal((await get(`/buy/${link.slug}`)).status, 302);
      assert.equal((await get(`/buy/${link.slug}`)).status, 302);
      const below = await s.admin("PATCH", `/checkout-links/${link.id}`, { expectedVersion: 1, maxUses: 1 });
      assert.equal(below.status, 422, JSON.stringify(below.json));
      const at = await s.ok("PATCH", `/checkout-links/${link.id}`, { expectedVersion: 1, maxUses: 2 });
      assert.deepEqual([at.maxUses, at.usesCount], [2, 2]);
    });

    test("bad input is a 400 before anything is stored", async () => {
      const before = Number((await s.one("select count(*) n from base.cm__checkout_links")).n);
      const lines = [{ variantLegacyId: variantId, quantity: 1 }];
      for (const body of [
        { slug: "Upper", title: "x", lines }, { slug: "-lead", title: "x", lines }, { slug: "a", title: "x", lines }, { slug: "1:2", title: "x", lines },
        { slug: "ok-slug", title: " ", lines }, { slug: "ok-slug", title: "x", lines: [] }, { slug: "ok-slug", title: "x", lines: [{ variantLegacyId: "abc", quantity: 1 }] },
        { slug: "ok-slug", title: "x", lines: [{ variantLegacyId: variantId, quantity: 0 }] }, { slug: "ok-slug", title: "x", lines: [...lines, ...lines] },
        { slug: "ok-slug", title: "x", lines, maxUses: 0 }, { slug: "ok-slug", title: "x", lines, expiresAt: "tomorrow" },
        { slug: "ok-slug", title: "x", lines, attributes: [{ key: "_checkout_link", value: "spoof" }] }, { slug: "ok-slug", title: "x", lines, tags: ["a,b"] },
        { slug: "ok-slug", title: "x", lines, surprise: true }, { title: "x", lines },
        { slug: "ok-slug", title: "x", lines: Array.from({ length: 51 }, (_, i) => ({ variantLegacyId: String(i + 1), quantity: 1 })) },
      ]) {
        const res = await s.admin("POST", "/checkout-links", body);
        assert.equal(res.status, 400, `${JSON.stringify(body).slice(0, 120)}: ${JSON.stringify(res.json)}`);
      }
      assert.equal(Number((await s.one("select count(*) n from base.cm__checkout_links")).n), before);
    });
    test("a bad PATCH is a 400 from the planner, before it can wait for approval; a good one from an agent waits", async () => {
      const link = await make({ slug: slug("governed") });
      const staff = await createKey(s.db, { orgId: s.orgId, kind: "person", role: "staff", display: "Staff" });
      const agent = (await createKey(s.db, { orgId: s.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
      const requests = async () => Number((await s.one("select count(*) n from base.cm__gov_requests where org_id = $1 and action = 'cm.checkout_link.update'", [s.orgId])).n);
      const before = await requests();
      for (const body of [
        { expectedVersion: 1, slug: "Bad Slug" }, { expectedVersion: 1, title: " " }, { expectedVersion: 1, lines: [] }, { expectedVersion: 1, maxUses: 0 },
        { expectedVersion: 1, expiresAt: "tomorrow" }, { expectedVersion: 1, enabled: "yes" }, { expectedVersion: 1, tags: ["a,b"] },
        { expectedVersion: 1, attributes: [{ key: "_checkout_link_x", value: "spoof" }] }, { expectedVersion: 1, surprise: true },
      ]) {
        for (const token of [agent, undefined]) {
          const res = await s.admin("PATCH", `/checkout-links/${link.id}`, body, token);
          assert.equal(res.status, 400, `${token ? "agent" : "owner"} ${JSON.stringify(body)}: ${JSON.stringify(res.json)}`);
        }
      }
      assert.equal(await requests(), before, "no request was stored to wait for approval");
      const asked = await s.admin("PATCH", `/checkout-links/${link.id}`, { expectedVersion: 1, enabled: false }, agent);
      assert.equal(asked.status, 202, JSON.stringify(asked.json));
      assert.equal(asked.json.status, "pending_approval");
      assert.equal(await requests(), before + 1);
      assert.deepEqual([(await s.ok("GET", `/checkout-links/${link.id}`)).enabled], [true], "nothing changes until a person approves");
    });
  });

  describe("GET /buy/<slug>", () => {
    test("a creator's single-use $0 sample: of 10 concurrent opens exactly one makes a cart, nine get 410 exhausted", async () => {
      const link = await make({
        slug: slug("alice-sample"), title: "Alice's free sample", maxUses: 1, discountCode: "CREATORFREE", note: "creator seeding",
        tags: ["creator-sample", "trybe"], attributes: [{ key: "creator", value: "alice" }],
      });
      const responses = await Promise.all(Array.from({ length: 10 }, () => get(`/buy/${link.slug}`)));
      const won = responses.filter((r) => r.status === 302);
      const lost = responses.filter((r) => r.status === 410);
      assert.equal(won.length, 1);
      assert.equal(lost.length, 9);
      for (const r of lost) {
        const body = await r.json();
        assert.deepEqual([body.error, body.reason], ["checkout_link_unavailable", "exhausted"]);
        assert.equal(r.headers.get("cache-control"), "no-store");
        assert.equal(r.headers.get("referrer-policy"), "no-referrer");
      }
      assert.equal(won[0].headers.get("cache-control"), "no-store");
      assert.equal(won[0].headers.get("referrer-policy"), "no-referrer");
      const { cart, lines } = await cartOf(won[0].headers.get("location")!);
      assert.deepEqual(lines, [{ variant: variantId, quantity: 1 }]);
      assert.deepEqual(cart.discount_codes, ["CREATORFREE"]);
      assert.equal(cart.note, "creator seeding");
      assert.deepEqual(cart.attributes, [{ key: "creator", value: "alice" }, { key: "_checkout_link", value: link.slug }, { key: "_checkout_link_tags", value: "creator-sample,trybe" }]);
      assert.equal(await uses(link.id), 1);
    });

    test("HEAD never spends a use: 200 while active, then 410 once the one GET has", async () => {
      const link = await make({ slug: slug("preview"), maxUses: 1 });
      for (let i = 0; i < 3; i++) {
        const head = await get(`/buy/${link.slug}`, { method: "HEAD" });
        assert.equal(head.status, 200);
        assert.equal(head.headers.get("cache-control"), "no-store");
        assert.equal(head.headers.get("referrer-policy"), "no-referrer");
      }
      assert.equal(await uses(link.id), 0);
      assert.equal((await get(`/buy/${link.slug}`)).status, 302);
      assert.equal(await uses(link.id), 1);
      assert.equal((await get(`/buy/${link.slug}`, { method: "HEAD" })).status, 410);
      assert.equal((await get(`/buy/no-such-link`, { method: "HEAD" })).status, 404);
      assert.equal(await uses(link.id), 1);
    });

    test("a disabled link and an expired one answer 410 with the reason; an unknown slug 404; none spends a use", async () => {
      const off = await make({ slug: slug("off"), enabled: false });
      const old = await make({ slug: slug("old"), expiresAt: new Date(Date.now() - 60_000).toISOString() });
      for (const [link, reason] of [[off, "disabled"], [old, "expired"]] as const) {
        const res = await get(`/buy/${link.slug}`);
        assert.equal(res.status, 410);
        const body = await res.json();
        assert.deepEqual([body.error, body.reason], ["checkout_link_unavailable", reason]);
        assert.equal((await get(`/buy/${link.slug}`, { method: "HEAD" })).status, 410);
        assert.equal(await uses(link.id), 0);
      }
      assert.equal((await get("/buy/no-such-link")).status, 404);
      for (const bad of ["/buy/A", "/buy/-x", "/buy/x", "/buy/1:x"]) assert.equal((await get(bad)).status, 404, bad);
      const on = await s.ok("PATCH", `/checkout-links/${off.id}`, { expectedVersion: 1, enabled: true });
      assert.equal(on.enabled, true);
      assert.equal((await get(`/buy/${off.slug}`)).status, 302, "re-enabled, it works again");
    });

    test("an unknown or sold-out variant sends the shopper to the storefront, makes nothing to check out and gives the use back", async () => {
      for (const [id, cartRow] of [["99999999", 0], [soldOutId, 1]] as const) {
        const link = await make({ slug: slug("gone"), maxUses: 1, lines: [{ variantLegacyId: id, quantity: 1 }] });
        const [cartsBefore, linesBefore] = [await carts(), await cartLines()];
        const res = await get(`/buy/${link.slug}`);
        assert.equal(res.status, 302, id);
        assert.equal(res.headers.get("location"), "http://127.0.0.1:3000", id);
        // An unknown variant refuses the whole cart. The cart core saves a cart whose every line sold out with no line (as /cart/<variant>:<qty> does).
        assert.equal(await carts(), cartsBefore + cartRow, id);
        assert.equal(await cartLines(), linesBefore, id);
        assert.equal(await uses(link.id), 0, id);
      }
      // The use given back is there to take once stock returns.
      const link = await make({ slug: slug("restock"), maxUses: 1, lines: [{ variantLegacyId: soldOutId, quantity: 1 }] });
      assert.equal((await get(`/buy/${link.slug}`)).status, 302);
      assert.equal((await get(`/buy/${link.slug}`, { method: "HEAD" })).status, 200);
    });

    test("the query adds only the buyer's email and country: it cannot change the link's lines, discount or note", async () => {
      const link = await make({ slug: slug("hints"), discountCode: "CREATORFREE" });
      const q = new URLSearchParams({ discount: "OTHER", note: "mine", "attributes[x]": "y", "checkout[email]": "buyer@example.com", "checkout[shipping_address][country]": "ca" });
      const res = await get(`/buy/${link.slug}?${q}`);
      assert.equal(res.status, 302);
      const { cart, lines } = await cartOf(res.headers.get("location")!);
      assert.deepEqual(lines, [{ variant: variantId, quantity: 1 }]);
      assert.deepEqual(cart.discount_codes, ["CREATORFREE"]);
      assert.equal(cart.note, null);
      assert.deepEqual(cart.attributes, [{ key: "_checkout_link", value: link.slug }]);
      assert.equal(cart.buyer_email, "buyer@example.com");
      assert.equal(cart.buyer_country, "CA");
    });

    test("every /buy 404 is no-store and no-referrer, for GET and HEAD alike", async () => {
      for (const path of ["/buy/no-such-link", "/buy/A", "/buy/-x", "/buy/1:x", "/buy/5:0"]) {
        for (const method of ["GET", "HEAD"]) {
          const res = await get(path, { method });
          assert.equal(res.status, 404, `${method} ${path}`);
          assert.equal(res.headers.get("cache-control"), "no-store", `${method} ${path}`);
          assert.equal(res.headers.get("referrer-policy"), "no-referrer", `${method} ${path}`);
        }
      }
      const post = await get("/buy/Not_A_Slug", { method: "POST" });
      assert.deepEqual([post.status, post.headers.get("cache-control")], [404, "no-store"]);
    });

    test("a database that fails mid-claim (a lock timeout) is a logged 503 that spends nothing, for GET and HEAD", async (t) => {
      const link = await make({ slug: slug("flaky"), maxUses: 1 });
      const logged: unknown[] = [];
      t.mock.method(logger, "error", (event: unknown) => { logged.push(event); });
      const query = pg.Client.prototype.query as (...a: unknown[]) => unknown;
      const failing = t.mock.method(pg.Client.prototype, "query", function (this: unknown, ...args: unknown[]) {
        const text = typeof args[0] === "string" ? args[0] : ((args[0] as { text?: string })?.text ?? "");
        if (/cm__checkout_links/.test(text)) return Promise.reject(Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }));
        return query.apply(this, args);
      });
      for (const method of ["GET", "HEAD"]) {
        const res = await get(`/buy/${link.slug}`, { method });
        assert.equal(res.status, 503, method);
        assert.equal(res.headers.get("cache-control"), "no-store", method);
        assert.equal(res.headers.get("referrer-policy"), "no-referrer", method);
        if (method === "GET") assert.equal((await res.json()).error, "service_unavailable");
      }
      assert.deepEqual(logged, ["hydrogen.checkout_link_failed", "hydrogen.checkout_link_failed"]);
      failing.mock.restore();
      assert.equal(await uses(link.id), 0);
      assert.equal((await get(`/buy/${link.slug}`)).status, 302, "once the database answers, the link works");
    });

    test("POST, PUT, PATCH and DELETE are refused with 405 on a link or permalink path, 404 elsewhere", async () => {
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        for (const path of ["/buy/any-slug", `/buy/${variantId}:1`]) {
          const res = await get(path, { method });
          assert.equal(res.status, 405, `${method} ${path}`);
          assert.equal(res.headers.get("allow"), "GET, HEAD");
        }
        assert.equal((await get("/buy/Not_A_Slug", { method })).status, 404);
      }
    });
  });

  describe("another shop", () => {
    const KEY_B = testKey("checkout-links-org-b");
    let orgB: string;
    let appB: Awaited<ReturnType<typeof createApp>>;
    before(async () => {
      orgB = randomUUID();
      await seedShop(s.db, { orgId: orgB });
      await seedKey(s.db, orgB, KEY_B);
      appB = await createApp(s.db, undefined, { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}), hydrogen: { orgId: orgB } });
    });
    const asB = async (method: string, path: string, body?: unknown) => {
      const res = await appB.request(`/admin/v1/orgs/${orgB}${path}`, { method, headers: { authorization: `Bearer ${KEY_B}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, json: await res.json() as Json };
    };

    test("cannot read, change, delete or redeem the first shop's link", async () => {
      const link = await make({ slug: slug("shop-a-only"), maxUses: 3 });
      assert.equal((await asB("GET", `/checkout-links/${link.id}`)).status, 404);
      assert.ok(!(await asB("GET", "/checkout-links?limit=100")).json.checkoutLinks.some((l: Json) => l.id === link.id));
      assert.deepEqual((await asB("GET", `/checkout-links?slug=${link.slug}`)).json.checkoutLinks, []);
      assert.equal((await asB("PATCH", `/checkout-links/${link.id}`, { expectedVersion: 1, enabled: false })).status, 404);
      assert.equal((await asB("DELETE", `/checkout-links/${link.id}`)).status, 404);
      // B's key on A's org path is refused outright.
      const cross = await appB.request(`/admin/v1/orgs/${s.orgId}/checkout-links/${link.id}`, { headers: { authorization: `Bearer ${KEY_B}` } });
      assert.ok(cross.status === 401 || cross.status === 403 || cross.status === 404, String(cross.status));
      // B's storefront host does not serve A's slug.
      assert.equal((await appB.request(`/buy/${link.slug}`, { redirect: "manual" })).status, 404);
      assert.equal((await appB.request(`/buy/${link.slug}`, { method: "HEAD", redirect: "manual" })).status, 404);
      // B may use the same slug for its own link.
      assert.equal((await asB("POST", "/checkout-links", { slug: link.slug, title: "B's", lines: [{ variantLegacyId: "1", quantity: 1 }] })).status, 201);
      const still = await s.ok("GET", `/checkout-links/${link.id}`);
      assert.deepEqual([still.version, still.enabled, still.usesCount], [1, true, 0]);
    });
  });
});

test("the restricted app role sees, claims and changes only its own shop's links", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "cl1_rls");
  const [a, b] = [randomUUID(), randomUUID()];
  await seedShop(admin.db, { orgId: a });
  await seedShop(admin.db, { orgId: b });
  const spec = parseLinkSpec({ slug: "shared-slug", title: "A", lines: [{ variantLegacyId: "1", quantity: 1 }], maxUses: 2 });
  const linkA = await withTx(admin.db, (tx) => createLink(tx, a, spec));

  // B, bound as B, sees nothing of A's.
  assert.deepEqual((await linkState(app.db, b, "shared-slug")), { kind: "missing" });
  assert.equal(await claimLink(app.db, b, "shared-slug"), null);
  await withTx(app.db, async (tx) => {
    assert.deepEqual((await listLinks(tx, b, { limit: 10 })).checkoutLinks, []);
    await assert.rejects(readLink(tx, b, linkA.id), { status: 404 });
    // Even naming A's org in the statement finds nothing while B is bound.
    assert.deepEqual((await tx.execute(sql`select id from base.cm__checkout_links where org_id = ${a}`)).rows, []);
    assert.equal((await tx.execute(sql`update base.cm__checkout_links set uses_count = uses_count + 1 where org_id = ${a}`)).rowCount, 0);
  }, { orgId: b });
  await withTx(app.db, async (tx) => {
    await assert.rejects(updateLink(tx, b, linkA.id, { expectedVersion: 1, enabled: false }), { status: 404 });
  }, { orgId: b });
  await withTx(app.db, async (tx) => {
    await assert.rejects(deleteLink(tx, b, linkA.id), { status: 404 });
  }, { orgId: b });
  await releaseLink(app.db, b, linkA.id);
  // A row written for A while B is bound is refused by the policy.
  await assert.rejects(withTx(app.db, (tx) => createLink(tx, a, { ...spec, slug: "smuggled" }), { orgId: b }));
  // Without an org bound, the restricted role reads nothing at all.
  assert.deepEqual((await app.pool.query("select id from base.cm__checkout_links")).rows, []);

  // A, bound as A, claims and gives back its own link.
  const claimed = await claimLink(app.db, a, "shared-slug");
  assert.equal(claimed?.usesCount, 1);
  await releaseLink(app.db, a, linkA.id);
  assert.deepEqual((await admin.pool.query("select org_id, uses_count, version, enabled from base.cm__checkout_links")).rows, [{ org_id: a, uses_count: 0, version: 1, enabled: true }]);
});
