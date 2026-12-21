// Makes the order-path bench database: CREATE DATABASE (never DROP: it refuses a name that exists), every migration and the tenant RLS activation
// through psql, then the 50 shops of shops.ts straight into Postgres with scripts/catalog-bench/seed.ts (seed 1 per shop, so two setups give the same
// catalogue), each with flat shipping, the URLs and publishable key the checkout page needs, and ANALYZE.
// Usage: DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/commerce_t_bench1_<suffix> node scripts/bench/order-path/setup.ts
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { seedCatalog } from "../../catalog-bench/seed.ts";
import { SHOPS, TOTAL_SKUS, VARIANTS_PER_PRODUCT } from "./shops.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL");
const parsed = new URL(url);
const name = parsed.pathname.slice(1);
if (!/^commerce_t_[a-z0-9]+_[a-z0-9_]+$/.test(name)) throw new Error("the bench database must be named commerce_t_<lane>_<suffix>");
if (!["127.0.0.1", "localhost"].includes(parsed.hostname)) throw new Error("the bench database must be on loopback");
const started = Date.now();
const env = { ...process.env, LC_ALL: "C.UTF-8" };

const admin = new pg.Client({ connectionString: Object.assign(new URL(url), { pathname: "/postgres" }).toString() });
await admin.connect();
if ((await admin.query("select 1 from pg_database where datname = $1", [name])).rowCount) throw new Error(`${name} exists already: pick a new suffix`);
await admin.query(`create database "${name}"`);
await admin.end();

const root = new URL("../../../", import.meta.url);
const list = spawnSync("node", ["scripts/lib/commerce-migrations.ts"], { cwd: root, encoding: "utf8" });
if (list.status !== 0) throw new Error(list.stderr);
const files = [...list.stdout.trim().split("\n"), fileURLToPath(new URL("db/activation/tenant_rls.sql", root))];
for (const file of files) {
  const r = spawnSync("psql", [url, "-v", "ON_ERROR_STOP=1", "-q"], { input: readFileSync(file), env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${file}: ${r.stderr}`);
}
console.log(`${name}: ${files.length} migration files in ${Math.round((Date.now() - started) / 1000)} s`);

const client = new pg.Client({ connectionString: url });
await client.connect();
await client.query("begin");
for (const s of SHOPS) {
  await seedCatalog(client, { orgIndex: s.n, products: s.products, variantsPerProduct: VARIANTS_PER_PRODUCT, collections: s.collections, seed: 1, nonAscii: s.nonAscii });
  await client.query("update base.cm__shops set flat_shipping_minor = 500 where org_id = $1", [s.orgId]);
  await client.query("insert into base.cm__shop_settings (org_id, settings) values ($1, $2)",
    [s.orgId, { "urls.publicUrl": "http://127.0.0.1", "urls.storefrontUrl": "http://store.test", "stripe.publishableKey": "pk_test_bench" }]);
}
await client.query("commit");
await client.query("analyze");
const [counts] = (await client.query(`select (select count(*) from base.cm__shops)::int shops, (select count(*) from base.cm__products)::int products,
  (select count(*) from base.cm__variants)::int variants, (select count(*) from base.cm__products where title !~ '^[ -~]')::int non_latin_titles`)).rows;
await client.end();
if (counts.variants !== TOTAL_SKUS || counts.shops !== SHOPS.length) throw new Error(`seeded ${JSON.stringify(counts)}, expected ${SHOPS.length} shops and ${TOTAL_SKUS} SKUs`);
console.log(`seeded ${JSON.stringify(counts)} in ${Math.round((Date.now() - started) / 1000)} s`);
