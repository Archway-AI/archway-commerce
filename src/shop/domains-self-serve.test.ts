// Self-serve custom domains (db/0885, src/shop/domains-admin.ts): an owner connects a domain, proves it with a TXT record, and removes it, through the
// real admin routes and governance, with DNS replaced by an injected resolver. The TLS ask endpoint is the proof that only a verified name is served.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { seedShop } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { isPolicyViolation, restrictedTestDatabase } from "../db/rls-test-support.ts";
import { outbox, shopDomains, shops } from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { Json, OrderWorld } from "../orders/test-support.ts";
import { addDomain, removeDomain, verifyDomain } from "./domains-admin.ts";
import { registerTlsAsk } from "./routes.ts";

const ASK = "tls-ask-token-for-self-serve-domains-test";

describe("an owner connects, verifies and removes a custom domain", () => {
  let a: OrderWorld;
  let b: OrderWorld;
  let ownerA: string;
  let staffA: string;
  let ownerB: string;
  const txt = new Map<string, string[][]>();
  const cname = new Map<string, string[]>();
  const env = { ARCHWAY_RESERVED_DOMAIN_SUFFIXES: "reserved.example, protected.example", ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX: "shops.example" };
  const resolver = {
    resolveTxt: async (host: string) => { const found = txt.get(host); if (!found) throw Object.assign(new Error("ENODATA"), { code: "ENODATA" }); return found; },
    resolveCname: async (host: string) => { const found = cname.get(host); if (!found) throw Object.assign(new Error("ENODATA"), { code: "ENODATA" }); return found; },
  };
  const tlsApp = new Hono();

  before(async () => {
    a = await orderWorld("domains_ss", { domains: { env, resolver } });
    b = await orderWorld("domains_ss_b", { shared: a.t, domains: { env, resolver } });
    registerTlsAsk(tlsApp, a.t.db, { ARCHWAY_TLS_ASK_TOKEN: ASK });
    ownerA = testKey("domains-owner-a");
    staffA = testKey("domains-staff-a");
    ownerB = testKey("domains-owner-b");
    await seedKey(a.t.db, a.shop.orgId, ownerA);
    await seedKey(a.t.db, a.shop.orgId, staffA, "staff");
    await seedKey(a.t.db, b.shop.orgId, ownerB);
    // The shop's engine address: the target of the CNAME it shows.
    await a.ok("PATCH", "/settings", { urls: { publicUrl: "https://engine.example.test" } });
  });
  after(async () => { await b.done(); await a.done(); });

  const call = async (w: OrderWorld, key: string | null, method: string, path: string, body?: unknown, idem: string | null = randomUUID()) => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), "content-type": "application/json", ...(idem ? { "idempotency-key": idem } : {}) },
    });
    return { status: res.status, json: await res.json() as Json };
  };
  const ask = async (host: string) => (await tlsApp.request(`/internal/tls/ask?domain=${encodeURIComponent(host)}`, { headers: { authorization: `Bearer ${ASK}` } })).status;
  const rows = (w: OrderWorld) => w.t.db.select().from(shopDomains).where(eq(shopDomains.orgId, w.shop.orgId));
  const topics = async (w: OrderWorld, topic: string, only: string | null = host) =>
    (await w.t.db.select({ payload: outbox.payload }).from(outbox).where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, topic)))).filter((e) => only === null || (e.payload as { host: string }).host === only);
  const host = "shop.merchant-example.com";

  test("only an owner's own key with an Idempotency-Key may connect a domain", async () => {
    assert.equal((await call(a, staffA, "POST", "/domains", { host })).status, 403);
    assert.equal((await call(a, null, "POST", "/domains", { host })).status, 401);
    assert.equal((await call(a, ownerA, "POST", "/domains", { host }, null)).status, 400);
    assert.equal((await call(a, ownerA, "POST", "/domains", { host, verified: true })).status, 400, "a caller cannot say it is verified");
    assert.equal((await call(a, staffA, "DELETE", `/domains/${host}`)).status, 403);
    assert.equal((await call(a, staffA, "POST", `/domains/${host}/verify`, {})).status, 403);
    assert.deepEqual(await rows(a), []);
  });

  test("a reserved, permanent, foreign, invalid or IP name is refused with nothing stored", async () => {
    const [{ domain: ownDomain }] = await a.t.db.select({ domain: shops.myshopifyDomain }).from(shops).where(eq(shops.orgId, a.shop.orgId));
    const [{ domain: otherDomain }] = await a.t.db.select({ domain: shops.myshopifyDomain }).from(shops).where(eq(shops.orgId, b.shop.orgId));
    for (const bad of ["localhost", "shop.localhost", "shop.internal", "reserved.example", "a.b.PROTECTED.EXAMPLE.", "shops.example", "new.shops.example", "myshopify.com", "x.myshopify.com", ownDomain, otherDomain, "127.0.0.1", "https://x.example.com", "a b.example.com", "single"]) {
      if (!bad) continue;
      const res = await call(a, ownerA, "POST", "/domains", { host: bad });
      assert.ok(res.status === 400 || res.status === 409, `${bad}: ${res.status} ${JSON.stringify(res.json)}`);
    }
    assert.deepEqual(await rows(a), []);
    assert.deepEqual(await topics(a, "shop/domain_set", null), []);
  });

  test("a new domain is stored unverified with a TXT challenge and the CNAME to the engine, and is not served", async () => {
    const res = await call(a, ownerA, "POST", "/domains", { host: host.toUpperCase() + "." });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.host, host);
    assert.equal(res.json.verified, false);
    assert.match(res.json.challenge.value, /^archway-verify=[0-9a-f]{32}$/);
    assert.deepEqual([res.json.challenge.type, res.json.challenge.name], ["TXT", `_archway-verify.${host}`]);
    assert.deepEqual(res.json.records, [{ type: "CNAME", name: host, value: "engine.example.test" }]);
    const [row] = await rows(a);
    assert.deepEqual([row.host, row.verified, row.verificationToken, row.verifiedAt], [host, false, res.json.challenge.value, null]);
    assert.equal(await ask(host), 404, "no certificate before it is verified");
    assert.deepEqual(await topics(a, "shop/domain_set"), [{ payload: { host, verified: false } }]);
    const page = (await call(a, ownerA, "GET", "/domains")).json.domains.find((d: Json) => d.host === host);
    assert.deepEqual([page.status, page.challenge, page.removable], ["awaiting_verification", res.json.challenge, true]);
  });

  test("asking again for the same pending domain gives the same challenge, and a punycode name is stored as ASCII", async () => {
    const [{ verificationToken }] = await rows(a);
    const again = await call(a, ownerA, "POST", "/domains", { host });
    assert.equal(again.status, 200);
    assert.equal(again.json.challenge.value, verificationToken);
    assert.equal((await rows(a)).length, 1);
    const idn = await call(a, ownerA, "POST", "/domains", { host: "Bücher.example" });
    assert.equal(idn.status, 201, JSON.stringify(idn.json));
    assert.equal(idn.json.host, "xn--bcher-kva.example");
    assert.equal((await call(a, ownerA, "DELETE", "/domains/xn--bcher-kva.example")).status, 200);
  });

  test("another shop can neither take, verify nor remove a host this shop holds, and sees no trace of it", async () => {
    const taken = await call(b, ownerB, "POST", "/domains", { host });
    assert.equal(taken.status, 409);
    assert.match(JSON.stringify(taken.json), /TAKEN/);
    assert.equal((await call(b, ownerB, "POST", `/domains/${host}/verify`, {})).status, 404);
    assert.equal((await call(b, ownerB, "DELETE", `/domains/${host}`)).status, 404);
    assert.deepEqual((await call(b, ownerB, "GET", "/domains")).json.domains.map((d: Json) => d.host), []);
    assert.equal((await rows(a)).length, 1);
    assert.deepEqual(await rows(b), []);
  });

  test("verify fails with no TXT, a wrong TXT, or only a CNAME to the engine, and stamps the check", async () => {
    const check = async () => (await call(a, ownerA, "POST", `/domains/${host}/verify`, {})).json;
    const none = await check();
    assert.deepEqual([none.verified, none.pointedAtStore], [false, false]);
    assert.match(none.message, /No TXT record/);
    txt.set(`_archway-verify.${host}`, [["archway-verify=00000000000000000000000000000000"]]);
    assert.match((await check()).message, /does not hold/);
    // A CNAME to the engine alone proves nothing about who controls the name: a dangling subdomain could be claimed that way.
    txt.delete(`_archway-verify.${host}`);
    cname.set(host, ["engine.example.test."]);
    const pointed = await check();
    assert.deepEqual([pointed.verified, pointed.pointedAtStore], [false, true]);
    const [row] = await rows(a);
    assert.deepEqual([row.verified, row.verifiedAt === null, row.dnsCheckedAt !== null], [false, true, true]);
    assert.equal(await ask(host), 404);
    assert.deepEqual(await topics(a, "shop/domain_set"), [{ payload: { host, verified: false } }]);
  });

  test("a matching TXT (split into character strings) verifies it once, queues one event and opens the TLS ask", async () => {
    const [{ verificationToken }] = await rows(a);
    txt.set(`_archway-verify.${host}`, [["unrelated"], [verificationToken!.slice(0, 20), verificationToken!.slice(20)]]);
    const res = await call(a, ownerA, "POST", `/domains/${host}/verify`, {});
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual([res.json.verified, res.json.pointedAtStore], [true, true]);
    const [row] = await rows(a);
    assert.deepEqual([row.verified, row.verifiedAt !== null], [true, true]);
    assert.equal(await ask(host), 200);
    assert.equal(await ask(host.toUpperCase() + "."), 200);
    assert.deepEqual(await topics(a, "shop/domain_set"), [{ payload: { host, verified: false } }, { payload: { host, verified: true } }]);
    const again = await call(a, ownerA, "POST", `/domains/${host}/verify`, {});
    assert.deepEqual([again.status, again.json.verified], [200, true]);
    assert.equal((await topics(a, "shop/domain_set")).length, 2);
    assert.equal((await call(a, ownerA, "POST", "/domains", { host })).status, 409, "a connected domain is not added twice");
    assert.equal((await call(a, ownerA, "POST", `/domains/nope.${host}/verify`, {})).status, 404);
  });

  test("the permanent domain and the storefront's host cannot be removed, and a domain the platform bound can", async () => {
    // The seeded shop predates db/0844 and has no permanent domain: give it one.
    await a.t.db.update(shops).set({ myshopifyDomain: "permanent-a.myshopify.com" }).where(eq(shops.orgId, a.shop.orgId));
    const domain = "permanent-a.myshopify.com";
    const own = await call(a, ownerA, "DELETE", `/domains/${domain}`);
    assert.equal(own.status, 409, `${domain} ${JSON.stringify(own.json)}`);
    await a.ok("PATCH", "/settings", { urls: { storefrontUrl: `https://${host}` } });
    assert.equal((await call(a, ownerA, "DELETE", `/domains/${host}`)).status, 409);
    await a.ok("PATCH", "/settings", { urls: { storefrontUrl: null } });
    await a.t.db.insert(shopDomains).values({ orgId: a.shop.orgId, host: "platform-bound.example.com", verified: false });
    assert.equal((await call(a, ownerA, "POST", "/domains/platform-bound.example.com/verify", {})).status, 409, "the operator verifies what the operator bound");
    assert.equal((await call(a, ownerA, "DELETE", "/domains/platform-bound.example.com")).status, 200);
  });

  test("removing disconnects it once: the TLS ask closes, one event, a second removal is a 404, and another shop can then connect it", async () => {
    assert.equal((await call(a, ownerA, "DELETE", `/domains/${host}`)).status, 200);
    assert.equal(await ask(host), 404);
    assert.deepEqual((await topics(a, "shop/domain_remove", null)).map((e) => e.payload), [{ host: "xn--bcher-kva.example" }, { host: "platform-bound.example.com" }, { host }]);
    assert.equal((await call(a, ownerA, "DELETE", `/domains/${host}`)).status, 404);
    assert.equal((await topics(a, "shop/domain_remove", null)).length, 3);
    assert.equal((await call(b, ownerB, "POST", "/domains", { host })).status, 201);
  });

  test("a shop can hold at most 20 domains", async () => {
    for (let i = 0; i < 20; i++) assert.equal((await call(a, ownerA, "POST", "/domains", { host: `d${i}.limit-example.com` })).status, 201);
    assert.equal((await call(a, ownerA, "POST", "/domains", { host: "d20.limit-example.com" })).status, 409);
  });
});

