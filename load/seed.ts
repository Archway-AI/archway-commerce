// Seeds a large catalogue through the admin API, for load/run.ts.
// Usage (a fresh database named commerce_l*, migrated by scripts/db-reset.sh, and `node load/server.ts` running on it):
//   DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_l_big node load/seed.ts single
//   DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_l_multi node load/seed.ts multi
// single: 1 shop, 5,000 products x 3 variants, 200 collections (50 smart), metafields, a 50-item menu, 10 locations.
// multi:  50 shops x 500 products x 3 variants in one database. Both scales are flags: --shops --products --variants --collections --concurrency.
// Shops, their storefront tokens and the locations are inserted with SQL, because the admin API has no route that makes them. Everything else is
// an admin write, so it is governed, versioned and queues its outbox events like a merchant's would. Token of shop n: `load-token-<n>`.
// The admin writes of each shop use an owner's key made here for that shop: the shared admin token works in one configured shop only.
import { createHash } from "node:crypto";
import pg from "pg";
import { createDb } from "../src/db/client.ts";
import { createKey } from "../src/governance/keys.ts";
import { shopFor } from "./shops.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL (a database named commerce_l*)");
if (!/\/commerce_l[^/]*$/.test(new URL(url).pathname)) throw new Error("load/seed.ts only runs against databases named commerce_l*");
const [mode = "single", ...rest] = process.argv.slice(2);
const flag = (name: string, fallback: number) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? Number(rest[i + 1]) : fallback; };
const single = mode === "single";
if (!single && mode !== "multi") throw new Error("mode is `single` or `multi`");
const shops = flag("shops", single ? 1 : 50);
const productsPerShop = flag("products", single ? 5000 : 500);
const variantsPerProduct = flag("variants", 3);
const collectionsPerShop = flag("collections", single ? 200 : 20);
const smartPerShop = Math.round(collectionsPerShop / 4);
const locationsPerShop = single ? 10 : 2;
const concurrency = flag("concurrency", 12);
const apiBase = process.env.LOAD_URL ?? `http://127.0.0.1:${process.env.LOAD_PORT ?? 4715}`;
/** Each shop's owner key, by org id, made in createShops. Never printed. */
const ownerKeys = new Map<string, string>();

// A small deterministic generator, so two seeds of the same size give the same catalogue.
let state = 20261206;
const rand = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32);
const pick = <T>(list: readonly T[]) => list[Math.floor(rand() * list.length)];
const VENDORS = Array.from({ length: 20 }, (_, i) => `Vendor ${i + 1}`);
const TYPES = ["Shirt", "Hoodie", "Pants", "Shoes", "Hat", "Bag", "Socks", "Jacket", "Dress", "Skirt", "Belt", "Scarf", "Gloves", "Watch", "Mug"];
const TAGS = Array.from({ length: 30 }, (_, i) => `tag-${i + 1}`);
const COLORS = ["Red", "Blue", "Green", "Black", "White", "Grey"];
const SIZES = ["S", "M", "L", "XL"];
const WORDS = ["canvas", "linen", "wool", "classic", "studio", "field", "harbor", "summit", "ember", "north", "atlas", "cedar"];

async function api(method: string, path: string, body?: unknown): Promise<any> {
  const key = ownerKeys.get(/^\/admin\/v1\/orgs\/([^/]+)/.exec(path)?.[1] ?? "");
  if (!key) throw new Error(`no owner key for ${path}`);
  const res = await fetch(apiBase + path, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

/** Runs `task` over `items`, `limit` at a time. The first failure stops the run. */
async function each<T>(items: T[], limit: number, task: (item: T, index: number) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; await task(items[i], i); }
  }));
}

const pool = new pg.Pool({ connectionString: url, max: 2 });
const started = Date.now();
let calls = 0;
const call = (method: string, path: string, body?: unknown) => { calls++; return api(method, path, body); };

async function createShops() {
  const keyDb = createDb(url!, 1);
  for (let n = 0; n < shops; n++) {
    const s = shopFor(n);
    const [existing] = (await pool.query("select 1 from base.cm__shops where org_id = $1", [s.orgId])).rows;
    if (existing) throw new Error(`shop ${n} exists already: seed a fresh database`);
    await pool.query("insert into base.orgs (id, name) values ($1, $2)", [s.orgId, s.name]);
    await pool.query("insert into base.cm__shops (org_id, name, currency, storefront_token_sha256) values ($1, $2, 'USD', $3)",
      [s.orgId, s.name, createHash("sha256").update(s.token).digest("hex")]);
    for (let l = 0; l < locationsPerShop; l++) {
      await pool.query("insert into base.cm__locations (org_id, id, name, is_default) values ($1, $2, $3, $4)", [s.orgId, s.locationId(l), `Location ${l + 1}`, l === 0]);
    }
    ownerKeys.set(s.orgId, (await createKey(keyDb.db, { orgId: s.orgId, kind: "person", role: "owner", display: "load seeder" })).key);
  }
  await keyDb.pool.end();
}

type Made = { id: string; version: number; handle: string; variantIds: string[]; tags: string[] };

