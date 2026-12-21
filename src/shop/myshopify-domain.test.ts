// GR-21: a shop's permanent app-facing domain (cm__shops.myshopify_domain, db/0844 and db/0845). Minted once when the platform creates the shop
// (named by the caller, or `<handle>.<ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX or myshopify.com>`), unique, and never changed by a later public URL,
// shop domain setting or details edit. A shop made before it keeps the old fallback until the backfill (db/0844) names it.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { splitStatements } from "../db/migration-sql.ts";
import { shops, shopSettingsRows } from "../db/schema.ts";
import { createShopApp } from "../server.ts";
import { shopDomainOf } from "./domain.ts";
import { canonicalShopDomainSuffix, dnsHostname, shopInput } from "./executors.ts";
import { platformShopRoutes } from "./platform.ts";

type Json = any;
const PLATFORM_KEY = "cmplat_" + randomBytes(32).toString("base64url");
const ENV_KEYS = ["ARCHWAY_PLATFORM_ADMIN_KEY", "ARCHWAY_SECRETS_KEY", "ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX"] as const;
const handle = (tag: string) => `${tag}-${randomBytes(4).toString("hex")}`;

describe("the domain rules (no database)", () => {
  test("a hostname is lower-case DNS with two labels or more: no IP, scheme, port, path or credentials", () => {
    assert.equal(dnsHostname("Shop-One.Example.COM."), "shop-one.example.com");
    for (const bad of ["localhost", "1.2.3.4", "https://a.example.com", "a.example.com:443", "a.example.com/x", "user@a.example.com", "-a.example.com", "a..example.com", `${"a".repeat(64)}.example.com`, "", 7, null]) {
      assert.equal(dnsHostname(bad), null, String(bad));
    }
  });

  test("the canonical suffix: myshopify.com by default, the operator's own zone when set, refused when not a DNS name", () => {
    assert.equal(canonicalShopDomainSuffix({}), "myshopify.com");
    assert.equal(canonicalShopDomainSuffix({ ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX: ".Commerce.Example.com" }), "commerce.example.com");
    assert.throws(() => canonicalShopDomainSuffix({ ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX: "https://x.example.com" }), /not a DNS name/);
    assert.equal(shopInput({ name: "A", handle: "a-shop" }, {}).myshopifyDomain, "a-shop.myshopify.com");
    assert.equal(shopInput({ name: "A", handle: "a-shop" }, { ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX: "commerce.example.com" }).myshopifyDomain, "a-shop.commerce.example.com");
    assert.equal(shopInput({ name: "A", handle: "a-shop", myshopifyDomain: "Named.Example.com" }, {}).myshopifyDomain, "named.example.com");
    assert.throws(() => shopInput({ name: "A", handle: "a".repeat(64) }, {}), /too long to name a domain/, "a handle longer than one DNS label cannot be minted");
  });
});