describe("under a login that row-level security binds", () => {
  test("two shops in one database each see, add, verify and remove only their own domains", async (t) => {
    const { admin, app } = await restrictedTestDatabase(t, "domains_rls");
    const A = await seedShop(admin.db, {});
    const B = await seedShop(admin.db, {});
    const owner = (orgId: string) => ({ db: app.db, orgId, requestId: randomUUID(), requester: { kind: "person", id: "owner", role: "owner", display: "Owner", orgId } }) as never;
    const added = await addDomain(owner(A.orgId), { host: "rls.merchant-example.com" });
    assert.equal(added.status, 201);
    // The same host from B: its row is hidden from B's session, so the collision is found by the lookup function, not by the table.
    await assert.rejects(() => addDomain(owner(B.orgId), { host: "rls.merchant-example.com" }), { status: 409 });
    await assert.rejects(() => removeDomain(owner(B.orgId), { host: "rls.merchant-example.com" }), { status: 404 });
    await assert.rejects(() => verifyDomain(owner(B.orgId), { host: "rls.merchant-example.com" }), { status: 404 });
    // A shop's session cannot write another shop's row, nor read it.
    await assert.rejects(() => withOrg(B.orgId, () => app.db.insert(shopDomains).values({ orgId: A.orgId, host: "stolen.example.com", verified: true })), (e: unknown) => isPolicyViolation((e as { cause?: unknown }).cause));
    assert.deepEqual(await withOrg(B.orgId, () => app.db.select().from(shopDomains)), []);
    assert.equal((await withOrg(A.orgId, () => app.db.select().from(shopDomains))).length, 1);
    assert.equal((await removeDomain(owner(A.orgId), { host: "rls.merchant-example.com" })).status, 200);
    assert.deepEqual((await admin.db.select().from(shopDomains)), []);
    // An agent's or a staff member's key is refused by the executor itself.
    const staff = { db: app.db, orgId: A.orgId, requestId: randomUUID(), requester: { kind: "person", id: "s", role: "staff", display: "Staff", orgId: A.orgId } } as never;
    await assert.rejects(() => addDomain(staff, { host: "x.merchant-example.com" }), { status: 403 });
  });
});
