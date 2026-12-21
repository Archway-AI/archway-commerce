// Seeds a catalogue straight into Postgres for the catalog list benchmark (scripts/catalog-bench/bench.ts) and the list differential test
// (src/catalog/list-sql.test.ts). SQL inserts, not admin writes: 50,000 SKUs through the admin API take far longer than the questions need.
// The rows are what the storefront list reads: products, variants (prices, stock policy, stock), collections with positions, combined
// listings, and the search column the catalog write path keeps.
//
// `hard: true` makes the rows the list order finds hardest: titles, vendors and types that differ only in case or in non-ASCII letters
// (final sigma, dotted I, the Kelvin sign, astral and private-use characters), equal prices and timestamps, times with microseconds, products
// with no variants, drafts, products published in the future, and equal collection positions.
//
// `nonAscii: true` (--non-ascii) starts every title, vendor and type with a Cyrillic, Greek or CJK letter: no text has an ASCII start.
//
// Usage (a database with the migrations loaded): DATABASE_URL=... node scripts/catalog-bench/seed.ts [--products 25000] [--variants 2] [--collections 20] [--seed 1] [--org 1] [--non-ascii]
import { createHash } from "node:crypto";
import pg from "pg";

export type SeedOptions = { orgIndex: number; products: number; variantsPerProduct: number; collections: number; seed: number; hard?: boolean; nonAscii?: boolean };
export type SeededShop = { orgId: string; token: string; collectionHandles: string[] };

const WORDS = ["canvas", "linen", "wool", "classic", "studio", "field", "harbor", "summit", "ember", "north", "atlas", "cedar", "shirt", "sweatshirt", "t-shirt"];
const VENDORS = Array.from({ length: 20 }, (_, i) => `Vendor ${i + 1}`);
const TYPES = ["Shirt", "Hoodie", "Pants", "Shoes", "Hat", "Bag", "Socks", "Jacket"];
// A shop in a script other than Latin: every title, vendor and type starts with a letter above ASCII, so none has an ASCII start.
const NON_ASCII_WORDS = ["Футболка", "футболка", "Рубашка", "Свитер", "Ζακέτα", "Παντελόνι", "σακίδιο", "シャツ", "帽子", "外套", "Ёлка", "Ωμέγα"];
const NON_ASCII_VENDORS = Array.from({ length: 20 }, (_, i) => `${["Мастерская", "Εργαστήρι", "工房"][i % 3]} ${i + 1}`);
const NON_ASCII_TYPES = ["Рубашки", "Худи", "Брюки", "Обувь", "Καπέλα", "Τσάντες", "靴下", "上着"];
// Pieces that make string order hard: case pairs, letters whose lower case differs between JS and a database's lower(), letters above U+FFFF and
// in U+E000..U+FFFF (UTF-16 and code point order disagree there), digits and punctuation around the letters.
const HARD = [
  "a", "A", "z", "Z", "é", "É", "ß", "ẞ", "İ", "ı", "I", "i", "Σ", "σ", "ς", "ΑΣ", "ΣΑ", "Σ'", "AΣ.", "K", "Å", "Ǆ", "ǅ", "ǆ",
  "😀", "𝐀", "", "Ａ", "ａ", "Ⅻ", "ⓐ", "Ⓐ", "ﬃ", "ŉ", " ", "-", "_", "~", "0", "9", "{", "é", "İ̇", "Ω", "ω", "ǰ", "Ⴀ", "Ⰰ",
];

export const seededOrgId = (n: number) => `00000000-0000-4000-8000-${(0xca7a0000 + n).toString(16).padStart(12, "0")}`;
export const seededToken = (n: number) => `catalog-bench-token-${n}`;
const uuid = (org: number, kind: number, n: number) => `${(0xca7a0000 + org).toString(16).padStart(8, "0")}-${kind.toString(16).padStart(4, "0")}-4000-8000-${n.toString(16).padStart(12, "0")}`;

