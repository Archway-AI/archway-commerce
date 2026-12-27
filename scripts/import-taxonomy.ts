// Imports Shopify's standard product taxonomy (github.com/Shopify/product-taxonomy, MIT) for one org.
// Usage: DATABASE_URL=... node scripts/import-taxonomy.ts --org <uuid> [--full] [--file <file>] [--archive-missing] [--dry-run]
// Without --file it downloads the pinned release. --dry-run parses and checks the file and writes nothing (it needs no database).
// Text imports keep existing attribute links. Only --archive-missing retires omitted categories. See docs/taxonomy.md.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import pg from "pg";

const RELEASE = "https://github.com/Shopify/product-taxonomy/releases/download/v2026-11";
export const SOURCE_URL = `${RELEASE}/categories.en.txt.gz`;
export const FULL_SOURCE_URL = `${RELEASE}/taxonomy.en.json.gz`;
const FULL_SHA256 = "8a06b15708f15808d92d42f5111fc8d45405b00bd0696460786ac51765503102";
const BATCH = 5000;

export type Category = { id: string; name: string; parentId: string | null };

export type FullTaxonomy = {
  categories: (Category & { attributes: { id: string; name: string; handle: string }[] })[];
  attributes: { id: string; name: string; values: { id: string; name: string }[] }[];
};

/** Rust accepts up to 1 GiB of uncompressed JSON. The projected catalog returning to Node is limited to 128 MiB. */
export function parseFullTaxonomy(bytes: Buffer): FullTaxonomy {
  const result = spawnSync("cargo", ["run", "--quiet", "--locked", "--release"], {
    cwd: join(import.meta.dirname, "../crates/taxonomy"),
    input: bytes, maxBuffer: 128 * 1024 * 1024,
  });
  if (result.error) throw new Error(`Could not run the Rust taxonomy importer: ${result.error.message}`);
  if (result.status !== 0) throw new Error(result.stderr.toString().trim() || `Taxonomy projection failed (${result.signal ?? result.status})`);
  return JSON.parse(result.stdout.toString("utf8"));
}

// `gid://shopify/TaxonomyCategory/aa-2-1 : Apparel & Accessories > Clothing Accessories > Arm Warmers & Sleeves`
const LINE = /^gid:\/\/shopify\/TaxonomyCategory\/([a-z0-9]+(?:-\d+)*)\s+:\s+(.+)$/;
const depth = (id: string) => id.split("-").length;

/**
 * The categories of a categories.en.txt, parents before children. The table keeps the id without the gid prefix and the leaf name
 * (the last path segment); the parent is the id minus its last number ("aa-2-1" -> "aa-2"). Throws on a line it cannot read, a repeated
 * id, or a parent that is not in the file.
 */
export function parseCategories(text: string): Category[] {
  const byId = new Map<string, Category>();
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const match = LINE.exec(line);
    const name = match?.[2].split(" > ").pop()?.trim();
    if (!match || !name) throw new Error(`Line ${index + 1} is not a category: ${line.slice(0, 80)}`);
    const id = match[1];
    if (byId.has(id)) throw new Error(`Line ${index + 1}: category ${id} appears twice`);
    byId.set(id, { id, name, parentId: id.includes("-") ? id.slice(0, id.lastIndexOf("-")) : null });
  });
  for (const { id, parentId } of byId.values()) {
    if (parentId !== null && !byId.has(parentId)) throw new Error(`Category ${id} has parent ${parentId}, which is not in the file`);
  }
  return [...byId.values()].sort((a, b) => depth(a.id) - depth(b.id));
}

type Client = pg.PoolClient | pg.Client;
type Counts = { added: number; changed: number; unchanged: number };

function countWrites(counts: Counts, length: number, written: { added: boolean }[]) {
  const added = written.filter((r) => r.added).length;
  counts.added += added;
  counts.changed += written.length - added;
  counts.unchanged += length - written.length;
}