async function seedShop(n: number) {
  const { orgId, locationId } = shopFor(n);
  const org = `/admin/v1/orgs/${orgId}`;
  const made: Made[] = new Array(productsPerShop);

  // Products, their variants and their stock. A product's own writes run in order, products run side by side.
  await each(Array.from({ length: productsPerShop }, (_, i) => i), concurrency, async (i) => {
    const title = `${pick(WORDS)} ${pick(TYPES).toLowerCase()} ${i + 1}`;
    const tags = [pick(TAGS), pick(TAGS)].filter((t, k, all) => all.indexOf(t) === k);
    const type = pick(TYPES);
    const product = await call("POST", `${org}/products`, {
      title, handle: `${title.replaceAll(" ", "-")}`, vendor: pick(VENDORS), productType: type, tags,
      description: `A ${title} in ${pick(COLORS).toLowerCase()}, made by hand. ${pick(WORDS)} finish.`, status: "active",
    });
    const variantIds: string[] = [];
    const price = 1000 + Math.floor(rand() * 19) * 500;
    for (let v = 0; v < variantsPerProduct; v++) {
      const variant = await call("POST", `${org}/products/${product.id}/variants`, {
        priceMinor: price + v * 100, compareAtMinor: rand() < 0.2 ? price + 2000 : null, sku: `L${n}-${i + 1}-${v + 1}`,
        options: [{ name: "Size", value: SIZES[v % SIZES.length] }],
      });
      variantIds.push(variant.id);
      // Most variants are in stock, a tenth are sold out, so the `available` filter and its count have work to do.
      const onHand = rand() < 0.1 ? 0 : 5 + Math.floor(rand() * 95);
      await call("PUT", `${org}/variants/${variant.id}/stock`, { expectedVersion: variant.version, onHand, reason: "received", locationId: locationId(single && v === 1 ? 1 + (i % (locationsPerShop - 1)) : 0) });
    }
    made[i] = { id: product.id, version: product.version, handle: `${title.replaceAll(" ", "-")}`, variantIds, tags };
    if (single && i % 10 === 0) {
      await call("PUT", `${org}/metafields`, { metafields: [
        { ownerType: "PRODUCT", ownerId: product.id, namespace: "custom", key: "material", type: "single_line_text_field", value: pick(WORDS) },
        { ownerType: "PRODUCT", ownerId: product.id, namespace: "custom", key: "care", type: "single_line_text_field", value: "Wash cold" },
      ] });
    }
    if ((i + 1) % 500 === 0) console.log(`shop ${n}: ${i + 1}/${productsPerShop} products  ${Math.round((Date.now() - started) / 1000)}s  ${calls} calls`);
  });

  // Collections: the first `smartPerShop` are smart (their rules pull members in), the rest are manual with members added one by one.
  const collections: { id: string; version: number; handle: string }[] = [];
  await each(Array.from({ length: collectionsPerShop }, (_, i) => i), concurrency, async (i) => {
    const handle = `collection-${i + 1}`;
    const c = await call("POST", `${org}/collections`, { title: `Collection ${i + 1}`, handle, description: `Everything in collection ${i + 1}`, sortOrder: pick(["manual", "best_selling", "title", "price", "created"]) });
    collections[i] = { id: c.id, version: c.version, handle };
  });
  for (let i = 0; i < smartPerShop; i++) {
    const rule = i % 3 === 0 ? { column: "TAG", relation: "EQUALS", condition: TAGS[i % TAGS.length] }
      : i % 3 === 1 ? { column: "VENDOR", relation: "EQUALS", condition: VENDORS[i % VENDORS.length] }
      : { column: "TYPE", relation: "EQUALS", condition: TYPES[i % TYPES.length] };
    const c = collections[i];
    await call("PUT", `${org}/collections/${c.id}/rules`, { expectedVersion: c.version, ruleSet: { appliedDisjunctively: false, rules: [rule] } });
  }
  // Each manual collection holds up to 40 products, in manual order. A collection's version guards its members, so one collection's adds run in turn.
  const manual = collections.slice(smartPerShop);
  await each(manual, concurrency, async (c, k) => {
    let version = c.version;
    const members = Math.min(productsPerShop, 40);
    for (let m = 0; m < members; m++) {
      const product = made[(k * 37 + m * 11) % productsPerShop];
      version = (await call("PUT", `${org}/collections/${c.id}/products/${product.id}`, { expectedVersion: version })).version;
    }
  });

  // A menu of 50 items in two levels (10 groups of 4 links, plus the 10 groups).
  await call("POST", `${org}/menus`, { handle: "main-menu", title: "Main menu", items: Array.from({ length: 10 }, (_, g) => ({
    title: `Group ${g + 1}`, type: "HTTP", url: `https://example.com/group-${g + 1}`,
    items: Array.from({ length: 4 }, (_, k) => ({ title: `Link ${g + 1}.${k + 1}`, type: "HTTP", url: `https://example.com/group-${g + 1}/${k + 1}` })),
  })) });
  if (single) {
    await call("PUT", `${org}/metafields`, { metafields: [{ ownerType: "SHOP", ownerId: orgId, namespace: "custom", key: "announcement", type: "single_line_text_field", value: "Free shipping over 50" }] });
  }
}

await createShops();
console.log(`${mode}: ${shops} shop(s), ${productsPerShop} products x ${variantsPerProduct} variants each, ${collectionsPerShop} collections (${smartPerShop} smart), ${locationsPerShop} locations, concurrency ${concurrency}`);
if (single) await seedShop(0);
else await each(Array.from({ length: shops }, (_, n) => n), Math.min(4, concurrency), async (n) => { await seedShop(n); console.log(`shop ${n} done  ${Math.round((Date.now() - started) / 1000)}s`); });
await pool.query("analyze");
const [{ products, variants, collections }] = (await pool.query(
  "select (select count(*) from base.cm__products)::int products, (select count(*) from base.cm__variants)::int variants, (select count(*) from base.cm__collections)::int collections")).rows;
console.log(`done in ${Math.round((Date.now() - started) / 1000)}s: ${calls} admin calls, ${products} products, ${variants} variants, ${collections} collections`);
await pool.end();