export async function seedCatalog(client: pg.ClientBase | pg.Pool, o: SeedOptions): Promise<SeededShop> {
  let state = (o.seed * 2654435761) >>> 0 || 1;
  const rand = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32);
  const int = (n: number) => Math.floor(rand() * n);
  const pick = <T>(list: readonly T[]) => list[int(list.length)];
  const orgId = seededOrgId(o.orgIndex);
  const token = seededToken(o.orgIndex);
  const locationId = uuid(o.orgIndex, 9, 1);

  await client.query("insert into base.orgs (id, name) values ($1, $2)", [orgId, `Catalog bench ${o.orgIndex}`]);
  await client.query("insert into base.cm__shops (org_id, name, currency, storefront_token_sha256) values ($1, $2, 'USD', $3)",
    [orgId, `Catalog bench ${o.orgIndex}`, createHash("sha256").update(token).digest("hex")]);
  await client.query("insert into base.cm__locations (org_id, id, name, is_default) values ($1, $2, 'Warehouse', true)", [orgId, locationId]);

  const hardText = (len: number) => Array.from({ length: len }, () => pick(HARD)).join("");
  const text = (words: number) => Array.from({ length: words }, () => pick(WORDS)).join(" ");
  const casing = (s: string) => [s, s.toUpperCase(), s[0].toUpperCase() + s.slice(1)][int(3)];
  const epoch = Date.UTC(2024, 0, 1);
  const instants = Array.from({ length: o.hard ? 12 : 0 }, () => epoch + int(1e9));
  // A time with microseconds, as Postgres stores it: the list order compares milliseconds, so sub-millisecond differences are ties.
  const instant = () => {
    const ms = o.hard && rand() < 0.6 ? pick(instants) : epoch + int(3e10);
    return `${new Date(ms).toISOString().slice(0, -1)}${String(int(1000)).padStart(3, "0")}Z`;
  };

  const products: unknown[][] = Array.from({ length: 14 }, () => []);
  const used = new Set<number>();
  const legacyIds: number[] = [];
  for (let i = 0; i < o.products; i++) {
    let legacy: number;
    do legacy = o.hard ? 1 + int(4 * o.products) : 7_000_000_000_000 + int(1e12); while (used.has(legacy));
    used.add(legacy);
    legacyIds.push(legacy);
    const title = o.hard ? (rand() < 0.5 ? hardText(1 + int(4)) : casing(pick(WORDS)) + (rand() < 0.5 ? hardText(1) : ""))
      : o.nonAscii ? `${pick(NON_ASCII_WORDS)} ${text(1)} ${i}` : `${casing(text(2))} ${i}`;
    const status = rand() < (o.hard ? 0.15 : 0.03) ? pick(["draft", "archived"]) : "active";
    const published = rand() < 0.5 ? null : new Date(epoch + (rand() < (o.hard ? 0.1 : 0.01) ? 5e11 * 40 : int(3e10))).toISOString();
    const row = [
      uuid(o.orgIndex, 1, i), legacy, `p-${i}`, title, text(8),
      o.hard ? pick([...VENDORS.slice(0, 3), "vendor 1", "VENDOR 1", "", hardText(2)]) : pick(o.nonAscii ? NON_ASCII_VENDORS : VENDORS),
      o.hard ? pick([...TYPES.slice(0, 3), "shirt", "SHIRT", "", hardText(2)]) : pick(o.nonAscii ? NON_ASCII_TYPES : TYPES),
      `{${pick(["sale", "new", "core"])},${pick(["summer", "winter"])}}`, status, published, instant(), instant(), null,
    ];
    row.forEach((v, k) => products[k].push(v));
  }
  const cols = "id, legacy_id, handle, title, description, vendor, product_type, tags, status, published_at, created_at, updated_at, combined_listing_parent_id";
  for (let from = 0; from < o.products; from += 5000) {
    const part = products.slice(0, 13).map((c) => c.slice(from, from + 5000));
    await client.query(`insert into base.cm__products (org_id, ${cols}, search)
      select $1, x.id, x.legacy_id, x.handle, x.title, x.description, x.vendor, x.product_type, x.tags::text[], x.status, x.published_at, x.created_at,
        x.updated_at, x.combined_listing_parent_id, to_tsvector('simple', x.title || ' ' || x.description || ' ' || x.vendor || ' ' || x.product_type || ' ' || array_to_string(x.tags::text[], ' '))
      from unnest($2::uuid[], $3::bigint[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::timestamptz[], $12::timestamptz[], $13::timestamptz[], $14::uuid[])
        as x(id, legacy_id, handle, title, description, vendor, product_type, tags, status, published_at, created_at, updated_at, combined_listing_parent_id)`,
      [orgId, ...part]);
  }
  // Combined listings: about one product in fifty becomes a child of an earlier one (a parent's listing shows its children's variants and prices).
  const children: [string, string][] = [];
  for (let i = 1; i < o.products; i++) if (rand() < 0.02) children.push([uuid(o.orgIndex, 1, i), uuid(o.orgIndex, 1, int(i))]);
  if (children.length) {
    await client.query(`update base.cm__products p set combined_listing_parent_id = x.parent from unnest($2::uuid[], $3::uuid[]) as x(child, parent)
      where p.org_id = $1 and p.id = x.child`, [orgId, children.map((c) => c[0]), children.map((c) => c[1])]);
  }

  const variants: unknown[][] = Array.from({ length: 10 }, () => []);
  const stock: [string, number][] = [];
  let vn = 0;
  for (let i = 0; i < o.products; i++) {
    const count = o.hard ? int(o.variantsPerProduct + 2) : o.variantsPerProduct;
    for (let k = 0; k < count; k++) {
      const id = uuid(o.orgIndex, 2, vn);
      const tracked = rand() < 0.7;
      const policy = rand() < 0.15 ? "continue" : "deny";
      const price = o.hard ? pick([0, 500, 1000, 1000, 2500, 99999]) : 500 + int(20000);
      [id, 900_000_000_000 + vn, uuid(o.orgIndex, 1, i), `V${k}`, `SKU-${o.orgIndex}-${vn}`, k + 1, price, "USD", policy, tracked]
        .forEach((v, c) => variants[c].push(v));
      if (tracked && rand() < 0.6) stock.push([id, int(20)]);
      vn++;
    }
  }
  for (let from = 0; from < vn; from += 10000) {
    await client.query(`insert into base.cm__variants (org_id, id, legacy_id, product_id, title, sku, position, price_minor, currency, inventory_policy, inventory_tracked)
      select $1, x.* from unnest($2::uuid[], $3::bigint[], $4::uuid[], $5::text[], $6::text[], $7::int[], $8::bigint[], $9::text[], $10::text[], $11::boolean[])
        as x(id, legacy_id, product_id, title, sku, position, price_minor, currency, inventory_policy, inventory_tracked)`,
    [orgId, ...variants.map((c) => c.slice(from, from + 10000))]);
  }
  for (let from = 0; from < stock.length; from += 10000) {
    const part = stock.slice(from, from + 10000);
    await client.query(`insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand)
      select $1, x.v, $2, x.n from unnest($3::uuid[], $4::int[]) as x(v, n)`, [orgId, locationId, part.map((s) => s[0]), part.map((s) => s[1])]);
  }

  // Collections. The first holds every product (a shop's "all" or front page); each other one about a fifth, with random positions.
  const handles: string[] = [];
  const orders = ["manual", "best_selling", "title", "price", "created"];
  for (let c = 0; c < o.collections; c++) {
    const id = uuid(o.orgIndex, 3, c);
    const handle = c === 0 ? "all" : `collection-${c}`;
    handles.push(handle);
    await client.query("insert into base.cm__collections (org_id, id, legacy_id, handle, title, sort_order) values ($1, $2, $3, $4, $5, $6)",
      [orgId, id, 800_000_000_000 + c, handle, `Collection ${c}`, c === 0 ? "manual" : orders[c % orders.length]]);
    const members: number[] = [];
    for (let i = 0; i < o.products; i++) if (c === 0 || rand() < 0.2) members.push(i);
    const positions = members.map((_, k) => (o.hard ? int(Math.max(2, members.length / 2)) : k + 1));
    for (let from = 0; from < members.length; from += 10000) {
      await client.query(`insert into base.cm__collection_products (org_id, collection_id, product_id, position)
        select $1, $2, x.p, x.n from unnest($3::uuid[], $4::int[]) as x(p, n)`,
      [orgId, id, members.slice(from, from + 10000).map((i) => uuid(o.orgIndex, 1, i)), positions.slice(from, from + 10000)]);
    }
  }
  return { orgId, token, collectionHandles: handles };
}

