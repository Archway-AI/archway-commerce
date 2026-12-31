// The operator's list reads, through the real admin app on a real Postgres: paging (first/after and limit/cursor), the order a page walks in, what
// each row shows and hides, and that one shop never sees another's rows. Each shop is read with an owner key of its own (a key, like the shared
// token, counts only in its own shop), and isolation is asserted on the rows and the ids that come back.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { seedShop } from "../checkout/test-support.ts";
import { codeHash } from "../giftcards/store.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { Json, OrderWorld } from "../orders/test-support.ts";
import { createKey, hashKey, revokeKey } from "../governance/keys.ts";
import type { NewKey } from "../governance/keys.ts";
import { articles, blogs, customerAddresses, customers, giftCards, govKeys, privacyRequests, products } from "../db/schema.ts";

describe("admin list reads", () => {
  let w: OrderWorld;
  let b: Awaited<ReturnType<typeof seedShop>>;
  before(async () => {
    w = await orderWorld("rd");
    b = await seedShop(w.t.db, { stockA: 3 });
  });
  after(async () => { await w.done(); });

  /** An owner key of `orgId`, made the first time a test reads that shop. */
  const owners = new Map<string, string>();
  const ownerOf = async (orgId: string) => {
    if (!owners.has(orgId)) owners.set(orgId, (await createKey(w.t.db, { orgId, kind: "person", role: "owner", display: "Reads owner" })).key);
    return owners.get(orgId)!;
  };
  /** A read of `orgId`, by default as that shop's owner; null sends no credential. */
  const get = async (orgId: string, path: string, token?: string | null) => {
    const key = token === undefined ? await ownerOf(orgId) : token;
    const res = await w.app.request(`/admin/v1/orgs/${orgId}${path}`, { headers: key ? { authorization: `Bearer ${key}` } : {} });
    return { status: res.status, json: await res.json() as Json };
  };
  const A = () => w.shop.orgId;
  const B = () => b.orgId;
  /** Every id of a list, page by page, until `hasNextPage` is false. Each page must be within `size` and the ids must never repeat. */
  async function walk(orgId: string, path: string, key: string, size: number, idOf: (row: Json) => string = (r) => r.id, token?: string) {
    const ids: string[] = [];
    let after: string | null = null;
    for (let pages = 0; pages < 50; pages++) {
      const res = await get(orgId, `${path}${path.includes("?") ? "&" : "?"}first=${size}${after ? `&after=${after}` : ""}`, token);
      assert.equal(res.status, 200, JSON.stringify(res.json));
      const rows = res.json[key] as Json[];
      assert.ok(rows.length <= size);
      ids.push(...rows.map(idOf));
      assert.equal(res.json.pageInfo.hasNextPage, res.json.pageInfo.nextCursor !== null);
      if (!res.json.pageInfo.hasNextPage) break;
      assert.equal(rows.length, size, "a page that has a next page is full");
      after = res.json.pageInfo.nextCursor;
    }
    assert.equal(new Set(ids).size, ids.length, "no row twice");
    return ids;
  }

  describe("paging", () => {
    test("first/after and limit/cursor are the same thing, a bad one is a 400, and both with different values is refused", async () => {
      assert.equal((await get(A(), "/products?first=0")).status, 400);
      assert.equal((await get(A(), "/products?first=101")).status, 400);
      assert.equal((await get(A(), "/products?first=two")).status, 400);
      assert.equal((await get(A(), "/products?after=not-a-uuid")).status, 400);
      assert.equal((await get(A(), "/products?first=2&limit=3")).status, 400);
      assert.equal((await get(A(), "/products?first=2&limit=2")).status, 200);
      assert.deepEqual((await get(A(), "/products?limit=1")).json.products.map((p: Json) => p.id), (await get(A(), "/products?first=1")).json.products.map((p: Json) => p.id));
    });
  });

  describe("products and inventory", () => {
    before(async () => {
      for (const [orgId, n] of [[A(), 4], [B(), 2]] as const) {
        for (let i = 0; i < n; i++) await w.t.db.insert(products).values({ orgId, id: randomUUIDv7(), legacyId: BigInt(900 + i), handle: `extra-${i}`, title: `Extra ${i}` });
      }
    });

    test("the list walks every product of the shop once, newest last, and none of another shop's", async () => {
      const ids = await walk(A(), "/products", "products", 2);
      assert.equal(ids.length, 5, "the seeded tee and four more");
      assert.deepEqual(ids, [...ids].sort(), "id order");
      const others = await walk(B(), "/products", "products", 2);
      assert.equal(others.length, 3);
      assert.deepEqual(ids.filter((id) => others.includes(id)), []);
    });

    test("a cursor from another shop does not lead into that shop's rows", async () => {
      const mine = await walk(A(), "/products", "products", 100);
      const theirs = await walk(B(), "/products", "products", 100);
      const res = await get(B(), `/products?first=100&after=${mine[0]}`);
      const shown = (res.json.products as Json[]).map((p) => p.id);
      assert.deepEqual(shown.filter((id) => mine.includes(id)), []);
      assert.ok(shown.every((id) => theirs.includes(id)));
    });

    test("one product by id carries its variants; another shop's product is a 404 under this shop's path", async () => {
      const [first] = (await get(A(), "/products?first=1")).json.products as Json[];
      assert.ok((first.variants as Json[]).length > 0);
      for (const v of first.variants as Json[]) assert.match(String(v.legacyId), /^[1-9]\d*$/);
      const detail = await get(A(), `/products/${first.id}`);
      assert.equal(detail.status, 200);
      assert.equal(detail.json.id, first.id);
      assert.ok(Array.isArray(detail.json.variants));
      assert.deepEqual(
        (detail.json.variants as Json[]).map((v) => v.legacyId),
        (first.variants as Json[]).map((v) => v.legacyId),
      );
      assert.equal((await get(B(), `/products/${first.id}`)).status, 404);
      assert.equal((await get(A(), `/products/${randomUUIDv7()}`)).status, 404);
      assert.equal((await get(A(), "/products/not-a-uuid")).status, 400);
    });

    test("stock by variant: on hand, committed, reserved and available, paged, and only this shop's variants", async () => {
      const ids = await walk(A(), "/inventory", "inventory", 1, (r) => r.variantId);
      assert.deepEqual(new Set(ids), new Set([w.shop.A.id, w.shop.B.id]));
      const rows = (await get(A(), "/inventory")).json.inventory as Json[];
      const small = rows.find((r) => r.variantId === w.shop.A.id)!;
      assert.equal(small.available, small.onHand - small.committed - small.reserved);
      const theirs = (await get(B(), "/inventory")).json.inventory as Json[];
      assert.deepEqual(theirs.map((r) => r.variantId).filter((id) => ids.includes(id)), []);
    });
  });

  describe("gift cards", () => {
    const codes = ["AAAA1111BBBB2222", "CCCC3333DDDD4444", "EEEE5555FFFF6666", "GGGG7777HHHH8888", "JJJJ9999KKKK2323"];
    let issued: string[] = [];
    before(async () => {
      for (const [orgId, list] of [[A(), codes], [B(), ["MMMM2222NNNN3333", "PPPP4444QQQQ5555"]]] as const) {
        for (const code of list) {
          await w.t.db.insert(giftCards).values({ orgId, id: randomUUIDv7(), legacyId: BigInt(Math.floor(Math.random() * 1e9)), codeSha256: codeHash(code), lastCharacters: code.slice(-4), currency: "CAD", initialMinor: 5000n, balanceMinor: 5000n, issuedBy: "test" });
        }
      }
      issued = (await walk(A(), "/gift-cards", "giftCards", 100));
    });

    test("newest first, a page at a time with a cursor, every card once, and none of another shop's", async () => {
      const ids = await walk(A(), "/gift-cards", "giftCards", 2);
      assert.equal(ids.length, codes.length);
      assert.deepEqual(ids, [...ids].sort().reverse(), "newest first");
      const theirs = await walk(B(), "/gift-cards", "giftCards", 1);
      assert.equal(theirs.length, 2);
      assert.deepEqual(ids.filter((id) => theirs.includes(id)), []);
      assert.deepEqual((await get(A(), "/gift-cards?limit=2")).json.giftCards.map((c: Json) => c.id), ids.slice(0, 2), "limit works as before");
    });

    test("a card shows the last four characters of its code and never the code or its hash", async () => {
      const res = await get(A(), "/gift-cards?first=100");
      const text = JSON.stringify(res.json);
      for (const code of codes) {
        assert.equal(text.includes(code), false, "the code");
        assert.equal(text.includes(codeHash(code)), false, "its hash");
        assert.equal(text.includes(code.slice(0, 12)), false, "most of it");
      }
      for (const card of res.json.giftCards as Json[]) {
        assert.equal(card.lastCharacters.length, 4);
        assert.ok(card.maskedCode.endsWith(card.lastCharacters));
        assert.equal("codeSha256" in card, false);
      }
      assert.deepEqual((res.json.giftCards as Json[]).map((c) => c.lastCharacters).sort(), codes.map((c) => c.slice(-4)).sort());
    });

    test("the status filter pages too, and one card by id is not reachable under another shop", async () => {
      assert.deepEqual((await get(A(), "/gift-cards?status=disabled")).json.giftCards, []);
      assert.equal((await get(A(), "/gift-cards?status=nope")).status, 400);
      assert.equal((await get(A(), `/gift-cards/${issued[0]}`)).status, 200);
      assert.equal((await get(B(), `/gift-cards/${issued[0]}`)).status, 404);
    });
  });

  describe("returns", () => {
    let order: Json;
    const made: string[] = [];
    before(async () => {
      order = await w.place([{ variant: w.shop.B, quantity: 3 }], { email: "returner@example.com" });
      const line = (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1", [order.id])).rows[0].id as string;
      for (let i = 0; i < 3; i++) {
        const res = await w.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: line, quantity: 1, returnReason: "SIZE_TOO_SMALL" }] }, 201);
        made.push((res.return ?? res).id);
      }
    });

    test("newest first, a page at a time, each return once, and none under another shop", async () => {
      const ids = await walk(A(), "/returns", "returns", 2);
      assert.deepEqual(ids, [...made].reverse());
      assert.deepEqual((await get(B(), "/returns")).json.returns, []);
      assert.equal((await get(B(), `/returns/${made[0]}`)).status, 404);
      assert.equal((await get(A(), `/returns/${made[0]}`)).status, 200);
    });

    test("the status filter and the page size are checked", async () => {
      assert.equal((await get(A(), "/returns?status=nope")).status, 400);
      assert.equal((await get(A(), "/returns?first=101")).status, 400);
      const requested = await get(A(), "/returns?status=requested&first=2");
      assert.equal(requested.json.returns.length, 2);
      assert.equal(requested.json.pageInfo.hasNextPage, true);
    });
  });
  describe("customers", () => {
    const ids = { a: [] as string[], b: [] as string[] };
    let X: string;
    before(async () => {
      X = (await seedShop(w.t.db)).orgId;
      let n = 5000n;
      for (const [orgId, list, key] of [[X, ["ada", "bob", "cy"], "a"], [B(), ["dee", "eve"], "b"]] as const) {
        for (const name of list) {
          const id = randomUUIDv7();
          await w.t.db.insert(customers).values({ orgId, id, legacyId: n++, email: `${name}@example.com`, firstName: name, lastName: "Tester", phone: "+15145550100", acceptsMarketing: name === "ada" });
          ids[key].push(id);
        }
      }
      await w.t.db.insert(customerAddresses).values({ orgId: X, id: randomUUIDv7(), legacyId: 6000n, customerId: ids.a[0], address1: "1 Main St", city: "Montreal", zoneCode: "QC", countryCode: "CA", zip: "H1H1H1", isDefault: true });
      await w.t.db.insert(privacyRequests).values({ orgId: X, id: randomUUIDv7(), customerId: ids.a[0], kind: "data_request", requestedBy: "mike" });
      await w.t.db.update(customers).set({ redactedAt: new Date(), email: "redacted-1@redacted.invalid", firstName: null, lastName: null, phone: null }).where(eq(customers.id, ids.a[2]));
    });

    test("the list pages through this shop's customers only, and a redacted one shows no personal fields", async () => {
      const seen = await walk(X, "/customers", "customers", 2);
      assert.deepEqual(new Set(seen), new Set(ids.a));
      const theirs = await walk(B(), "/customers", "customers", 1);
      assert.deepEqual(new Set(theirs), new Set(ids.b));
      const redacted = ((await get(X, "/customers?first=10")).json.customers as Json[]).find((c) => c.id === ids.a[2])!;
      assert.deepEqual(Object.keys(redacted).sort(), ["id", "redacted", "redactedAt"]);
    });

    test("one customer: contact, marketing state, addresses, default address and privacy requests", async () => {
      const res = await get(X, `/customers/${ids.a[0]}`);
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.equal(res.json.email, "ada@example.com");
      assert.equal(res.json.phone, "+15145550100");
      assert.deepEqual([res.json.acceptsMarketing, res.json.emailMarketingConsent.marketingState], [true, "SUBSCRIBED"]);
      assert.equal(res.json.admin_graphql_api_id, `gid://shopify/Customer/5000`);
      assert.equal(res.json.addresses.length, 1);
      assert.equal(res.json.defaultAddress.address1, "1 Main St");
      assert.equal(res.json.defaultAddress.provinceCode, "QC");
      assert.deepEqual(res.json.privacyRequests.map((q: Json) => [q.kind, q.requestedBy]), [["data_request", "mike"]]);
      const bob = (await get(X, `/customers/${ids.a[1]}`)).json;
      assert.deepEqual([bob.defaultAddress, bob.addresses, bob.emailMarketingConsent.marketingState], [null, [], "NOT_SUBSCRIBED"]);
    });

    test("a redacted customer has nothing personal; a missing one and another shop's are 404; a bad id is 400", async () => {
      const gone = await get(X, `/customers/${ids.a[2]}`);
      assert.deepEqual([gone.status, gone.json.redacted, "email" in gone.json, "addresses" in gone.json], [200, true, false, false]);
      assert.equal((await get(B(), `/customers/${ids.a[0]}`)).status, 404, "shop A's customer under shop B");
      assert.equal((await get(X, `/customers/${randomUUIDv7()}`)).status, 404);
      assert.equal((await get(X, "/customers/nope")).status, 400);
    });

    test("the CSV export is still the export, not a customer id", async () => {
      const res = await w.app.request(`/admin/v1/orgs/${X}/customers/export.csv`, { headers: { authorization: `Bearer ${await ownerOf(X)}` } });
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type") ?? "", /csv/);
    });

    test("an agent key without customer_pii gets the personal fields empty, on the detail as on the list", async () => {
      const person = await createKey(w.t.db, { orgId: X, kind: "person", display: "Owner", role: "owner" });
      const agent = await createKey(w.t.db, { orgId: X, kind: "agent", display: "Agent", onBehalfOf: person.id });
      const res = await get(X, `/customers/${ids.a[0]}`, agent.key);
      assert.equal(res.status, 200);
      for (const field of ["email", "firstName", "lastName", "phone", "addresses", "defaultAddress"]) assert.equal(res.json[field], null, field);
      assert.equal(res.json.id, ids.a[0]);
      const list = await get(X, "/customers?first=10", agent.key);
      assert.ok((list.json.customers as Json[]).every((c) => c.redacted || c.email === null));
    });
  });
  describe("articles", () => {
    const blog = { a: randomUUIDv7(), a2: randomUUIDv7(), b: randomUUIDv7() };
    const ids = { a: [] as string[], b: [] as string[] };
    before(async () => {
      await w.t.db.insert(blogs).values([
        { orgId: A(), id: blog.a, legacyId: 7000n, handle: "news", title: "News" },
        { orgId: A(), id: blog.a2, legacyId: 7001n, handle: "guides", title: "Guides" },
        { orgId: B(), id: blog.b, legacyId: 7000n, handle: "news", title: "News of B" },
      ]);
      const day = 86_400_000;
      let n = 7100n;
      const add = async (orgId: string, blogId: string, handle: string, publishedAt: Date | null, key: "a" | "b") => {
        const id = randomUUIDv7();
        await w.t.db.insert(articles).values({ orgId, id, legacyId: n++, blogId, handle, title: `Title ${handle}`, authorName: "Ann", contentHtml: `<p>body of ${handle}</p>`, excerpt: `about ${handle}`, imageUrl: "https://img.test/x.png", imageAlt: "x", tags: ["tea"], publishedAt });
        ids[key].push(id);
      };
      await add(A(), blog.a, "one", new Date(Date.now() - day), "a");
      await add(A(), blog.a, "two", null, "a");
      await add(A(), blog.a2, "three", new Date(Date.now() - day), "a");
      await add(A(), blog.a2, "soon", new Date(Date.now() + day), "a");
      await add(B(), blog.b, "one", new Date(Date.now() - day), "b");
    });

    test("a page of articles carries the blog and no body; paging walks them all once; another shop's never show", async () => {
      const seen = await walk(A(), "/articles", "articles", 3);
      assert.deepEqual(new Set(seen), new Set(ids.a));
      assert.deepEqual(new Set(await walk(B(), "/articles", "articles", 1)), new Set(ids.b));
      const [first] = (await get(A(), "/articles?first=1")).json.articles as Json[];
      assert.equal("body" in first, false);
      assert.deepEqual([first.author.name, first.summary, first.image, first.tags], ["Ann", `about ${first.handle}`, { url: "https://img.test/x.png", altText: "x" }, ["tea"]]);
      assert.deepEqual(Object.keys(first.blog).sort(), ["handle", "id", "title"]);
    });

    test("filters: by blog, by handle, and by whether the publish date has come, each paged against the whole set", async () => {
      assert.equal((await walk(A(), `/articles?blogId=${blog.a2}`, "articles", 1)).length, 2);
      const byHandle = (await get(A(), "/articles?handle=ONE")).json.articles as Json[];
      assert.deepEqual(byHandle.map((x) => x.id), [ids.a[0]]);
      const live = await walk(A(), "/articles?published=true", "articles", 1);
      assert.deepEqual(new Set(live), new Set([ids.a[0], ids.a[2]]));
      const hidden = await walk(A(), "/articles?published=false", "articles", 1);
      assert.deepEqual(new Set(hidden), new Set([ids.a[1], ids.a[3]]), "a draft and one that is not published yet");
      assert.equal((await get(A(), "/articles?published=maybe")).status, 400);
      assert.equal((await get(A(), "/articles?blogId=nope")).status, 400);
      assert.deepEqual((await get(A(), `/articles?blogId=${blog.b}`)).json.articles, [], "another shop's blog id finds nothing here");
    });

    test("one article has its body; another shop's article, a missing one and a bad id are 404, 404 and 400", async () => {
      const one = await get(A(), `/articles/${ids.a[0]}`);
      assert.equal(one.status, 200);
      assert.equal(one.json.body, "<p>body of one</p>");
      assert.equal(one.json.isPublished, true);
      assert.equal((await get(A(), `/articles/${ids.a[1]}`)).json.isPublished, false);
      assert.equal((await get(A(), `/articles/${ids.a[3]}`)).json.isPublished, false);
      assert.equal((await get(B(), `/articles/${ids.a[0]}`)).status, 404);
      assert.equal((await get(A(), `/articles/${randomUUIDv7()}`)).status, 404);
      assert.equal((await get(A(), "/articles/nope")).status, 400);
    });
  });
  describe("keys", () => {
    let owner: Awaited<ReturnType<typeof createKey>>, staff: typeof owner, agent: typeof owner, gone: typeof owner, stale: typeof owner, foreign: typeof owner;
    let X: string;
    before(async () => {
      X = (await seedShop(w.t.db)).orgId;
      const make = (orgId: string, o: Omit<NewKey, "orgId">) => createKey(w.t.db, { orgId, ...o });
      owner = await make(X, { kind: "person", display: "Owner Olive", role: "owner" });
      staff = await make(X, { kind: "person", display: "Staff Sam", role: "staff" });
      agent = await make(X, { kind: "agent", display: "Agent Ada", onBehalfOf: owner.id });
      gone = await make(X, { kind: "person", display: "Gone Gus", role: "staff" });
      stale = await make(X, { kind: "person", display: "Stale Stan", role: "staff", expiresAt: new Date(Date.now() + 3_600_000) });
      foreign = await make(B(), { kind: "person", display: "Other shop owner", role: "owner" });
      await revokeKey(w.t.db, X, gone.id);
      await w.t.db.update(govKeys).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(govKeys.id, stale.id));
    });

    test("an owner lists the keys of the shop with their status, scopes and who an agent acts for, a page at a time", async () => {
      const ids = await walk(X, "/keys", "keys", 2, undefined, owner.key);
      assert.deepEqual(new Set(ids), new Set([owner.id, staff.id, agent.id, gone.id, stale.id]));
      const rows = (await get(X, "/keys?first=100", owner.key)).json.keys as Json[];
      const by = (id: string) => rows.find((r) => r.id === id)!;
      assert.deepEqual([by(owner.id).status, by(gone.id).status, by(stale.id).status], ["active", "revoked", "expired"]);
      assert.deepEqual([by(agent.id).kind, by(agent.id).onBehalfOf, by(agent.id).scopes], ["agent", owner.id, []]);
      assert.deepEqual([by(owner.id).display, by(owner.id).role, by(owner.id).keyPrefix], ["Owner Olive", "owner", "cmk_"]);
    });

    test("the answer holds no key and no hash, in any field", async () => {
      const res = await get(X, "/keys?first=100", owner.key);
      const text = JSON.stringify(res.json);
      for (const k of [owner, staff, agent, gone, stale]) {
        assert.equal(text.includes(k.key), false, "the key");
        assert.equal(text.includes(hashKey(k.key)), false, "its hash");
        assert.equal(text.includes(k.key.slice(4, 20)), false, "any stretch of it");
      }
      for (const row of res.json.keys as Json[]) assert.deepEqual(Object.keys(row).sort(), ["createdAt", "display", "expiresAt", "id", "keyPrefix", "kind", "onBehalfOf", "permissionMode", "principalId", "revokedAt", "role", "scopes", "status"]);
    });

    test("only an owner may list: staff and agents get 403; the shop's keys never show under another shop", async () => {
      assert.equal((await get(X, "/keys", staff.key)).status, 403);
      assert.equal((await get(X, "/keys", agent.key)).status, 403);
      assert.equal((await get(X, "/keys", null)).status, 401);
      assert.equal((await get(X, "/keys", foreign.key)).status, 401, "another shop's owner key is no key here");
      const inB = await walk(B(), "/keys", "keys", 5, undefined, foreign.key);
      assert.ok(inB.includes(foreign.id));
      assert.deepEqual([owner, staff, agent, gone, stale].filter((k) => inB.includes(k.id)), [], "none of this shop's keys in another shop's list");
      assert.equal((await get(B(), "/keys", owner.key)).status, 401);
    });
  });
});