describe("a shop's permanent domain (GR-21)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Hono;
  const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

  const platform = async (method: string, path: string, body?: unknown, routes: Pick<Hono, "request"> = app) => {
    const res = await routes.request(`/admin/v1/platform${path}`, {
      method, headers: { authorization: `Bearer ${PLATFORM_KEY}`, "content-type": "application/json", "idempotency-key": randomUUID() },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const staff = async (orgId: string, key: string, method: string, path: string, body?: unknown) => {
    const res = await app.request(`/admin/v1/orgs/${orgId}${path}`, {
      method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "idempotency-key": randomUUID() },
      ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
    });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const stored = async (orgId: string) => (await t.db.select({ d: shops.myshopifyDomain }).from(shops).where(eq(shops.orgId, orgId)))[0]?.d;
  const setUrls = (orgId: string, settings: Record<string, string>) =>
    t.db.insert(shopSettingsRows).values({ orgId, settings }).onConflictDoUpdate({ target: shopSettingsRows.orgId, set: { settings } });

  before(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    process.env.ARCHWAY_PLATFORM_ADMIN_KEY = PLATFORM_KEY;
    process.env.ARCHWAY_SECRETS_KEY = Buffer.alloc(32, 5).toString("base64");
    delete process.env.ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX;
    t = await testDatabase("myshopifydomain");
    app = await createShopApp(t.db) as unknown as Hono;
  });
  after(async () => {
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    await t?.drop();
  });

  test("created with <handle>.myshopify.com by default, returned by the create and by the listing", async () => {
    const h = handle("plain");
    const made = await platform("POST", "/shops", { name: "Plain", handle: h });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    assert.equal(made.json.myshopifyDomain, `${h}.myshopify.com`);
    assert.equal(await stored(made.json.orgId), `${h}.myshopify.com`);
    const listed = (await platform("GET", "/shops")).json.shops.find((s: Json) => s.orgId === made.json.orgId);
    assert.equal(listed.myshopifyDomain, `${h}.myshopify.com`);
  });

  test("ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX mints <handle>.<suffix>; a suffix that is not a DNS name refuses the create", async () => {
    const hosted = platformShopRoutes(t.db, PLATFORM_KEY, undefined, { env: { ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX: "commerce.example.com" } });
    const h = handle("hosted");
    const made = await platform("POST", "/shops", { name: "Hosted", handle: h }, hosted);
    assert.equal(made.status, 201, JSON.stringify(made.json));
    assert.equal(made.json.myshopifyDomain, `${h}.commerce.example.com`);
    const broken = platformShopRoutes(t.db, PLATFORM_KEY, undefined, { env: { ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX: "not a suffix" } });
    const refused = await platform("POST", "/shops", { name: "Broken", handle: handle("broken") }, broken);
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.match(JSON.stringify(refused.json), /NOT_CONFIGURED/);
  });

  test("a named domain is lower-cased and checked; a taken domain or handle is a 409 that names its field", async () => {
    const named = `Named-${randomBytes(3).toString("hex")}.Example.com`;
    const made = await platform("POST", "/shops", { name: "Named", handle: handle("named"), myshopifyDomain: named });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    assert.equal(made.json.myshopifyDomain, named.toLowerCase());
    for (const bad of ["https://x.example.com", "x.example.com:8443", "10.0.0.1", "127.0.0.1", "x.example.com/path", "single", "a@b.example.com"]) {
      const res = await platform("POST", "/shops", { name: "Bad", handle: handle("bad"), myshopifyDomain: bad });
      assert.equal(res.status, 400, bad);
      assert.match(JSON.stringify(res.json), /myshopifyDomain/, bad);
    }
    const domainTaken = await platform("POST", "/shops", { name: "Again", handle: handle("again"), myshopifyDomain: named.toUpperCase() });
    assert.equal(domainTaken.status, 409, JSON.stringify(domainTaken.json));
    assert.match(JSON.stringify(domainTaken.json), /myshopifyDomain/);
    assert.match(JSON.stringify(domainTaken.json), /TAKEN/);
    const h = handle("dup");
    assert.equal((await platform("POST", "/shops", { name: "Dup", handle: h })).status, 201);
    const handleTaken = await platform("POST", "/shops", { name: "Dup", handle: h, myshopifyDomain: `${h}-other.example.com` });
    assert.equal(handleTaken.status, 409);
    assert.match(JSON.stringify(handleTaken.json), /"handle"/);
  });

  test("permanent: a new public URL or shop domain setting changes nothing apps see, and no details or settings write can change it", async () => {
    const h = handle("perm");
    const made = await platform("POST", "/shops", { name: "Perm", handle: h });
    const { orgId, staffKey } = made.json;
    const domain = `${h}.myshopify.com`;
    await setUrls(orgId, { "urls.publicUrl": "https://moved.example.net", "urls.shopDomain": "renamed.myshopify.com" });
    assert.equal(await shopDomainOf(t.db, orgId), domain, "webhooks and OAuth still name the permanent domain");
    const gql = await app.request("/admin/api/2026-10/graphql.json", { method: "POST", headers: { "x-shopify-access-token": staffKey, "content-type": "application/json" }, body: JSON.stringify({ query: "{ shop { myshopifyDomain } }" }) });
    assert.equal(gql.status, 200);
    assert.equal(((await gql.json()) as Json).data.shop.myshopifyDomain, domain, "Admin GraphQL Shop.myshopifyDomain");
    const domains = await staff(orgId, staffKey, "GET", "/domains?view=summary");
    assert.equal(domains.status, 200, JSON.stringify(domains.json));
    assert.equal(domains.json.shopDomain, domain, "Settings > Domains");
    for (const [method, path, body] of [
      ["PATCH", "/shop/details", { myshopifyDomain: "stolen.myshopify.com" }],
      ["PATCH", "/shop", { myshopifyDomain: "stolen.myshopify.com" }],
      ["PATCH", "/settings", { urls: { myshopifyDomain: "stolen.myshopify.com" } }],
    ] as const) {
      const res = await staff(orgId, staffKey, method, path, body);
      assert.equal(res.status, 400, `${method} ${path}: ${JSON.stringify(res.json)}`);
    }
    assert.equal(await stored(orgId), domain);
    // The platform cannot bind this shop's permanent domain to another shop as a custom domain; the shop itself may list it.
    const other = await platform("POST", "/shops", { name: "Other", handle: handle("other") });
    const stolen = await platform("POST", `/shops/${other.json.orgId}/domains`, { host: domain, verified: true });
    assert.equal(stolen.status, 409, JSON.stringify(stolen.json));
    assert.equal((await platform("POST", `/shops/${orgId}/domains`, { host: domain, verified: true })).status, 200);
  });

  test("a host another shop has bound as a custom domain, verified or pending, is never a new shop's permanent domain (409 TAKEN)", async () => {
    const holder = await platform("POST", "/shops", { name: "Holder", handle: handle("holder") });
    assert.equal(holder.status, 201, JSON.stringify(holder.json));
    for (const verified of [true, false]) {
      const host = `bound-${verified ? "v" : "p"}-${randomBytes(3).toString("hex")}.example.com`;
      assert.equal((await platform("POST", `/shops/${holder.json.orgId}/domains`, { host, verified })).status, 200);
      const h = handle("stealer");
      const refused = await platform("POST", "/shops", { name: "Stealer", handle: h, myshopifyDomain: host.toUpperCase() });
      assert.equal(refused.status, 409, JSON.stringify(refused.json));
      assert.match(JSON.stringify(refused.json), /"myshopifyDomain"/);
      assert.match(JSON.stringify(refused.json), /TAKEN/);
      assert.equal((await t.pool.query("select 1 from base.cm__shops where handle = $1", [h])).rows.length, 0, "nothing of the refused shop is left");
    }
  });

  test("the platform cannot bind another shop's permanent domain as a custom domain (409 TAKEN on host)", async () => {
    const owner = await platform("POST", "/shops", { name: "Owner", handle: handle("owner") });
    const other = await platform("POST", "/shops", { name: "Thief", handle: handle("thief") });
    for (const verified of [true, false]) {
      const res = await platform("POST", `/shops/${other.json.orgId}/domains`, { host: owner.json.myshopifyDomain, verified });
      assert.equal(res.status, 409, JSON.stringify(res.json));
      assert.match(JSON.stringify(res.json), /"host"/);
      assert.match(JSON.stringify(res.json), /TAKEN/);
    }
  });

  test("the database keeps the domain: no IPv4 address, and no UPDATE changes it once set (a null may be filled once)", async () => {
    const shop = await seedShop(t.db);
    await assert.rejects(t.pool.query("update base.cm__shops set myshopify_domain = '127.0.0.1' where org_id = $1", [shop.orgId]), /cm__shops_myshopify_domain_ck/);
    const domain = `${handle("fill")}.myshopify.com`;
    await t.pool.query("update base.cm__shops set myshopify_domain = $2 where org_id = $1", [shop.orgId, domain]);
    assert.equal(await stored(shop.orgId), domain, "a null is filled once");
    for (const next of ["renamed.myshopify.com", null]) {
      await assert.rejects(t.pool.query("update base.cm__shops set myshopify_domain = $2 where org_id = $1", [shop.orgId, next]), /immutable once set/, String(next));
    }
    await t.pool.query("update base.cm__shops set myshopify_domain = $2, name = 'Same domain' where org_id = $1", [shop.orgId, domain]);
    assert.equal(await stored(shop.orgId), domain, "writing the same value is no change");
    const made = await platform("POST", "/shops", { name: "Made", handle: handle("made") });
    await assert.rejects(t.pool.query("update base.cm__shops set myshopify_domain = 'moved.example.com' where org_id = $1", [made.json.orgId]), /immutable once set/);
  });

  test("a shop made before db/0844 (no permanent domain) keeps the fallback: shop domain setting, public URL host, then handle", async () => {
    const shop = await seedShop(t.db);
    const [row] = await t.db.select({ handle: shops.handle, d: shops.myshopifyDomain }).from(shops).where(eq(shops.orgId, shop.orgId));
    assert.equal(row.d, null);
    assert.equal(await shopDomainOf(t.db, shop.orgId), `${row.handle ?? shop.orgId}.myshopify.com`, "as before db/0844: the handle, or the org id for a row with none");
    await setUrls(shop.orgId, { "urls.publicUrl": "https://Legacy.Example.org/path" });
    assert.equal(await shopDomainOf(t.db, shop.orgId), "legacy.example.org");
    await setUrls(shop.orgId, { "urls.publicUrl": "https://legacy.example.org", "urls.shopDomain": "Legacy.myshopify.com" });
    assert.equal(await shopDomainOf(t.db, shop.orgId), "legacy.myshopify.com");
  });

  test("the db/0844 backfill freezes what each legacy shop's apps already see, skips collisions and invalid names, and replays as a no-op", async () => {
    const run = randomBytes(3).toString("hex");
    const seeded = async (h: string, settings?: Record<string, string>) => {
      const shop = await seedShop(t.db);
      await t.db.update(shops).set({ handle: h, myshopifyDomain: null }).where(eq(shops.orgId, shop.orgId));
      if (settings) await setUrls(shop.orgId, settings);
      return shop.orgId;
    };
    const bySetting = await seeded(`bf-set-${run}`, { "urls.shopDomain": `BF-Set-${run}.myshopify.com` });
    const byUrl = await seeded(`bf-url-${run}`, { "urls.publicUrl": `https://shop-${run}.example.org/x` });
    const byHandle = await seeded(`bf-handle-${run}`);
    const badSetting = await seeded(`bf-bad-${run}`, { "urls.shopDomain": "localhost" });
    const ipUrl = await seeded(`bf-ip-${run}`, { "urls.shopDomain": "127.0.0.1", "urls.publicUrl": "https://10.0.0.7:8443/shop" });
    const twinA = await seeded(`bf-twin-a-${run}`, { "urls.shopDomain": `twin-${run}.myshopify.com` });
    const twinB = await seeded(`bf-twin-b-${run}`, { "urls.shopDomain": `twin-${run}.myshopify.com` });
    const holder = await seeded(`bf-holder-${run}`);
    await t.db.update(shops).set({ myshopifyDomain: `bf-claimed-${run}.myshopify.com` }).where(eq(shops.orgId, holder));
    const claimed = await seeded(`bf-claimed-${run}`);
    const sql = readFileSync(new URL("../../db/0844_shop_myshopify_domain.sql", import.meta.url), "utf8");
    await t.pool.query(sql);
    assert.equal(await stored(bySetting), `bf-set-${run}.myshopify.com`, "the stored shop domain setting, lower-cased");
    assert.equal(await stored(byUrl), `shop-${run}.example.org`, "the host of the stored public URL");
    assert.equal(await stored(byHandle), `bf-handle-${run}.myshopify.com`, "the handle under myshopify.com");
    assert.equal(await stored(badSetting), `bf-bad-${run}.myshopify.com`, "an invalid setting falls through to the next candidate");
    assert.equal(await stored(ipUrl), `bf-ip-${run}.myshopify.com`, "an IPv4 setting or public URL host is no domain: the handle names it");
    assert.equal(await stored(twinA), null, "two shops that would share a name get none");
    assert.equal(await stored(twinB), null);
    assert.equal(await stored(claimed), null, "a name another shop holds is not taken");
    assert.equal(await stored(holder), `bf-claimed-${run}.myshopify.com`);
    const before = (await t.pool.query("select org_id, myshopify_domain from base.cm__shops order by org_id")).rows;
    await t.pool.query(sql);
    // A no-transaction file runs a statement at a time, as the runner sends it; on the admin role, which owns the table.
    for (const statement of splitStatements(readFileSync(new URL("../../db/0845_shop_myshopify_domain_unique_ix.sql", import.meta.url), "utf8"))) await t.pool.query(statement);
    assert.deepEqual((await t.pool.query("select org_id, myshopify_domain from base.cm__shops order by org_id")).rows, before, "a replay changes nothing");
    const { rows: [ix] } = await t.pool.query("select indisvalid, indisunique from pg_index where indexrelid = 'base.cm__shops_myshopify_domain_ux'::regclass");
    assert.deepEqual(ix, { indisvalid: true, indisunique: true });
    await assert.rejects(t.pool.query("update base.cm__shops set myshopify_domain = 'UPPER.example.com' where org_id = $1", [twinA]), /cm__shops_myshopify_domain_ck/);
    await assert.rejects(t.pool.query("update base.cm__shops set myshopify_domain = $2 where org_id = $1", [twinA, `bf-handle-${run}.myshopify.com`]), /cm__shops_myshopify_domain_ux/);
  });

  test("the db/0844 backfill never names a shop by a host another shop holds in cm__domains, verified or pending (the trigger could not undo it)", async () => {
    const run = randomBytes(3).toString("hex");
    const legacy = async (h: string, settings?: Record<string, string>) => {
      const shop = await seedShop(t.db);
      await t.db.update(shops).set({ handle: h, myshopifyDomain: null }).where(eq(shops.orgId, shop.orgId));
      if (settings) await setUrls(shop.orgId, settings);
      return shop.orgId;
    };
    // Shop A owns custom domain taken-<run>.myshopify.com (verified) and a pending one; it already has its own permanent domain.
    const shopA = (await seedShop(t.db)).orgId;
    await t.db.update(shops).set({ myshopifyDomain: `a-${run}.myshopify.com` }).where(eq(shops.orgId, shopA));
    await t.pool.query("insert into base.cm__domains (host, org_id, verified) values ($1, $3, true), ($2, $3, false)",
      [`taken-${run}.myshopify.com`, `pending-${run}.example.org`, shopA]);
    const shopB = await legacy(`taken-${run}`);
    const byPending = await legacy(`bf-pend-${run}`, { "urls.shopDomain": `pending-${run}.example.org` });
    // A shop's own cm__domains row is no obstacle to its own name.
    const own = await legacy(`own-${run}`);
    await t.pool.query("insert into base.cm__domains (host, org_id, verified) values ($1, $2, true)", [`own-${run}.myshopify.com`, own]);

    const sql = readFileSync(new URL("../../db/0844_shop_myshopify_domain.sql", import.meta.url), "utf8");
    await t.pool.query(sql);
    assert.equal(await stored(shopB), null, "shop B never takes shop A's verified custom domain");
    assert.equal(await stored(byPending), null, "nor a host shop A holds pending verification");
    assert.equal(await stored(own), `own-${run}.myshopify.com`, "a shop's own custom domain may be its permanent one");
    assert.equal(await stored(shopA), `a-${run}.myshopify.com`);
    // Shop B's null can still be filled once, by hand, with a name no one holds.
    await t.pool.query("update base.cm__shops set myshopify_domain = $2 where org_id = $1", [shopB, `taken-${run}-b.myshopify.com`]);
    assert.equal(await stored(shopB), `taken-${run}-b.myshopify.com`);
  });
});