/**
 * Small lists in the big shop, which a list query must not pay for the whole shop to read (bench.ts): a collection of five products sorted by
 * price ("tiny-price"), and three products of one vendor ("RareVendor").
 */
async function seedSmallLists(client: pg.ClientBase, orgIndex: number) {
  const orgId = seededOrgId(orgIndex);
  const collection = uuid(orgIndex, 3, 0xfff);
  await client.query("insert into base.cm__collections (org_id, id, legacy_id, handle, title, sort_order) values ($1, $2, $3, 'tiny-price', 'Tiny', 'price')",
    [orgId, collection, 800_000_000_000 + 0xfff]);
  await client.query(`insert into base.cm__collection_products (org_id, collection_id, product_id, position)
    select $1, $2, p.id, row_number() over (order by p.legacy_id) from base.cm__products p where p.org_id = $1 and p.handle in ('p-11', 'p-222', 'p-3333', 'p-4444', 'p-15555')`,
  [orgId, collection]);
  await client.query("update base.cm__products set vendor = 'RareVendor' where org_id = $1 and handle in ('p-17', 'p-1717', 'p-17171')", [orgId]);
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL to a database with the migrations loaded");
  const args = process.argv.slice(2);
  const flag = (name: string, fallback: number) => { const i = args.indexOf(`--${name}`); return i >= 0 ? Number(args[i + 1]) : fallback; };
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const started = Date.now();
  const opts = { orgIndex: flag("org", 1), products: flag("products", 25000), variantsPerProduct: flag("variants", 2), collections: flag("collections", 20), seed: flag("seed", 1), nonAscii: args.includes("--non-ascii") };
  await client.query("begin");
  const shop = await seedCatalog(client, opts);
  await seedSmallLists(client, opts.orgIndex);
  await client.query("commit");
  await client.query("analyze");
  console.log(`seeded org ${shop.orgId}: ${opts.products} products x ${opts.variantsPerProduct} variants, ${opts.collections} collections in ${Date.now() - started} ms`);
  await client.end();
}