async function importTaxonomy(client: Client, orgId: string, categories: Category[],
  attributes: FullTaxonomy["attributes"] | undefined, batch: number, archiveMissing: boolean) {
  if (!Number.isSafeInteger(batch) || batch < 1) throw new Error("Batch size must be positive");
  if (archiveMissing && (!attributes || !categories.length)) throw new Error("Archiving requires a nonempty full taxonomy");
  const counts = {
    categories: { added: 0, changed: 0, unchanged: 0 },
    attributes: { added: 0, changed: 0, unchanged: 0 },
    archived: 0,
  };
  await client.query("begin");
  try {
    const bound = await client.query(
      `select set_config('app.org_id', $1::uuid::text, true)
       where coalesce(nullif(current_setting('app.org_id', true), '')::uuid, $1::uuid) = $1::uuid`,
      [orgId],
    );
    if (!bound.rowCount) throw new Error("The connection is scoped to another org");
    const { rowCount } = await client.query("select 1 from base.orgs where id = $1", [orgId]);
    if (!rowCount) throw new Error(`Org ${orgId} does not exist in this database`);
    // Serialize snapshots for this shop so an archive cannot race another import.
    await client.query("select pg_advisory_xact_lock(hashtextextended('taxonomy:' || $1::uuid::text, 0))", [orgId]);
    if (attributes) {
      for (let i = 0; i < attributes.length; i += batch) {
        const rows = attributes.slice(i, i + batch);
        const { rows: written } = await client.query<{ added: boolean }>(
          `insert into base.cm__taxonomy_attributes as t (org_id, id, name, "values")
           select $1::uuid, x.id, x.name, x."values"
           from json_to_recordset($2::json) as x(id text, name text, "values" jsonb)
           on conflict (org_id, id) do update set name = excluded.name, "values" = excluded."values"
             where (t.name, t."values") is distinct from (excluded.name, excluded."values")
           returning (xmax = 0) as added`,
          [orgId, JSON.stringify(rows)],
        );
        countWrites(counts.attributes, rows.length, written);
      }
      // Direct TaxonomyValue lookups have no attribute ID. A partial snapshot must
      // never leave the same choice under two attributes, including retained ones.
      if (counts.attributes.added || counts.attributes.changed) {
        const duplicate = await client.query<{ id: string }>(
          `select choice->>'id' as id from base.cm__taxonomy_attributes a
           cross join lateral jsonb_array_elements(a."values") choice
           where a.org_id = $1 group by choice->>'id' having count(*) > 1 limit 1`, [orgId],
        );
        if (duplicate.rowCount) throw new Error(`Duplicate taxonomy value ${duplicate.rows[0].id} across attributes`);
      }
    }
    for (let i = 0; i < categories.length; i += batch) {
      const rows = categories.slice(i, i + batch);
      const { rows: written } = await client.query<{ added: boolean }>(
        `insert into base.cm__taxonomy_categories as t (org_id, id, name, parent_id, attributes)
         select $1::uuid, x.id, x.name, x."parentId", coalesce(x.attributes, '[]'::jsonb)
         from json_to_recordset($2::json) as x(id text, name text, "parentId" text, attributes jsonb)
         on conflict (org_id, id) do update set name = excluded.name, parent_id = excluded.parent_id,
           attributes = case when $3 then excluded.attributes else t.attributes end, is_archived = false
         where t.is_archived or (t.name, t.parent_id) is distinct from (excluded.name, excluded.parent_id)
           or ($3 and t.attributes is distinct from excluded.attributes)
         returning (xmax = 0) as added`,
        [orgId, JSON.stringify(rows), attributes !== undefined],
      );
      countWrites(counts.categories, rows.length, written);
    }
    if (archiveMissing) {
      const archived = await client.query(
        `update base.cm__taxonomy_categories as t set is_archived = true
         where t.org_id = $1 and not t.is_archived
           and not exists (select from unnest($2::text[]) as present(id) where present.id = t.id)`,
        [orgId, categories.map(c => c.id)],
      );
      counts.archived = archived.rowCount ?? 0;
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
  return counts;
}

/** Upsert text categories without changing saved attribute links. */
export async function importCategories(client: Client, orgId: string, categories: Category[], batch = BATCH) {
  return (await importTaxonomy(client, orgId, categories, undefined, batch, false)).categories;
}

export async function importFullTaxonomy(client: Client, orgId: string, taxonomy: FullTaxonomy, batch = BATCH, archiveMissing = false) {
  return importTaxonomy(client, orgId, taxonomy.categories, taxonomy.attributes, batch, archiveMissing);
}

async function readSource(file: string | undefined, url: string) {
  if (file) return readFileSync(file);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Downloading ${url} failed: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (url === FULL_SOURCE_URL && createHash("sha256").update(bytes).digest("hex") !== FULL_SHA256) {
    throw new Error("SHA-256 mismatch for the pinned Shopify taxonomy release");
  }
  return bytes;
}

const summary = (counts: Counts) => `${counts.added} added, ${counts.changed} changed, ${counts.unchanged} unchanged`;

async function main() {
  const { values } = parseArgs({ options: {
    org: { type: "string" }, file: { type: "string" }, full: { type: "boolean" },
    "archive-missing": { type: "boolean" }, "dry-run": { type: "boolean" },
  }, strict: true });
  const orgId = values.org;
  if (!orgId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(orgId)) throw new Error("--org <uuid> is required");
  const full = values.full || /\.json(?:\.gz)?$/i.test(values.file ?? "");
  if (values["archive-missing"] && !full) throw new Error("--archive-missing requires a full JSON import");

  const started = Date.now();
  const bytes = await readSource(values.file, full ? FULL_SOURCE_URL : SOURCE_URL);
  const taxonomy = full ? parseFullTaxonomy(bytes) : undefined;
  const categories = taxonomy?.categories ?? parseCategories(
    (values.file && !values.file.endsWith(".gz") ? bytes : gunzipSync(bytes)).toString("utf8"),
  );
  const roots = categories.filter((c) => c.parentId === null).length;
  console.log(`${categories.length} categories (${roots} top level, ${depth(categories.at(-1)?.id ?? "x")} levels) read in ${Date.now() - started} ms`);
  if (taxonomy) console.log(`${taxonomy.attributes.length} attributes, ${taxonomy.attributes.reduce((n, a) => n + a.values.length, 0)} values`);
  if (values["dry-run"]) return console.log("Dry run: nothing written.");

  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const counts = await importTaxonomy(client, orgId, categories, taxonomy?.attributes, BATCH, !!values["archive-missing"]);
    if (taxonomy) console.log(`Attributes: ${summary(counts.attributes)}. Categories archived: ${counts.archived}.`);
    console.log(`Imported for org ${orgId}: ${summary(counts.categories)}, ${Date.now() - started} ms in all.`);
  } finally {
    await client.end();
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Import failed");
    process.exitCode = 1;
  });
}
